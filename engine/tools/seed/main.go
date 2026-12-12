// Command seed shares a file or a folder on 127.0.0.1 for end-to-end tests of the apps.
// It prints one magnet line that names the local peer (x.pe), then seeds until stdin closes;
// given a third argument, it also writes the .torrent file there.
//
//	go run -tags disable_libutp,nosqlite ./tools/seed <file or folder> [piece KiB] [torrent out]
package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/anacrolix/torrent/bencode"
	"github.com/anacrolix/torrent/metainfo"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: seed <file or folder> [piece KiB]")
		os.Exit(2)
	}
	src, err := filepath.Abs(os.Args[1])
	check(err)
	piece := int64(256)
	if len(os.Args) > 2 {
		piece, err = strconv.ParseInt(os.Args[2], 10, 64)
		check(err)
	}
	info := metainfo.Info{PieceLength: piece << 10}
	check(info.BuildFromFilePath(src))
	raw, err := bencode.Marshal(info)
	check(err)
	mi := metainfo.MetaInfo{InfoBytes: raw, CreationDate: time.Now().Unix()}

	cfg := torrent.NewDefaultClientConfig()
	cfg.DataDir = filepath.Dir(src)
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
	// anacrolix serves a peer's requests one at a time, each waiting for room under this limit (1 MiB
	// by default). With more requests queued than fit, the room is held by requests only that same
	// loop would read, and uploading stops for good. Room for the whole queue (1024 chunks of 16 KiB).
	cfg.MaxAllocPeerRequestDataPerConn = 32 << 20
	c, err := torrent.NewClient(cfg)
	check(err)
	defer c.Close()
	t, err := c.AddTorrent(&mi)
	check(err)
	check(t.VerifyData())
	addr := c.ListenAddrs()[0].String()
	m := mi.Magnet(nil, &info)
	m.Params = map[string][]string{"x.pe": {addr}}
	if len(os.Args) > 3 {
		// a .torrent of the same release, for the apps' "own .torrent" path
		f, err := os.Create(os.Args[3])
		check(err)
		check(mi.Write(f))
		check(f.Close())
	}
	w := bufio.NewWriter(os.Stdout)
	fmt.Fprintln(w, m.String())
	check(w.Flush())
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func check(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
