package cache

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/quick"
	"time"
)

type fakeKV struct {
	mu     sync.Mutex
	data   map[string][]byte
	ttls   map[string]time.Duration
	calls  int
	stall  bool
	failOp bool
}

func newFakeKV() *fakeKV { return &fakeKV{data: map[string][]byte{}, ttls: map[string]time.Duration{}} }

func (f *fakeKV) wait(ctx context.Context) error {
	if f.stall {
		<-ctx.Done()
		return ctx.Err()
	}
	if f.failOp {
		return errors.New("boom password=hunter2")
	}
	return nil
}

func (f *fakeKV) Get(ctx context.Context, k string) ([]byte, bool, error) {
	f.mu.Lock()
	f.calls++
	f.mu.Unlock()
	if err := f.wait(ctx); err != nil {
		return nil, false, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.data[k]
	return v, ok, nil
}

func (f *fakeKV) SetPX(ctx context.Context, k string, v []byte, ttl time.Duration) error {
	f.mu.Lock()
	f.calls++
	f.mu.Unlock()
	if err := f.wait(ctx); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.data[k], f.ttls[k] = v, ttl
	return nil
}

func (f *fakeKV) Del(ctx context.Context, k string) error {
	if err := f.wait(ctx); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.data, k)
	return nil
}
func (f *fakeKV) Close() {}

