package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/metainfo"
	"golang.org/x/time/rate"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type options struct {
	Magnet, Document, Dir string
	Limit, Upload         int64
}
type fileInfo struct {
	Index int
	Name  string
	Size  int64
	URL   string
}
type status struct {
	State          string
	Error          string     `json:",omitempty"`
	Files          []fileInfo `json:",omitempty"`
	Seeds, Peers   int
	Down, Up, Used int64
	LastRead       int64
	Connections    int32
}

func parseSource(o options) (*torrent.TorrentSpec, error) {
	if o.Magnet != "" {
		s, e := torrent.TorrentSpecFromMagnetUri(o.Magnet)
		if e != nil {
			return nil, errors.New("Некорректная magnet-ссылка")
		}
		return s, nil
	}
	m, e := metainfo.LoadFromFile(o.Document)
	if e != nil {
		return nil, errors.New("Не удалось прочитать .torrent")
	}
	return torrent.TorrentSpecFromMetaInfoErr(m)
}

type streamServer struct {
	cache   *pieceCache
	files   []*torrent.File
	limit   int64
	last    atomic.Int64
	clients atomic.Int32
	waiting atomic.Int32
	stalled atomic.Bool
}

// stream reads one HTTP response from a torrent file.
//
// anacrolix/torrent v1.59 can leave a wanted chunk unrequested for good: a reader that closes
// cancels its requests, the peer answers the cancel with a reject, and the request update caused
// by a reject adds no requests (the periodic update timer is disabled upstream). With a single
// peer nothing else ever asks for that chunk again, so playback hangs after a seek. When no bytes
// arrive for stallNudge the reader is recreated at the same position: its pieces leave and rejoin
// the pending set, which makes the connection compute its requests again.
type stream struct {
	file  *torrent.File
	rd    torrent.Reader
	pos   int64
	ahead int64
	ctx   context.Context
	owner *streamServer
}

const (
	stallNudge = 3 * time.Second
	stallLimit = 20 * time.Second
	// The peer writer in anacrolix/torrent v1.59 can miss the wake-up that asks it to send new
	// requests (tickleWriter fires between fillWriteBuffer and the next writeCond.Signaled), and
	// later wake-ups are dropped while that request update is pending. It then sleeps until the
	// keep-alive timer, a minute by default, longer than any player waits. A short keep-alive
	// bounds that pause; a keep-alive costs four bytes and is only sent on an idle connection.
	keepAlive = 2 * time.Second
)

func newStream(ctx context.Context, f *torrent.File, ahead int64, owner *streamServer) *stream {
	s := &stream{file: f, ahead: ahead, ctx: ctx, owner: owner}
	s.open()
	return s
}

func (s *stream) open() {
	s.rd = s.file.NewReader()
	ahead := s.ahead
	// A container probe may immediately seek to the tail. Grow the window
	// only once the decoder actually reads contiguous bytes.
	s.rd.SetReadaheadFunc(func(pos torrent.ReadaheadContext) int64 {
		return min(ahead, max(1, pos.CurrentPos-pos.ContiguousReadStartPos))
	})
}

func (s *stream) Close() error { return s.rd.Close() }

func (s *stream) Seek(off int64, whence int) (int64, error) {
	p, err := s.rd.Seek(off, whence)
	if err == nil {
		s.pos = p
	}
	return p, err
}

func (s *stream) Read(p []byte) (int, error) {
	s.owner.waiting.Add(1)
	defer s.owner.waiting.Add(-1)
	start := time.Now()
	for {
		ctx, cancel := context.WithTimeout(s.ctx, stallNudge)
		s.rd.SetContext(ctx)
		n, err := s.rd.Read(p)
		cancel()
		if n > 0 {
			s.pos += int64(n)
			s.owner.last.Store(time.Now().Unix())
			s.owner.stalled.Store(false)
			return n, err
		}
		if !errors.Is(err, context.DeadlineExceeded) || s.ctx.Err() != nil {
			return n, err
		}
		if time.Since(start) >= stallLimit {
			s.owner.stalled.Store(true)
			return n, err
		}
		_ = s.rd.Close()
		s.open()
		if _, err = s.rd.Seek(s.pos, io.SeekStart); err != nil {
			return 0, err
		}
	}
}

// Let Media3 finish opening its seek before waiting for the first piece.
// Otherwise a delayed open can be retried at the extractor's previous offset.
type streamResponse struct{ http.ResponseWriter }

func (w streamResponse) WriteHeader(code int) {
	w.ResponseWriter.WriteHeader(code)
	if code == http.StatusOK || code == http.StatusPartialContent {
		_ = http.NewResponseController(w.ResponseWriter).Flush()
	}
}

