package proxy

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/caddyserver/certmagic"
	"github.com/valkey-io/valkey-go"

	"github.com/sartham/gateway/internal/cache"
)

const (
	certKeyPrefix       = "sartham:certmagic:"
	certLockTTL         = 60 * time.Second
	certLockPoll        = 250 * time.Millisecond
	certOpTimeout       = 5 * time.Second
	certScanCount       = 500
	certMaxKeyLen       = 1024
	certMaxPrefixSuffix = 64
	certEnvelopeHeader  = 8
)

// Certificate storage errors. They never carry a key value or a credential.
var (
	ErrInvalidCertKey      = errors.New("proxy: invalid certificate storage key")
	ErrInvalidCertPrefix   = errors.New("proxy: invalid certificate storage key prefix")
	ErrCertStorageFailed   = errors.New("proxy: certificate storage backend failed")
	ErrCertLockNotHeld     = errors.New("proxy: certificate lock is not held by this process")
	errCertCorruptEnvelope = errors.New("proxy: certificate storage entry is corrupt")
)

// CertKV is the minimal key-value surface ValkeyCertStorage needs. Tests inject a fake.
type CertKV interface {
	Get(ctx context.Context, key string) (value []byte, found bool, err error)
	// Set stores value with no expiry.
	Set(ctx context.Context, key string, value []byte) error
	Del(ctx context.Context, keys ...string) error
	// Scan returns every key matching the glob pattern, using cursor iteration.
	Scan(ctx context.Context, pattern string) ([]string, error)
	// SetNXPX sets key only when absent, with a millisecond TTL.
	SetNXPX(ctx context.Context, key, value string, ttl time.Duration) (bool, error)
	// DelIfEquals deletes key only when its value equals token.
	DelIfEquals(ctx context.Context, key, token string) (bool, error)
	// ExpireIfEquals refreshes the TTL only when the value equals token.
	ExpireIfEquals(ctx context.Context, key, token string, ttl time.Duration) (bool, error)
	Close()
}

// ValkeyCertStorage implements certmagic.Storage, certmagic.TryLocker and
// certmagic.LockLeaseRenewer on top of Valkey. Data keys live under
// <prefix>d:<key> and locks under <prefix>l:<name>.
type ValkeyCertStorage struct {
	kv      CertKV
	prefix  string
	lockTTL time.Duration
	poll    time.Duration
	now     func() time.Time

	mu     sync.Mutex
	tokens map[string]string
}

var (
	_ certmagic.Storage          = (*ValkeyCertStorage)(nil)
	_ certmagic.TryLocker        = (*ValkeyCertStorage)(nil)
	_ certmagic.LockLeaseRenewer = (*ValkeyCertStorage)(nil)
)

// NewValkeyCertStorageWithClient wraps kv. extraPrefix is an optional operator
// namespace (letters, digits, '-', '_', '.', ':'), appended to sartham:certmagic:.
func NewValkeyCertStorageWithClient(kv CertKV, extraPrefix string) (*ValkeyCertStorage, error) {
	p := certKeyPrefix
	if extraPrefix = strings.TrimSpace(extraPrefix); extraPrefix != "" {
		if len(extraPrefix) > certMaxPrefixSuffix {
			return nil, ErrInvalidCertPrefix
		}
		for _, r := range extraPrefix {
			ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.' || r == ':'
			if !ok {
				return nil, ErrInvalidCertPrefix
			}
		}
		p += strings.TrimSuffix(extraPrefix, ":") + ":"
	}
	return &ValkeyCertStorage{kv: kv, prefix: p, lockTTL: certLockTTL, poll: certLockPoll, now: time.Now, tokens: map[string]string{}}, nil
}

// NewValkeyCertStorage connects to rawURL (valkey://, redis://, valkeys://, rediss://).
func NewValkeyCertStorage(rawURL, extraPrefix string) (*ValkeyCertStorage, error) {
	opt, err := cache.ParseValkeyURL(rawURL)
	if err != nil {
		return nil, err
	}
	c, err := valkey.NewClient(opt)
	if err != nil {
		return nil, errors.New("proxy: cannot connect to Valkey for certificate storage")
	}
	return NewValkeyCertStorageWithClient(&valkeyCertKV{c: c}, extraPrefix)
}

// Close closes the backend client.
func (s *ValkeyCertStorage) Close() { s.kv.Close() }

