package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// A piece that stopped receiving data this long ago is treated as abandoned: a seek moved the
// reader away while it was still downloading. Abandoned pieces are evicted before verified ones.
const abandoned = 30 * time.Second

// errPieceLost is returned for reads of a piece whose earlier chunks were evicted before it was
// verified. It must not be io.EOF or zeros: the hash check then fails as a storage error, so
// anacrolix fetches the whole piece again instead of banning the peer that sent the last chunk.
var errPieceLost = errors.New("piece evicted before verification")

// Paths are piece numbers. Torrent-supplied file names never reach the filesystem.
type pieceCache struct {
	dir      string
	limit    int64
	window   atomic.Int64
	mu       sync.Mutex
	used     int64
	clock    uint64
	pieces   map[int]*entry
	evicted  map[int]bool
	failures chan error
	now      func() time.Time
}
type entry struct {
	length   int64
	touched  uint64
	written  time.Time
	verified bool
	// held: length bytes of the window are reserved for this piece.
	held bool
	// lost: chunks written before an eviction are gone until anacrolix rewrites the piece.
	lost bool
}
type cachedPiece struct {
	c      *pieceCache
	index  int
	length int64
}

func newCache(dir string, limit int64) *pieceCache {
	c := &pieceCache{dir: dir, limit: limit, pieces: make(map[int]*entry), evicted: make(map[int]bool), failures: make(chan error, 1), now: time.Now}
	c.window.Store(limit)
	return c
}

// Keep a sliding window even when the selected film is smaller than the configured quota.
func (c *pieceCache) selectVideo(length, pieceLength int64) {
	c.window.Store(min(c.limit, max(2*pieceLength, length/2)))
}
func (c *pieceCache) OpenTorrent(_ context.Context, info *metainfo.Info, _ metainfo.Hash) (storage.TorrentImpl, error) {
	if info.PieceLength <= 0 || info.PieceLength > c.limit/2 {
		return storage.TorrentImpl{}, errors.New("Размер куска превышает доступный буфер")
	}
	// reserve enforces the quota. With a Capacity callback the v1.59 reader
	// retries *all* errors recursively, including canceled HTTP requests.
	// Report evictions explicitly via Piece.UpdateCompletion instead.
	return storage.TorrentImpl{Piece: func(p metainfo.Piece) storage.PieceImpl { return cachedPiece{c, p.Index(), p.Length()} }, Close: func() error { return nil }}, nil
}
func (c *pieceCache) path(i int) string { return filepath.Join(c.dir, fmt.Sprintf("%x.piece", i)) }

// victim picks the piece to evict: an abandoned partial piece first, then the least recently used
// verified piece. Pieces that are still downloading are never evicted.
func (c *pieceCache) victim(keep int) int {
	now := c.now()
	best, bestRank := -1, 2
	for i, e := range c.pieces {
		if i == keep || !e.held {
			continue
		}
		rank := 1
		if !e.verified {
			if now.Sub(e.written) < abandoned {
				continue
			}
			rank = 0
		}
		if best >= 0 && rank == bestRank {
			b := c.pieces[best]
			if rank == 0 && !e.written.Before(b.written) || rank == 1 && e.touched >= b.touched {
				continue
			}
		} else if rank > bestRank {
			continue
		}
		best, bestRank = i, rank
	}
	return best
}
func (c *pieceCache) reserve(index int, length int64) error {
	for c.used+length > c.window.Load() {
		i := c.victim(index)
		if i < 0 {
			return errors.New("Буфер занят неполными кусками. Увеличьте размер буфера")
		}
		e := c.pieces[i]
		if err := os.Remove(c.path(i)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		c.used -= e.length
		e.held = false
		if e.verified {
			delete(c.pieces, i)
			c.evicted[i] = true
		} else {
			e.lost = true
		}
	}
	e := c.pieces[index]
	if e == nil {
		e = &entry{length: length}
		c.pieces[index] = e
	}
	e.held = true
	c.used += length
	return nil
}
func (p cachedPiece) ReadAt(b []byte, off int64) (int, error) {
	c := p.c
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.pieces[p.index]
	if e == nil {
		return 0, io.EOF
	}
	if e.lost {
		return 0, errPieceLost
	}
	c.clock++
	e.touched = c.clock
	if !e.verified {
		// The hash check is reading it: not abandoned.
		e.written = c.now()
	}
	f, err := os.Open(c.path(p.index))
	if err != nil {
		return 0, err
	}
	defer f.Close()
	return f.ReadAt(b, off)
}
func (p cachedPiece) WriteAt(b []byte, off int64) (n int, err error) {
	c := p.c
	c.mu.Lock()
	defer c.mu.Unlock()
	defer func() {
		if err != nil {
			select {
			case c.failures <- err:
			default:
			}
		}
	}()
	if off < 0 || off > p.length || int64(len(b)) > p.length-off {
		return 0, errors.New("Некорректные границы куска")
	}
	if e := c.pieces[p.index]; e == nil || !e.held {
		if err = c.reserve(p.index, p.length); err != nil {
			return
		}
	}
	c.pieces[p.index].written = c.now()
	f, err := os.OpenFile(c.path(p.index), os.O_WRONLY|os.O_CREATE, 0600)
	if err != nil {
		return 0, err
	}
	n, err = f.WriteAt(b, off)
	ce := f.Close()
	if err == nil {
		err = ce
	}
	return
}
func (p cachedPiece) MarkComplete() error {
	c := p.c
	c.mu.Lock()
	defer c.mu.Unlock()
	e := c.pieces[p.index]
	if e == nil || e.lost {
		// anacrolix marks the piece complete regardless: have the next tick correct it.
		c.evicted[p.index] = true
		return io.EOF
	}
	c.clock++
	e.touched = c.clock
	e.verified = true
	return nil
}

// MarkNotComplete follows a failed hash check. anacrolix then requests every chunk of the piece
// again, so data lost to an eviction is no longer missing.
func (p cachedPiece) MarkNotComplete() error {
	p.c.mu.Lock()
	defer p.c.mu.Unlock()
	if e := p.c.pieces[p.index]; e != nil {
		e.verified = false
		e.lost = false
	}
	return nil
}
func (p cachedPiece) Completion() storage.Completion {
	p.c.mu.Lock()
	defer p.c.mu.Unlock()
	e := p.c.pieces[p.index]
	return storage.Completion{Ok: true, Complete: e != nil && e.verified}
}
func (c *pieceCache) snapshot() (int64, map[int]bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.evicted
	c.evicted = make(map[int]bool)
	return c.used, out
}
