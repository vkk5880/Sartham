package cache

import (
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// DiskL2Options configures a DiskL2Store.
type DiskL2Options struct {
	MaxDiskBytes  int64
	MaxEntryBytes int
	// SweepInterval defaults to one minute. Negative disables the sweeper.
	SweepInterval time.Duration
	// Now is injectable for tests.
	Now func() time.Time
}

type diskEntry struct {
	hash      string
	size      int64
	expiresAt int64 // unix nano, 0 when unknown (entry found by a startup scan)
}

// DiskL2Store is the Mode B NVMe store: SHA-256 sharded directories (0700),
// atomic 0600 temp-file-plus-rename writes and LRU eviction to a byte budget.
// One mutex serializes operations, so a sweep never removes a fresh write.
type DiskL2Store struct {
	dir  string
	opts DiskL2Options

	mu      sync.Mutex
	index   map[string]*list.Element
	lru     *list.List // front = most recently used
	total   int64
	closed  bool
	stop    chan struct{}
	stopped sync.WaitGroup
	once    sync.Once
}

// NewDiskL2Store opens (and indexes) dir.
func NewDiskL2Store(dir string, opts DiskL2Options) (*DiskL2Store, error) {
	if opts.MaxDiskBytes <= 0 {
		return nil, errors.New("cache: MaxDiskBytes must be positive")
	}
	if opts.MaxEntryBytes <= 0 {
		opts.MaxEntryBytes = DefaultMaxEntryBytes
	}
	if opts.SweepInterval == 0 {
		opts.SweepInterval = time.Minute
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, errors.New("cache: cannot create L2 directory")
	}
	s := &DiskL2Store{dir: dir, opts: opts, index: map[string]*list.Element{}, lru: list.New(), stop: make(chan struct{})}
	s.scan()
	if opts.SweepInterval > 0 {
		s.stopped.Add(1)
		go s.sweepLoop()
	}
	return s, nil
}

// scan indexes existing .bin files, oldest first so the LRU order follows mtime.
func (s *DiskL2Store) scan() {
	type f struct {
		hash string
		size int64
		mod  time.Time
	}
	var files []f
	_ = filepath.WalkDir(s.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".bin") {
			if err == nil && !d.IsDir() && strings.HasSuffix(d.Name(), ".tmp") {
				_ = os.Remove(p)
			}
			return nil
		}
		info, ierr := d.Info()
		if ierr != nil {
			return nil
		}
		files = append(files, f{strings.TrimSuffix(d.Name(), ".bin"), info.Size(), info.ModTime()})
		return nil
	})
	for i := 0; i < len(files); i++ {
		for j := i + 1; j < len(files); j++ {
			if files[j].mod.Before(files[i].mod) {
				files[i], files[j] = files[j], files[i]
			}
		}
	}
	for _, x := range files {
		s.index[x.hash] = s.lru.PushFront(&diskEntry{hash: x.hash, size: x.size})
		s.total += x.size
	}
}

func hashKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

func (s *DiskL2Store) path(hash string) string {
	return filepath.Join(s.dir, hash[:2], hash+".bin")
}

// TotalBytes reports the bytes currently indexed.
func (s *DiskL2Store) TotalBytes() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.total
}

func (s *DiskL2Store) removeLocked(hash string) {
	if el, ok := s.index[hash]; ok {
		s.total -= el.Value.(*diskEntry).size
		s.lru.Remove(el)
		delete(s.index, hash)
	}
	_ = os.Remove(s.path(hash))
}