func (s *streamServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		w.Header().Set("Allow", "GET, HEAD")
		w.WriteHeader(405)
		return
	}
	id, _, ok := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
	i, e := strconv.Atoi(id)
	if !ok || e != nil || i < 0 || i >= len(s.files) {
		http.NotFound(w, r)
		return
	}
	f := s.files[i]
	s.clients.Add(1)
	defer s.clients.Add(-1)
	s.last.Store(time.Now().Unix())
	ext := path.Ext(f.Path())
	if r.Method == "GET" && s.cache != nil {
		switch strings.ToLower(ext) {
		case ".mkv", ".mp4", ".webm", ".avi", ".mov", ".m4v", ".ts", ".m2ts", ".mpeg", ".mpg", ".3gp":
			s.cache.selectVideo(f.Length(), f.Torrent().Info().PieceLength)
		}
	}
	window := s.limit
	if s.cache != nil {
		window = s.cache.window.Load()
	}
	rd := newStream(r.Context(), f, min(window/8, max(1, f.Length()/8), 16<<20), s)
	defer rd.Close()
	typ := mime.TypeByExtension(ext)
	if typ == "" {
		typ = "application/octet-stream"
	}
	w.Header().Set("Content-Type", typ)
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(streamResponse{w}, r, f.Path(), time.Time{}, rd)
}

// ipv6 reports whether IPv6 sockets can be opened. anacrolix refuses to start without them
// ("listen tcp6: address family not supported by protocol") on systems with IPv6 turned off.
func ipv6() bool {
	l, err := net.Listen("tcp6", "[::]:0")
	if err != nil {
		return false
	}
	_ = l.Close()
	return true
}

func run(ctx context.Context, o options) error {
	if o.Limit < 1<<20 || o.Limit > 2<<30 || o.Upload < 0 {
		return errors.New("Недопустимые настройки буфера")
	}
	spec, err := parseSource(o)
	if err != nil {
		return err
	}
	spec.Sources = nil
	spec.Webseeds = nil
	cache := newCache(o.Dir, o.Limit)
	cfg := torrent.NewDefaultClientConfig()
	cfg.DefaultStorage = cache
	cfg.DataDir = o.Dir
	cfg.ListenPort = 0
	cfg.Seed = true
	cfg.DisableWebtorrent = true
	cfg.DisableWebseeds = true
	cfg.MaxUnverifiedBytes = o.Limit / 4
	cfg.KeepAliveTimeout = keepAlive
	cfg.DisableIPv6 = !ipv6()
	if o.Upload > 0 {
		cfg.UploadRateLimiter = rate.NewLimiter(rate.Limit(o.Upload), max(64<<10, int(o.Upload/4)))
	}
	c, err := torrent.NewClient(cfg)
	if err != nil {
		return err
	}
	defer c.Close()
	t, _, err := c.AddTorrentSpec(spec)
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	_ = enc.Encode(status{State: "Ожидаем метаданные раздачи"})
	metadata := t.GotInfo()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	deadline := time.NewTimer(75 * time.Second)
	defer deadline.Stop()
	var tok [24]byte
	if _, err = rand.Read(tok[:]); err != nil {
		return err
	}
	prefix := "/" + hex.EncodeToString(tok[:]) + "/"
	s := &streamServer{limit: o.Limit, cache: cache}
	lis, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer lis.Close()
	mux := http.NewServeMux()
	srv := http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, BaseContext: func(net.Listener) context.Context { return ctx }}
	defer srv.Close()
	var prevDown, prevUp int64
	var list []fileInfo
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-deadline.C:
			return errors.New("Метаданные недоступны. Проверьте ссылку, сеть и наличие участников")
		case err := <-cache.failures:
			return fmt.Errorf("Ошибка записи в буфер. Проверьте свободное место: %w", err)
		case <-metadata:
			metadata = nil
			deadline.Stop()
			s.files = t.Files()
			if len(s.files) > 20000 {
				return errors.New("Слишком много файлов в раздаче")
			}
			for i, f := range s.files {
				ext := strings.ToLower(path.Ext(f.Path()))
				if len(ext) > 12 {
					ext = ""
				}
				list = append(list, fileInfo{i, f.Path(), f.Length(), "http://" + lis.Addr().String() + prefix + strconv.Itoa(i) + "/stream" + ext})
			}
			mux.Handle(prefix, http.StripPrefix(prefix, s))
			go srv.Serve(lis)
		case <-tick.C:
			used, evicted := cache.snapshot()
			for i := range evicted {
				t.Piece(i).UpdateCompletion()
			}
			stats := t.Stats()
			down, up := stats.BytesReadData.Int64(), stats.BytesWrittenData.Int64()
			state := "Ожидаем метаданные раздачи"
			if metadata == nil {
				state = "Готово к просмотру"
				if s.waiting.Load() > 0 {
					state = "Буферизация"
				}
				if stats.ActivePeers == 0 {
					state = "Ожидаем участников раздачи"
				}
				if s.stalled.Load() {
					state = "Куски недоступны. Проверьте сеть и повторите"
				}
			}
			if e := enc.Encode(status{State: state, Files: list, Seeds: stats.ConnectedSeeders, Peers: stats.ActivePeers, Down: down - prevDown, Up: up - prevUp, Used: used, Connections: s.clients.Load(), LastRead: s.last.Load()}); e != nil {
				return e
			}
			list = nil
			prevDown, prevUp = down, up
		}
	}
}
func main() {
	br := bufio.NewReader(os.Stdin)
	line, e := br.ReadString('\n')
	var o options
	if e == nil {
		e = json.Unmarshal([]byte(line), &o)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if e == nil {
		go func() { _, _ = io.Copy(io.Discard, br); cancel() }()
		e = run(ctx, o)
	}
	if e != nil {
		_ = json.NewEncoder(os.Stdout).Encode(status{State: "Ошибка", Error: e.Error()})
		os.Exit(1)
	}
}
