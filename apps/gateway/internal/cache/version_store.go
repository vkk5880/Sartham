package cache

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/valkey-io/valkey-go"
)

// VersionStore persists the struct-level global cache version.
type VersionStore interface {
	// Current returns the stored version (0 when none).
	Current(ctx context.Context) (uint64, error)
	// Bump atomically increments and returns the new version.
	Bump(ctx context.Context) (uint64, error)
}

// FileVersionStore is the Mode B store: one small file, replaced atomically.
type FileVersionStore struct {
	path string
	mu   sync.Mutex
}

// NewFileVersionStore keeps the version in path.
func NewFileVersionStore(path string) *FileVersionStore { return &FileVersionStore{path: path} }

func (f *FileVersionStore) read() (uint64, error) {
	data, err := os.ReadFile(f.path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, errors.New("cache: cannot read the global version file")
	}
	v, err := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
	if err != nil {
		return 0, errors.New("cache: corrupt global version file")
	}
	return v, nil
}

// Current reads the persisted version.
func (f *FileVersionStore) Current(context.Context) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.read()
}

// Bump increments the version and persists it before returning.
func (f *FileVersionStore) Bump(context.Context) (uint64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, err := f.read()
	if err != nil {
		return 0, err
	}
	v++
	if err := os.MkdirAll(filepath.Dir(f.path), 0o700); err != nil {
		return 0, errors.New("cache: cannot persist the global version")
	}
	tmp, err := os.CreateTemp(filepath.Dir(f.path), ".version-*")
	if err != nil {
		return 0, errors.New("cache: cannot persist the global version")
	}
	name := tmp.Name()
	_, werr := tmp.WriteString(strconv.FormatUint(v, 10))
	cerr := tmp.Close()
	if werr != nil || cerr != nil || os.Chmod(name, 0o600) != nil || os.Rename(name, f.path) != nil {
		_ = os.Remove(name)
		return 0, errors.New("cache: cannot persist the global version")
	}
	return v, nil
}

// VersionKV is the Valkey surface the shared version needs.
type VersionKV interface {
	Incr(ctx context.Context, key string) (int64, error)
	GetInt(ctx context.Context, key string) (int64, error)
}

const valkeyVersionKey = valkeyKeyPrefix + "globalVersion"

// ValkeyVersionStore shares the version across gateway peers.
type ValkeyVersionStore struct {
	kv    VersionKV
	close func()
}

// NewValkeyVersionStoreWithClient wraps kv.
func NewValkeyVersionStoreWithClient(kv VersionKV) *ValkeyVersionStore {
	return &ValkeyVersionStore{kv: kv, close: func() {}}
}

// NewValkeyVersionStore connects to rawURL.
func NewValkeyVersionStore(rawURL string) (*ValkeyVersionStore, error) {
	opt, err := ParseValkeyURL(rawURL)
	if err != nil {
		return nil, err
	}
	c, err := valkey.NewClient(opt)
	if err != nil {
		return nil, errors.New("cache: cannot connect to Valkey")
	}
	return &ValkeyVersionStore{kv: &valkeyVersionKV{c: c}, close: c.Close}, nil
}

// Close releases the client.
func (v *ValkeyVersionStore) Close() { v.close() }

// Current reads the shared version.
func (v *ValkeyVersionStore) Current(ctx context.Context) (uint64, error) {
	n, err := v.kv.GetInt(ctx, valkeyVersionKey)
	if err != nil {
		return 0, errors.New("cache: valkey version read failed")
	}
	if n < 0 {
		n = 0
	}
	return uint64(n), nil
}

// Bump increments the shared version.
func (v *ValkeyVersionStore) Bump(ctx context.Context) (uint64, error) {
	n, err := v.kv.Incr(ctx, valkeyVersionKey)
	if err != nil || n < 0 {
		return 0, errors.New("cache: valkey version bump failed")
	}
	return uint64(n), nil
}

type valkeyVersionKV struct{ c valkey.Client }

func (k *valkeyVersionKV) Incr(ctx context.Context, key string) (int64, error) {
	return k.c.Do(ctx, k.c.B().Incr().Key(key).Build()).AsInt64()
}

func (k *valkeyVersionKV) GetInt(ctx context.Context, key string) (int64, error) {
	n, err := k.c.Do(ctx, k.c.B().Get().Key(key).Build()).AsInt64()
	if valkey.IsValkeyNil(err) {
		return 0, nil
	}
	return n, err
}