// Get returns a hit, or (nil, false, nil) for a miss, an expired entry or a corrupt file.
func (s *DiskL2Store) Get(_ context.Context, key string) (*CachedResponse, bool, error) {
	h := hashKey(key)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, false, nil
	}
	if _, indexed := s.index[h]; !indexed {
		// The RAM index covers every file (startup scan and writes): skip the disk read.
		return nil, false, nil
	}
	data, err := os.ReadFile(s.path(h))
	if err != nil {
		if _, ok := s.index[h]; ok {
			s.removeLocked(h)
		}
		return nil, false, nil
	}
	resp, uerr := UnmarshalCachedResponse(data, s.opts.MaxEntryBytes)
	if uerr != nil || (resp.ExpiresAtUnixNano != 0 && s.opts.Now().UnixNano() >= resp.ExpiresAtUnixNano) {
		s.removeLocked(h)
		return nil, false, nil
	}
	if el, ok := s.index[h]; ok {
		s.lru.MoveToFront(el)
	} else {
		s.index[h] = s.lru.PushFront(&diskEntry{hash: h, size: int64(len(data)), expiresAt: resp.ExpiresAtUnixNano})
		s.total += int64(len(data))
	}
	return resp, true, nil
}

// Set stores resp for ttl. A non-positive ttl skips the write.
func (s *DiskL2Store) Set(_ context.Context, key string, resp *CachedResponse, ttl time.Duration) error {
	if ttl <= 0 || resp == nil {
		return nil
	}
	c := resp.Clone()
	c.ExpiresAtUnixNano = s.opts.Now().Add(ttl).UnixNano()
	data, err := MarshalCachedResponse(c, s.opts.MaxEntryBytes)
	if err != nil {
		return err
	}
	if int64(len(data)) > s.opts.MaxDiskBytes {
		return ErrEntryTooLarge
	}
	h := hashKey(key)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	shard := filepath.Join(s.dir, h[:2])
	if err := os.MkdirAll(shard, 0o700); err != nil {
		return errors.New("cache: cannot create L2 shard")
	}
	tmp, err := os.CreateTemp(shard, h+".*.tmp")
	if err != nil {
		return errors.New("cache: cannot create L2 temp file")
	}
	tmpName := tmp.Name()
	_, werr := tmp.Write(data)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmpName)
		return errors.New("cache: cannot write L2 entry")
	}
	if err := os.Chmod(tmpName, 0o600); err != nil {
		_ = os.Remove(tmpName)
		return errors.New("cache: cannot write L2 entry")
	}
	if err := os.Rename(tmpName, s.path(h)); err != nil {
		_ = os.Remove(tmpName)
		return errors.New("cache: cannot write L2 entry")
	}
	if el, ok := s.index[h]; ok {
		s.total -= el.Value.(*diskEntry).size
		s.lru.Remove(el)
	}
	s.index[h] = s.lru.PushFront(&diskEntry{hash: h, size: int64(len(data)), expiresAt: c.ExpiresAtUnixNano})
	s.total += int64(len(data))
	for s.total > s.opts.MaxDiskBytes {
		back := s.lru.Back()
		if back == nil || back == s.lru.Front() {
			break
		}
		s.removeLocked(back.Value.(*diskEntry).hash)
	}
	return nil
}

// Delete removes key.
func (s *DiskL2Store) Delete(_ context.Context, key string) error {
	h := hashKey(key)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.removeLocked(h)
	return nil
}

// Sweep removes entries whose known expiry has passed. It is bounded per call.
func (s *DiskL2Store) Sweep() int {
	now := s.opts.Now().UnixNano()
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	for el := s.lru.Back(); el != nil && removed < 1024; {
		prev := el.Prev()
		e := el.Value.(*diskEntry)
		if e.expiresAt != 0 && now >= e.expiresAt {
			s.removeLocked(e.hash)
			removed++
		}
		el = prev
	}
	return removed
}

func (s *DiskL2Store) sweepLoop() {
	defer s.stopped.Done()
	t := time.NewTicker(s.opts.SweepInterval)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.Sweep()
		}
	}
}

// Close stops the sweeper. It is idempotent.
func (s *DiskL2Store) Close() error {
	s.once.Do(func() {
		close(s.stop)
		s.stopped.Wait()
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
	})
	return nil
}
