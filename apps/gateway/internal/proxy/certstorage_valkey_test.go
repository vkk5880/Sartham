package proxy

import (
	"context"
	"errors"
	"io/fs"
	"path"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeCertKV struct {
	mu   sync.Mutex
	now  time.Time
	data map[string][]byte
	exp  map[string]time.Time
}

func newFakeCertKV() *fakeCertKV {
	return &fakeCertKV{now: time.Unix(1000, 0), data: map[string][]byte{}, exp: map[string]time.Time{}}
}

func (f *fakeCertKV) advance(d time.Duration) { f.mu.Lock(); f.now = f.now.Add(d); f.mu.Unlock() }

func (f *fakeCertKV) gc() {
	for k, e := range f.exp {
		if !f.now.Before(e) {
			delete(f.data, k)
			delete(f.exp, k)
		}
	}
}

func (f *fakeCertKV) Get(_ context.Context, k string) ([]byte, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gc()
	v, ok := f.data[k]
	return append([]byte(nil), v...), ok, nil
}
func (f *fakeCertKV) Set(_ context.Context, k string, v []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.data[k] = append([]byte(nil), v...)
	delete(f.exp, k)
	return nil
}
func (f *fakeCertKV) Del(_ context.Context, keys ...string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, k := range keys {
		delete(f.data, k)
		delete(f.exp, k)
	}
	return nil
}
func (f *fakeCertKV) Scan(_ context.Context, pat string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gc()
	// Only trailing-star patterns are used; escapes are removed for matching.
	lit := strings.NewReplacer(`\*`, "*", `\?`, "?", `\[`, "[", `\]`, "]", `\\`, `\`).Replace(strings.TrimSuffix(pat, "*"))
	var out []string
	for k := range f.data {
		if strings.HasPrefix(k, lit) {
			out = append(out, k)
		}
	}
	return out, nil
}
func (f *fakeCertKV) SetNXPX(_ context.Context, k, v string, ttl time.Duration) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gc()
	if _, ok := f.data[k]; ok {
		return false, nil
	}
	f.data[k] = []byte(v)
	f.exp[k] = f.now.Add(ttl)
	return true, nil
}
func (f *fakeCertKV) DelIfEquals(_ context.Context, k, tok string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gc()
	if string(f.data[k]) != tok {
		return false, nil
	}
	delete(f.data, k)
	delete(f.exp, k)
	return true, nil
}
func (f *fakeCertKV) ExpireIfEquals(_ context.Context, k, tok string, ttl time.Duration) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gc()
	if string(f.data[k]) != tok {
		return false, nil
	}
	f.exp[k] = f.now.Add(ttl)
	return true, nil
}
func (f *fakeCertKV) Close() {}

func newTestStorage(t *testing.T, kv CertKV, prefix string) *ValkeyCertStorage {
	t.Helper()
	s, err := NewValkeyCertStorageWithClient(kv, prefix)
	if err != nil {
		t.Fatal(err)
	}
	s.poll = time.Millisecond
	return s
}

func TestCertStorageCRUD(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	s := newTestStorage(t, kv, "")
	if _, err := s.Load(ctx, "a/b.crt"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("want ErrNotExist, got %v", err)
	}
	if err := s.Store(ctx, "certificates/x/a.crt", []byte("PEM")); err != nil {
		t.Fatal(err)
	}
	got, err := s.Load(ctx, "certificates/x/a.crt")
	if err != nil || string(got) != "PEM" {
		t.Fatalf("load: %q %v", got, err)
	}
	for k := range kv.data {
		if !strings.HasPrefix(k, "sartham:certmagic:") {
			t.Fatalf("key without prefix: %s", k)
		}
	}
	if !s.Exists(ctx, "certificates/x/a.crt") || !s.Exists(ctx, "certificates/x") || s.Exists(ctx, "certificates/y") {
		t.Fatal("exists wrong")
	}
	if err := s.Delete(ctx, "certificates/missing"); err != nil {
		t.Fatalf("delete missing must be nil: %v", err)
	}
	_ = s.Store(ctx, "certificates/x/a.key", []byte("K"))
	_ = s.Store(ctx, "certificates/xy/b.crt", []byte("B"))
	if err := s.Delete(ctx, "certificates/x"); err != nil {
		t.Fatal(err)
	}
	if s.Exists(ctx, "certificates/x/a.crt") || s.Exists(ctx, "certificates/x") {
		t.Fatal("subtree not deleted")
	}
	if !s.Exists(ctx, "certificates/xy/b.crt") {
		t.Fatal("sibling with shared prefix must survive")
	}
}

func TestCertStorageListAndStat(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	s := newTestStorage(t, kv, "")
	s.now = func() time.Time { return time.Unix(5000, 0) }
	for _, k := range []string{"a/b/1.crt", "a/b/2.crt", "a/c.txt", "z"} {
		if err := s.Store(ctx, k, []byte("v")); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.List(ctx, "a", false)
	if err != nil || !reflect.DeepEqual(got, []string{"a/b", "a/c.txt"}) {
		t.Fatalf("non-recursive: %v %v", got, err)
	}
	got, err = s.List(ctx, "a", true)
	if err != nil || !reflect.DeepEqual(got, []string{"a/b", "a/b/1.crt", "a/b/2.crt", "a/c.txt"}) {
		t.Fatalf("recursive: %v %v", got, err)
	}
	got, _ = s.List(ctx, "", false)
	if !reflect.DeepEqual(got, []string{"a", "z"}) {
		t.Fatalf("root: %v", got)
	}
	if _, err := s.List(ctx, "nope", true); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("missing list: %v", err)
	}
	fi, err := s.Stat(ctx, "a/c.txt")
	if err != nil || !fi.IsTerminal || fi.Size != 1 || !fi.Modified.Equal(time.Unix(5000, 0)) || fi.Key != "a/c.txt" {
		t.Fatalf("stat file: %+v %v", fi, err)
	}
	fi, err = s.Stat(ctx, "a/b")
	if err != nil || fi.IsTerminal {
		t.Fatalf("stat dir: %+v %v", fi, err)
	}
	if _, err := s.Stat(ctx, "q"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("stat missing: %v", err)
	}
}

func TestCertStorageRejectsBadKeys(t *testing.T) {
	ctx := context.Background()
	s := newTestStorage(t, newFakeCertKV(), "")
	for _, k := range []string{"", "/abs", "../x", "a/../b", "a//b", "a/./b", `a\b`, "a\x00b", "a\nb"} {
		if err := s.Store(ctx, k, []byte("v")); !errors.Is(err, ErrInvalidCertKey) {
			t.Errorf("store %q: %v", k, err)
		}
	}
	if _, err := s.Load(ctx, "../etc/passwd"); !errors.Is(err, ErrInvalidCertKey) {
		t.Error("load traversal accepted")
	}
	if s.Exists(ctx, "a/../b") {
		t.Error("exists traversal")
	}
	if _, err := s.List(ctx, "..", true); !errors.Is(err, ErrInvalidCertKey) {
		t.Error("list traversal accepted")
	}
	if err := s.Lock(ctx, "../lock"); !errors.Is(err, ErrInvalidCertKey) {
		t.Error("lock traversal accepted")
	}
}

func TestCertStorageGlobMetacharsAreLiteral(t *testing.T) {
	ctx := context.Background()
	s := newTestStorage(t, newFakeCertKV(), "")
	_ = s.Store(ctx, "a*/x", []byte("1"))
	_ = s.Store(ctx, "ab/y", []byte("2"))
	got, err := s.List(ctx, "a*", false)
	if err != nil || !reflect.DeepEqual(got, []string{"a*/x"}) {
		t.Fatalf("%v %v", got, err)
	}
}

func TestCertStoragePrefixOption(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	s := newTestStorage(t, kv, "prod")
	_ = s.Store(ctx, "k", []byte("v"))
	for k := range kv.data {
		if !strings.HasPrefix(k, "sartham:certmagic:prod:") {
			t.Fatalf("bad key %s", k)
		}
	}
	for _, bad := range []string{"a b", "a*", "x/y", strings.Repeat("a", 65)} {
		if _, err := NewValkeyCertStorageWithClient(kv, bad); !errors.Is(err, ErrInvalidCertPrefix) {
			t.Errorf("prefix %q accepted", bad)
		}
	}
}

func TestCertStorageLockContentionTTLAndOwner(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	a := newTestStorage(t, kv, "")
	b := newTestStorage(t, kv, "")
	if err := a.Lock(ctx, "issue/example.com"); err != nil {
		t.Fatal(err)
	}
	if ok, err := b.TryLock(ctx, "issue/example.com"); ok || err != nil {
		t.Fatalf("contended TryLock: %v %v", ok, err)
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if err := b.Lock(cctx, "issue/example.com"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked Lock should honor ctx: %v", err)
	}
	// A process that never took the lock cannot release it.
	if err := b.Unlock(ctx, "issue/example.com"); !errors.Is(err, ErrCertLockNotHeld) {
		t.Fatalf("non-owner unlock: %v", err)
	}
	if ok, _ := b.TryLock(ctx, "issue/example.com"); ok {
		t.Fatal("lock must still be held")
	}
	// TTL expiry hands the lock to b; a's late Unlock must not release b's lock.
	kv.advance(certLockTTL + time.Second)
	if ok, err := b.TryLock(ctx, "issue/example.com"); !ok || err != nil {
		t.Fatalf("lock should be free after TTL: %v %v", ok, err)
	}
	if err := a.Unlock(ctx, "issue/example.com"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := a.TryLock(ctx, "issue/example.com"); ok {
		t.Fatal("stale owner released the new owner's lock")
	}
	if err := b.Unlock(ctx, "issue/example.com"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := a.TryLock(ctx, "issue/example.com"); !ok {
		t.Fatal("lock should be free after owner unlock")
	}
}

func TestCertStorageLockRenewal(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	a := newTestStorage(t, kv, "")
	b := newTestStorage(t, kv, "")
	if err := a.Lock(ctx, "l"); err != nil {
		t.Fatal(err)
	}
	kv.advance(certLockTTL - time.Second)
	if err := a.RenewLockLease(ctx, "l", certLockTTL); err != nil {
		t.Fatal(err)
	}
	kv.advance(certLockTTL - time.Second)
	if ok, _ := b.TryLock(ctx, "l"); ok {
		t.Fatal("renewed lock expired early")
	}
	if err := b.RenewLockLease(ctx, "l", time.Second); !errors.Is(err, ErrCertLockNotHeld) {
		t.Fatalf("non-owner renew: %v", err)
	}
	kv.advance(2 * time.Second)
	if ok, _ := b.TryLock(ctx, "l"); !ok {
		t.Fatal("lock should expire after renewed TTL")
	}
	if err := a.RenewLockLease(ctx, "l", certLockTTL); !errors.Is(err, ErrCertLockNotHeld) {
		t.Fatalf("renew after loss: %v", err)
	}
}

func TestCertStorageLockWaitsForRelease(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	a := newTestStorage(t, kv, "")
	b := newTestStorage(t, kv, "")
	_ = a.Lock(ctx, "w")
	done := make(chan error, 1)
	go func() { done <- b.Lock(ctx, "w") }()
	time.Sleep(10 * time.Millisecond)
	_ = a.Unlock(ctx, "w")
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Lock did not acquire after release")
	}
}

func TestTLSOptionsStorageValidation(t *testing.T) {
	base := TLSOptions{Mode: TLSModeDirect, Domain: "example.com"}
	for _, st := range []string{"", "file", "FILE"} {
		o := base
		o.Storage = st
		if err := ValidateTLSOptions(o); err != nil {
			t.Errorf("%q: %v", st, err)
		}
	}
	o := base
	o.Storage = "valkey"
	if err := ValidateTLSOptions(o); !errors.Is(err, ErrCertStorageNeedsValkey) {
		t.Errorf("valkey w/o url: %v", err)
	}
	o.ValkeyURL = "valkey://v:6379"
	if err := ValidateTLSOptions(o); err != nil {
		t.Errorf("valkey: %v", err)
	}
	o.Storage = "s3"
	if err := ValidateTLSOptions(o); !errors.Is(err, ErrInvalidCertStorage) {
		t.Errorf("s3: %v", err)
	}
}

func TestBuildCertmagicConfigUsesValkeyStorage(t *testing.T) {
	s := newTestStorage(t, newFakeCertKV(), "")
	b, err := BuildCertmagicConfig(TLSOptions{Mode: TLSModeDirect, Domain: "example.com", Storage: "valkey", StorageOverride: s, DataDir: path.Join(t.TempDir(), "unused")})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if b.Config.Storage != s {
		t.Fatal("valkey storage not wired into certmagic config")
	}
}

func TestCertStorageLockStaleLocalTokenAndHolderIsolation(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	s := newTestStorage(t, kv, "")
	const name = "issue/example.com"
	if ok, err := s.TryLock(ctx, name); !ok || err != nil {
		t.Fatalf("first lock: %v %v", ok, err)
	}
	oldTok, _ := s.token(name)
	// Same process, previous holder still live: second holder is refused and
	// the first holder's token is untouched.
	if ok, _ := s.TryLock(ctx, name); ok {
		t.Fatal("second in-process holder must not acquire a live lock")
	}
	if tok, _ := s.token(name); tok != oldTok {
		t.Fatal("live holder token was overwritten")
	}
	// Lease lapses without renewal: stale local token must not block forever.
	kv.advance(certLockTTL + time.Second)
	if ok, err := s.TryLock(ctx, name); !ok || err != nil {
		t.Fatalf("re-acquire after TTL expiry: %v %v", ok, err)
	}
	newTok, _ := s.token(name)
	if newTok == oldTok {
		t.Fatal("token must be replaced after expiry")
	}
	// The new holder's lock must still be present in Valkey.
	raw, found, _ := kv.Get(ctx, s.lockKey(name))
	if !found || string(raw) != newTok {
		t.Fatalf("new lock missing: %q %v", raw, found)
	}
	// Old holder's late Unlock removes the local entry only through the
	// current token; a second Unlock then reports not-held, and a third
	// party cannot acquire while the key is live.
	if err := s.Unlock(ctx, name); err != nil {
		t.Fatal(err)
	}
	if err := s.Unlock(ctx, name); !errors.Is(err, ErrCertLockNotHeld) {
		t.Fatalf("double unlock: %v", err)
	}
}

func TestCertStorageOldHolderUnlockKeepsNewHolderLock(t *testing.T) {
	ctx := context.Background()
	kv := newFakeCertKV()
	s := newTestStorage(t, kv, "")
	const name = "issue/example.org"
	if ok, _ := s.TryLock(ctx, name); !ok {
		t.Fatal("lock")
	}
	oldTok, _ := s.token(name)
	kv.advance(certLockTTL + time.Second)
	// Another process (separate storage) wins after expiry.
	other := newTestStorage(t, kv, "")
	if ok, _ := other.TryLock(ctx, name); !ok {
		t.Fatal("other should win after expiry")
	}
	// Old holder unlocks with its own stale token; the compare-token delete
	// must leave the new holder's key intact.
	if err := s.Unlock(ctx, name); err != nil {
		t.Fatal(err)
	}
	newTok, _ := other.token(name)
	raw, found, _ := kv.Get(ctx, s.lockKey(name))
	if !found || string(raw) != newTok || newTok == oldTok {
		t.Fatalf("new holder's lock was deleted: %q %v", raw, found)
	}
}
