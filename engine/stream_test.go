package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
)

func localClient(t *testing.T, dir string, store storage.ClientImpl) *torrent.Client {
	t.Helper()
	cfg := torrent.NewDefaultClientConfig()
	cfg.DataDir = dir
	cfg.DefaultStorage = store
	cfg.ListenPort = 0
	cfg.ListenHost = func(string) string { return "127.0.0.1" }
	cfg.Seed = true
	cfg.NoDHT = true
	cfg.DisablePEX = true
	cfg.DisableTrackers = true
	cfg.DisableIPv6 = true
	cfg.NoDefaultPortForwarding = true
	cfg.DisableUTP = true
	cfg.DisableWebtorrent = true
	cfg.KeepAliveTimeout = keepAlive
	// as in tools/seed: the default limit stops uploads once a peer queues more than 64 requests
	cfg.MaxAllocPeerRequestDataPerConn = 32 << 20
	c, e := torrent.NewClient(cfg)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { c.Close() })
	return c
}
func TestLocalSwarmRangeAndEviction(t *testing.T) {
	const piece = 32768
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	data := make([]byte, piece*72+197)
	if _, e := rand.Read(data); e != nil {
		t.Fatal(e)
	}
	seedDir := t.TempDir()
	name := filepath.Join(seedDir, "video.mkv")
	if e := os.WriteFile(name, data, 0600); e != nil {
		t.Fatal(e)
	}
	info := metainfo.Info{PieceLength: piece}
	if e := info.BuildFromFilePath(name); e != nil {
		t.Fatal(e)
	}
	raw, e := bencode.Marshal(info)
	if e != nil {
		t.Fatal(e)
	}
	mi := metainfo.MetaInfo{InfoBytes: raw}
	seed := localClient(t, seedDir, nil)
	st, e := seed.AddTorrent(&mi)
	if e != nil {
		t.Fatal(e)
	}
	if e = st.VerifyDataContext(ctx); e != nil {
		t.Fatal(e)
	}
	dir := t.TempDir()
	cache := newCache(dir, 8*piece)
	viewer := localClient(t, dir, cache)
	stream, e := viewer.AddTorrent(&mi)
	if e != nil {
		t.Fatal(e)
	}
	// Media3 cancels the first MP4 request to fetch a moov atom at the end.
	// The old reader must release its priorities even with no pieces available.
	readCtx, cancelRead := context.WithCancel(ctx)
	rd := stream.Files()[0].NewReader()
	rd.SetContext(readCtx)
	done := make(chan error, 1)
	go func() { _, err := rd.Read(make([]byte, 1)); done <- err }()
	cancelRead()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("read after cancellation: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("canceled reader did not stop")
	}
	rd.Close()
	server := httptest.NewServer(&streamServer{files: stream.Files(), limit: cache.limit, cache: cache})
	defer server.Close()
	// A seek must receive its new offset even while there are no peers.
	probeCtx, cancelProbe := context.WithTimeout(ctx, 2*time.Second)
	probe, _ := http.NewRequestWithContext(probeCtx, "GET", server.URL+"/0/stream.mkv", nil)
	probe.Header.Set("Range", "bytes=32768-")
	probeResp, err := http.DefaultClient.Do(probe)
	cancelProbe()
	if err != nil {
		t.Fatalf("waiting for a piece delayed the range headers: %v", err)
	}
	probeResp.Body.Close()
	if probeResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("unexpected seek status %v", probeResp.StatusCode)
	}
	stream.AddClientPeer(seed)
	check := func(start, end int, header string) {
		t.Helper()
		req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/0/stream.mkv", nil)
		req.Header.Set("Range", header)
		resp, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer resp.Body.Close()
		got, e := io.ReadAll(resp.Body)
		if e != nil || resp.StatusCode != 206 || !bytes.Equal(got, data[start:end]) || resp.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", start, end-1, len(data)) {
			var state bytes.Buffer
			viewer.WriteStatus(&state)
			seed.WriteStatus(&state)
			t.Log(state.String())
			t.Fatalf("range %s: status %d, length %d, error %v", header, resp.StatusCode, len(got), e)
		}
		entries, e := os.ReadDir(dir)
		if e != nil {
			t.Fatal(e)
		}
		var size int64
		for _, entry := range entries {
			fi, e := entry.Info()
			if errors.Is(e, fs.ErrNotExist) {
				// Evicted by a readahead request after the directory was listed.
				continue
			}
			if e != nil {
				t.Fatal(e)
			}
			size += fi.Size()
		}
		if size > cache.limit {
			t.Fatalf("actual cache %d > limit %d", size, cache.limit)
		}
		_, evicted := cache.snapshot()
		for index := range evicted {
			stream.Piece(index).UpdateCompletion()
		}
	}
	check(0, 16, "bytes=0-15")
	if stream.BytesCompleted() >= int64(len(data)) {
		t.Fatal("first read downloaded everything")
	}
	check(len(data)-197, len(data), "bytes=-197")
	for i := 1; i < 16; i++ {
		start := i * piece
		check(start, start+piece, fmt.Sprintf("bytes=%d-%d", start, start+piece-1))
	}
	if stream.PieceState(0).Complete {
		t.Fatal("oldest piece still available")
	}
	check(0, piece, "bytes=0-32767")
	// A third client has only the viewer as its peer.
	peer := localClient(t, t.TempDir(), nil)
	pt, e := peer.AddTorrent(&mi)
	if e != nil {
		t.Fatal(e)
	}
	pt.AddClientPeer(viewer)
	r := pt.Files()[0].NewReader()
	defer r.Close()
	r.SetContext(ctx)
	r.SetReadahead(1)
	buf := make([]byte, 256)
	if _, e = io.ReadFull(r, buf); e != nil || !bytes.Equal(buf, data[:256]) {
		t.Fatalf("upload: %v", e)
	}
	stats := viewer.Stats()
	if stats.BytesWrittenData.Int64() == 0 {
		t.Fatal("viewer never uploaded")
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/0/stream.mkv", nil)
	req.Header.Set("Range", "bytes=90000000-")
	resp, e := http.DefaultClient.Do(req)
	if e != nil {
		t.Fatal(e)
	}
	resp.Body.Close()
	if resp.StatusCode != 416 {
		t.Fatalf("expected 416, got %d", resp.StatusCode)
	}
	resp, e = http.Head(server.URL + "/0/stream.mkv")
	if e != nil {
		t.Fatal(e)
	}
	resp.Body.Close()
	if resp.ContentLength != int64(len(data)) || resp.StatusCode != 200 {
		t.Fatalf("HEAD: %v", resp)
	}
}
func TestSmallMovieUsesSlidingWindow(t *testing.T) {
	const piece = 16384
	c := newCache(t.TempDir(), 512<<20)
	c.selectVideo(20*piece, piece)
	for i := 0; i < 20; i++ {
		p := cachedPiece{c, i, piece}
		if _, err := p.WriteAt(make([]byte, piece), 0); err != nil {
			t.Fatal(err)
		}
		if err := p.MarkComplete(); err != nil {
			t.Fatal(err)
		}
	}
	used, evicted := c.snapshot()
	if used != 10*piece || len(evicted) != 10 {
		t.Fatalf("used %d bytes, evicted %d pieces", used, len(evicted))
	}
}