// cleanKey validates a certmagic key and returns it without a trailing slash.
// An empty key is allowed only when allowEmpty is set (List of the root).
func cleanKey(key string, allowEmpty bool) (string, error) {
	key = strings.TrimSuffix(key, "/")
	if key == "" {
		if allowEmpty {
			return "", nil
		}
		return "", ErrInvalidCertKey
	}
	if len(key) > certMaxKeyLen || strings.HasPrefix(key, "/") || strings.ContainsAny(key, "\\\x00") {
		return "", ErrInvalidCertKey
	}
	for _, r := range key {
		if r < 0x20 || r == 0x7f {
			return "", ErrInvalidCertKey
		}
	}
	for _, seg := range strings.Split(key, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrInvalidCertKey
		}
	}
	return key, nil
}

func (s *ValkeyCertStorage) dataKey(key string) string  { return s.prefix + "d:" + key }
func (s *ValkeyCertStorage) lockKey(name string) string { return s.prefix + "l:" + name }

// globEscape escapes Valkey glob metacharacters in a literal.
func globEscape(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch r {
		case '*', '?', '[', ']', '\\':
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

func (s *ValkeyCertStorage) op(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, certOpTimeout)
}

// envelope: 8-byte big-endian unix-nano modification time, then the value.
func (s *ValkeyCertStorage) seal(value []byte) []byte {
	out := make([]byte, certEnvelopeHeader+len(value))
	binary.BigEndian.PutUint64(out, uint64(s.now().UnixNano()))
	copy(out[certEnvelopeHeader:], value)
	return out
}

func unseal(raw []byte) ([]byte, time.Time, error) {
	if len(raw) < certEnvelopeHeader {
		return nil, time.Time{}, errCertCorruptEnvelope
	}
	return raw[certEnvelopeHeader:], time.Unix(0, int64(binary.BigEndian.Uint64(raw))), nil
}

// Store implements certmagic.Storage.
func (s *ValkeyCertStorage) Store(ctx context.Context, key string, value []byte) error {
	k, err := cleanKey(key, false)
	if err != nil {
		return err
	}
	ctx, cancel := s.op(ctx)
	defer cancel()
	if err := s.kv.Set(ctx, s.dataKey(k), s.seal(value)); err != nil {
		return ErrCertStorageFailed
	}
	return nil
}

// Load implements certmagic.Storage. A missing key returns fs.ErrNotExist.
func (s *ValkeyCertStorage) Load(ctx context.Context, key string) ([]byte, error) {
	k, err := cleanKey(key, false)
	if err != nil {
		return nil, err
	}
	ctx, cancel := s.op(ctx)
	defer cancel()
	raw, found, err := s.kv.Get(ctx, s.dataKey(k))
	if err != nil {
		return nil, ErrCertStorageFailed
	}
	if !found {
		return nil, fs.ErrNotExist
	}
	v, _, err := unseal(raw)
	return v, err
}

// children returns the data keys strictly under k (k + "/...").
func (s *ValkeyCertStorage) children(ctx context.Context, k string) ([]string, error) {
	pat := globEscape(s.dataKey(k)) + "/*"
	keys, err := s.kv.Scan(ctx, pat)
	if err != nil {
		return nil, ErrCertStorageFailed
	}
	return keys, nil
}

// Delete implements certmagic.Storage; it removes the key and everything beneath it.
func (s *ValkeyCertStorage) Delete(ctx context.Context, key string) error {
	k, err := cleanKey(key, false)
	if err != nil {
		return err
	}
	ctx, cancel := s.op(ctx)
	defer cancel()
	sub, err := s.children(ctx, k)
	if err != nil {
		return err
	}
	all := append(sub, s.dataKey(k))
	for i := 0; i < len(all); i += certScanCount {
		end := min(i+certScanCount, len(all))
		if err := s.kv.Del(ctx, all[i:end]...); err != nil {
			return ErrCertStorageFailed
		}
	}
	return nil
}

// Exists implements certmagic.Storage (file or directory).
func (s *ValkeyCertStorage) Exists(ctx context.Context, key string) bool {
	k, err := cleanKey(key, false)
	if err != nil {
		return false
	}
	ctx, cancel := s.op(ctx)
	defer cancel()
	if _, found, err := s.kv.Get(ctx, s.dataKey(k)); err != nil {
		return false
	} else if found {
		return true
	}
	sub, err := s.children(ctx, k)
	return err == nil && len(sub) > 0
}

// List implements certmagic.Storage. Non-recursive lists the direct children
// (files and directories); recursive lists every descendant.
func (s *ValkeyCertStorage) List(ctx context.Context, path string, recursive bool) ([]string, error) {
	p, err := cleanKey(path, true)
	if err != nil {
		return nil, err
	}
	ctx, cancel := s.op(ctx)
	defer cancel()
	base := s.dataKey("")
	if p != "" {
		base = s.dataKey(p) + "/"
	}
	keys, err := s.kv.Scan(ctx, globEscape(base)+"*")
	if err != nil {
		return nil, ErrCertStorageFailed
	}
	if len(keys) == 0 {
		return nil, fs.ErrNotExist
	}
	set := map[string]struct{}{}
	for _, full := range keys {
		rel := strings.TrimPrefix(full, base)
		if rel == full || rel == "" {
			continue
		}
		join := func(r string) string {
			if p == "" {
				return r
			}
			return p + "/" + r
		}
		if recursive {
			segs := strings.Split(rel, "/")
			for i := range segs {
				set[join(strings.Join(segs[:i+1], "/"))] = struct{}{}
			}
			continue
		}
		set[join(strings.SplitN(rel, "/", 2)[0])] = struct{}{}
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out, nil
}

// Stat implements certmagic.Storage.
func (s *ValkeyCertStorage) Stat(ctx context.Context, key string) (certmagic.KeyInfo, error) {
	k, err := cleanKey(key, false)
	if err != nil {
		return certmagic.KeyInfo{}, err
	}
	ctx, cancel := s.op(ctx)
	defer cancel()
	raw, found, err := s.kv.Get(ctx, s.dataKey(k))
	if err != nil {
		return certmagic.KeyInfo{}, ErrCertStorageFailed
	}
	if found {
		v, mod, err := unseal(raw)
		if err != nil {
			return certmagic.KeyInfo{}, err
		}
		return certmagic.KeyInfo{Key: k, Modified: mod, Size: int64(len(v)), IsTerminal: true}, nil
	}
	sub, err := s.children(ctx, k)
	if err != nil {
		return certmagic.KeyInfo{}, err
	}
	if len(sub) == 0 {
		return certmagic.KeyInfo{}, fs.ErrNotExist
	}
	return certmagic.KeyInfo{Key: k, IsTerminal: false}, nil
}

func newLockToken() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// TryLock implements certmagic.TryLocker. The lock expires after the lock TTL
// unless renewed through RenewLockLease.
func (s *ValkeyCertStorage) TryLock(ctx context.Context, name string) (bool, error) {
	n, err := cleanKey(name, false)
	if err != nil {
		return false, err
	}
	tok, err := newLockToken()
	if err != nil {
		return false, ErrCertStorageFailed
	}
	octx, cancel := s.op(ctx)
	defer cancel()
	// A local token means an earlier holder in this process never released.
	// Keep it only while Valkey still shows that token; otherwise it is stale.
	if old, held := s.token(n); held {
		raw, found, err := s.kv.Get(octx, s.lockKey(n))
		if err != nil {
			return false, ErrCertStorageFailed
		}
		if found && string(raw) == old {
			return false, nil
		}
		s.mu.Lock()
		if s.tokens[n] == old {
			delete(s.tokens, n)
		}
		s.mu.Unlock()
	}
	ok, err := s.kv.SetNXPX(octx, s.lockKey(n), tok, s.lockTTL)
	if err != nil {
		return false, ErrCertStorageFailed
	}
	if !ok {
		return false, nil
	}
	s.mu.Lock()
	if _, exists := s.tokens[n]; exists {
		// Another in-process holder registered first; never overwrite its token.
		s.mu.Unlock()
		if _, err := s.kv.DelIfEquals(octx, s.lockKey(n), tok); err != nil {
			return false, ErrCertStorageFailed
		}
		return false, nil
	}
	s.tokens[n] = tok
	s.mu.Unlock()
	return true, nil
}

// Lock implements certmagic.Locker. It polls until acquired or ctx ends.
func (s *ValkeyCertStorage) Lock(ctx context.Context, name string) error {
	for {
		ok, err := s.TryLock(ctx, name)
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
		t := time.NewTimer(s.poll)
		select {
		case <-ctx.Done():
			t.Stop()
			return ctx.Err()
		case <-t.C:
		}
	}
}

func (s *ValkeyCertStorage) token(n string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tokens[n]
	return t, ok
}

// Unlock implements certmagic.Locker. Only the owner's token releases the lock;
// a lock that expired and was taken by another owner is left untouched.
func (s *ValkeyCertStorage) Unlock(ctx context.Context, name string) error {
	n, err := cleanKey(name, false)
	if err != nil {
		return err
	}
	tok, ok := s.token(n)
	if !ok {
		return ErrCertLockNotHeld
	}
	s.mu.Lock()
	delete(s.tokens, n)
	s.mu.Unlock()
	octx, cancel := s.op(ctx)
	defer cancel()
	if _, err := s.kv.DelIfEquals(octx, s.lockKey(n), tok); err != nil {
		return ErrCertStorageFailed
	}
	return nil
}

// RenewLockLease implements certmagic.LockLeaseRenewer.
func (s *ValkeyCertStorage) RenewLockLease(ctx context.Context, lockKey string, leaseDuration time.Duration) error {
	n, err := cleanKey(lockKey, false)
	if err != nil {
		return err
	}
	tok, ok := s.token(n)
	if !ok {
		return ErrCertLockNotHeld
	}
	if leaseDuration <= 0 {
		leaseDuration = s.lockTTL
	}
	octx, cancel := s.op(ctx)
	defer cancel()
	renewed, err := s.kv.ExpireIfEquals(octx, s.lockKey(n), tok, leaseDuration)
	if err != nil {
		return ErrCertStorageFailed
	}
	if !renewed {
		return ErrCertLockNotHeld
	}
	return nil
}

// valkeyCertKV adapts a valkey-go client to CertKV.
type valkeyCertKV struct{ c valkey.Client }

const (
	luaDelIfEquals    = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`
	luaExpireIfEquals = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) else return 0 end`
)

func (k *valkeyCertKV) Get(ctx context.Context, key string) ([]byte, bool, error) {
	b, err := k.c.Do(ctx, k.c.B().Get().Key(key).Build()).AsBytes()
	if err != nil {
		if valkey.IsValkeyNil(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return b, true, nil
}

func (k *valkeyCertKV) Set(ctx context.Context, key string, value []byte) error {
	return k.c.Do(ctx, k.c.B().Set().Key(key).Value(string(value)).Build()).Error()
}

func (k *valkeyCertKV) Del(ctx context.Context, keys ...string) error {
	if len(keys) == 0 {
		return nil
	}
	return k.c.Do(ctx, k.c.B().Del().Key(keys...).Build()).Error()
}

func (k *valkeyCertKV) Scan(ctx context.Context, pattern string) ([]string, error) {
	var out []string
	var cursor uint64
	for {
		e, err := k.c.Do(ctx, k.c.B().Scan().Cursor(cursor).Match(pattern).Count(certScanCount).Build()).AsScanEntry()
		if err != nil {
			return nil, err
		}
		out = append(out, e.Elements...)
		cursor = e.Cursor
		if cursor == 0 {
			return out, nil
		}
	}
}

func (k *valkeyCertKV) SetNXPX(ctx context.Context, key, value string, ttl time.Duration) (bool, error) {
	err := k.c.Do(ctx, k.c.B().Set().Key(key).Value(value).Nx().PxMilliseconds(ttl.Milliseconds()).Build()).Error()
	if err != nil {
		if valkey.IsValkeyNil(err) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func (k *valkeyCertKV) DelIfEquals(ctx context.Context, key, token string) (bool, error) {
	n, err := k.c.Do(ctx, k.c.B().Eval().Script(luaDelIfEquals).Numkeys(1).Key(key).Arg(token).Build()).AsInt64()
	return n == 1, err
}

func (k *valkeyCertKV) ExpireIfEquals(ctx context.Context, key, token string, ttl time.Duration) (bool, error) {
	n, err := k.c.Do(ctx, k.c.B().Eval().Script(luaExpireIfEquals).Numkeys(1).Key(key).Arg(token, fmt.Sprint(ttl.Milliseconds())).Build()).AsInt64()
	return n == 1, err
}

func (k *valkeyCertKV) Close() { k.c.Close() }
