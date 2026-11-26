package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/anacrolix/torrent/metainfo"
	"github.com/anacrolix/torrent/storage"
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
)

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
}
type entry struct {
	length   int64
	touched  uint64
	verified bool
}
type cachedPiece struct {
	c      *pieceCache
	index  int
	length int64
}

func newCache(dir string, limit int64) *pieceCache {
	c := &pieceCache{dir: dir, limit: limit, pieces: make(map[int]*entry), evicted: make(map[int]bool), failures: make(chan error, 1)}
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
func (c *pieceCache) reserve(index int, length int64) error {
	for c.used+length > c.window.Load() {
		oldest := -1
		for i, e := range c.pieces {
			if e.verified && (oldest < 0 || e.touched < c.pieces[oldest].touched) {
				oldest = i
			}
		}
		if oldest < 0 {
			return errors.New("Буфер занят неполными кусками. Увеличьте размер буфера")
		}
		if err := os.Remove(c.path(oldest)); err != nil {
			return err
		}
		c.used -= c.pieces[oldest].length
		delete(c.pieces, oldest)
		c.evicted[oldest] = true
	}
	c.pieces[index] = &entry{length: length}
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
	c.clock++
	e.touched = c.clock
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
	if c.pieces[p.index] == nil {
		if err = c.reserve(p.index, p.length); err != nil {
			return
		}
	}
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
	if e == nil {
		return io.EOF
	}
	c.clock++
	e.touched = c.clock
	e.verified = true
	return nil
}
func (p cachedPiece) MarkNotComplete() error {
	p.c.mu.Lock()
	defer p.c.mu.Unlock()
	if e := p.c.pieces[p.index]; e != nil {
		e.verified = false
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