func TestMagnet(t *testing.T) {
	if _, e := parseSource(options{Magnet: "magnet:?xt=urn:btih:abc"}); e == nil {
		t.Fatal("invalid magnet accepted")
	}
	if _, e := parseSource(options{Magnet: "magnet:?xt=urn:btih:0123456789012345678901234567890123456789"}); e != nil {
		t.Fatal(e)
	}
}

// Seeks leave partly downloaded pieces behind. They must not fill the buffer for good, and a piece
// that lost data to an eviction must fail its hash check as a storage error, not with zeros that
// would get the peer banned.
func TestAbandonedPiecesAreEvicted(t *testing.T) {
	const piece = 16384
	dir := t.TempDir()
	c := newCache(dir, 4*piece)
	now := time.Unix(1000, 0)
	c.now = func() time.Time { return now }
	write := func(i int, off, n int64) error {
		_, err := cachedPiece{c, i, piece}.WriteAt(make([]byte, n), off)
		return err
	}
	for i := 0; i < 3; i++ {
		now = now.Add(time.Second)
		if err := write(i, 0, 100); err != nil {
			t.Fatal(err)
		}
	}
	now = now.Add(time.Second)
	verified := cachedPiece{c, 3, piece}
	if err := write(3, 0, piece); err != nil {
		t.Fatal(err)
	}
	if err := verified.MarkComplete(); err != nil {
		t.Fatal(err)
	}
	// Pieces that are still downloading stay; the verified one goes.
	if err := write(4, 0, 100); err != nil {
		t.Fatal(err)
	}
	if _, evicted := c.snapshot(); !evicted[3] || len(evicted) != 1 {
		t.Fatalf("evicted %v", evicted)
	}
	if err := write(5, 0, 100); err == nil {
		t.Fatal("evicted a piece that is still downloading")
	}
	<-c.failures
	// After a seek the first three stop receiving data. The oldest goes first.
	now = now.Add(time.Minute)
	if err := write(5, 0, 100); err != nil {
		t.Fatal(err)
	}
	lost := cachedPiece{c, 0, piece}
	if _, err := lost.ReadAt(make([]byte, 10), 0); !errors.Is(err, errPieceLost) {
		t.Fatalf("read of a lost piece: %v", err)
	}
	if lost.Completion().Complete {
		t.Fatal("lost piece complete")
	}
	// The reader comes back: anacrolix sends only the chunks it still thinks are missing.
	if err := write(0, 100, piece-100); err != nil {
		t.Fatal(err)
	}
	if _, err := io.CopyN(io.Discard, io.NewSectionReader(lost, 0, piece), piece); err == nil {
		t.Fatal("hash check read a piece with missing data")
	}
	// The failed check makes anacrolix fetch the whole piece again.
	if err := lost.MarkNotComplete(); err != nil {
		t.Fatal(err)
	}
	if err := write(0, 0, piece); err != nil {
		t.Fatal(err)
	}
	if _, err := lost.ReadAt(make([]byte, piece), 0); err != nil {
		t.Fatal(err)
	}
	if err := lost.MarkComplete(); err != nil || !lost.Completion().Complete {
		t.Fatalf("rewritten piece: %v", err)
	}
	var size int64
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if fi, err := entry.Info(); err == nil {
			size += fi.Size()
		}
	}
	if used, _ := c.snapshot(); used > 4*piece || size > 4*piece {
		t.Fatalf("used %d, on disk %d", used, size)
	}
}