func TestValkeyL2SetGetDelete(t *testing.T) {
	kv := newFakeKV()
	s := NewValkeyL2StoreWithClient(kv, ValkeyL2Options{MaxEntryBytes: 4096})
	ctx := context.Background()
	if err := s.Set(ctx, "page", sample("hello"), 1500*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	k := ValkeyKey("page")
	if !strings.HasPrefix(k, "sartham:l2:v1:") || len(k) != len("sartham:l2:v1:")+64 {
		t.Fatalf("key: %s", k)
	}
	if kv.ttls[k] != 1500*time.Millisecond {
		t.Fatalf("ttl: %v", kv.ttls[k])
	}
	got, ok, err := s.Get(ctx, "page")
	if err != nil || !ok || string(got.Body) != "hello" || got.Header.Get("Content-Type") != "text/html" {
		t.Fatalf("get: %v %v %v", got, ok, err)
	}
	if err := s.Delete(ctx, "page"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.Get(ctx, "page"); ok {
		t.Fatal("deleted key must miss")
	}
}

// Feature: v1-m5, Property 21: TTL clamp and key namespace.
func TestValkeyL2TTLClampProperty(t *testing.T) {
	f := func(ns int64, key string) bool {
		kv := newFakeKV()
		s := NewValkeyL2StoreWithClient(kv, ValkeyL2Options{})
		ttl := time.Duration(ns%int64(time.Hour)) + 1
		if ttl <= 0 {
			ttl = 1
		}
		if err := s.Set(context.Background(), key, sample("x"), ttl); err != nil {
			return false
		}
		stored, ok := kv.ttls[ValkeyKey(key)]
		return ok && stored >= time.Millisecond && strings.HasPrefix(ValkeyKey(key), "sartham:l2:v1:")
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
	kv := newFakeKV()
	s := NewValkeyL2StoreWithClient(kv, ValkeyL2Options{})
	_ = s.Set(context.Background(), "k", sample("x"), 100*time.Microsecond)
	if kv.ttls[ValkeyKey("k")] != time.Millisecond {
		t.Fatalf("sub-millisecond ttl must clamp to 1 ms, got %v", kv.ttls[ValkeyKey("k")])
	}
	_ = s.Set(context.Background(), "z", sample("x"), 0)
	_ = s.Set(context.Background(), "n", sample("x"), -time.Second)
	if _, ok := kv.data[ValkeyKey("z")]; ok || kv.data[ValkeyKey("n")] != nil {
		t.Fatal("ttl <= 0 must skip the write")
	}
}

func TestValkeyL2OversizeCorruptAndTimeout(t *testing.T) {
	kv := newFakeKV()
	s := NewValkeyL2StoreWithClient(kv, ValkeyL2Options{MaxEntryBytes: 100, OpTimeout: 50 * time.Millisecond})
	ctx := context.Background()
	if err := s.Set(ctx, "big", sample(strings.Repeat("x", 500)), time.Second); err != ErrEntryTooLarge {
		t.Fatalf("expected ErrEntryTooLarge, got %v", err)
	}
	if kv.calls != 0 {
		t.Fatal("an oversized entry must not reach Valkey")
	}
	kv.data[ValkeyKey("bad")] = []byte("not json")
	if r, ok, err := s.Get(ctx, "bad"); r != nil || ok || err != nil {
		t.Fatalf("corrupt payload must be a clean miss: %v %v %v", r, ok, err)
	}
	kv.data[ValkeyKey("v2")] = []byte(`{"v":2}`)
	if _, ok, err := s.Get(ctx, "v2"); ok || err != nil {
		t.Fatalf("wrong schema must be a clean miss: %v %v", ok, err)
	}
	kv.stall = true
	start := time.Now()
	_, _, err := s.Get(context.Background(), "k")
	if err == nil || time.Since(start) > time.Second {
		t.Fatalf("stalled client must time out quickly: %v after %v", err, time.Since(start))
	}
	kv.stall, kv.failOp = false, true
	_, _, err = s.Get(ctx, "k")
	if err == nil || strings.Contains(err.Error(), "hunter2") {
		t.Fatalf("runtime errors must not leak: %v", err)
	}
	_ = http.StatusOK
}

func TestValkeyURLParsing(t *testing.T) {
	cases := []struct {
		raw        string
		addr, user string
		pass       string
		db         int
		tls        bool
	}{
		{"valkey://localhost:6380/2", "localhost:6380", "", "", 2, false},
		{"redis://u:p%40ss@10.0.0.2/0", "10.0.0.2:6379", "u", "p@ss", 0, false},
		{"rediss://:secret@cache.example.com:6390", "cache.example.com:6390", "", "secret", 0, true},
		{"valkeys://user:pw@cache.example.com/5", "cache.example.com:6379", "user", "pw", 5, true},
	}
	for _, c := range cases {
		o, err := ParseValkeyURL(c.raw)
		if err != nil {
			t.Fatalf("%s: %v", c.raw, err)
		}
		if o.InitAddress[0] != c.addr || o.Username != c.user || o.Password != c.pass || o.SelectDB != c.db || (o.TLSConfig != nil) != c.tls {
			t.Errorf("%s: %+v", c.raw, o)
		}
		if c.tls && o.TLSConfig.MinVersion < 0x0303 {
			t.Errorf("%s: TLS 1.2 minimum required", c.raw)
		}
	}
	for _, bad := range []string{"http://x", "valkey://", "://", "valkey://h/notadb", "valkey://h/999"} {
		if _, err := ParseValkeyURL(bad); err != ErrInvalidValkeyURL {
			t.Errorf("%q should be invalid, got %v", bad, err)
		}
	}
}

func TestNewL2StoreFactory(t *testing.T) {
	dir := t.TempDir()
	s, err := NewL2Store(L2Config{DataDir: dir, DiskMaxMB: 16, MaxEntryMB: 1})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.(*DiskL2Store); !ok {
		t.Fatalf("empty VALKEY_URL must select disk, got %T", s)
	}
	_ = s.Close()
	if _, err := os.Stat(dir + "/cache-l2"); err != nil {
		t.Fatal("disk store directory missing")
	}
	n := len(mustReadDir(t, dir))
	_, err = NewL2Store(L2Config{ValkeyURL: "http://user:topsecret@bad", DataDir: dir})
	if err == nil || strings.Contains(err.Error(), "topsecret") {
		t.Fatalf("malformed URL must fail without leaking: %v", err)
	}
	if len(mustReadDir(t, dir)) != n {
		t.Fatal("must not fall back to disk")
	}
	if _, err := NewL2Store(L2Config{ValkeyURL: "valkey://:topsecret@127.0.0.1:1", DataDir: dir}); err == nil || strings.Contains(err.Error(), "topsecret") {
		t.Fatalf("unreachable Valkey must fail closed without leaking: %v", err)
	}
}

func mustReadDir(t *testing.T, d string) []os.DirEntry {
	t.Helper()
	e, err := os.ReadDir(d)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

// TestValkeyL2Integration needs a real server: set VALKEY_TEST_URL.
func TestValkeyL2Integration(t *testing.T) {
	u := os.Getenv("VALKEY_TEST_URL")
	if u == "" {
		t.Skip("VALKEY_TEST_URL is not set")
	}
	s, err := NewValkeyL2Store(u, ValkeyL2Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	if err := s.Set(ctx, "it", sample("v"), 5*time.Second); err != nil {
		t.Fatal(err)
	}
	if got, ok, err := s.Get(ctx, "it"); err != nil || !ok || string(got.Body) != "v" {
		t.Fatalf("round trip: %v %v %v", got, ok, err)
	}
	_ = s.Delete(ctx, "it")
}

func TestValkeyL2DeletesCorruptEntry(t *testing.T) {
	kv := newFakeKV()
	s := NewValkeyL2StoreWithClient(kv, ValkeyL2Options{MaxEntryBytes: 100, OpTimeout: 50 * time.Millisecond})
	kv.data[ValkeyKey("bad")] = []byte("not json")
	if _, ok, err := s.Get(context.Background(), "bad"); ok || err != nil {
		t.Fatalf("%v %v", ok, err)
	}
	if _, still := kv.data[ValkeyKey("bad")]; still {
		t.Fatal("a corrupt entry must be deleted")
	}
}
