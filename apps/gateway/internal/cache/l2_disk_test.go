package cache

import (
	"bytes"
	"context"
	"fmt"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/quick"
	"time"
)

func sample(body string) *CachedResponse {
	return &CachedResponse{
		SchemaVersion: CachedResponseSchemaVersion, Version: 7, StatusCode: 200,
		Header: http.Header{"Content-Type": {"text/html"}}, Body: []byte(body),
		ExpiresAtUnixNano: 123456789, Path: "/p", StoredAtUnixNano: 99,
	}
}

func TestL2EnvelopeRoundTrip(t *testing.T) {
	in := sample("hello")
	data, err := MarshalCachedResponse(in, 1024)
	if err != nil {
		t.Fatal(err)
	}
	out, err := UnmarshalCachedResponse(data, 1024)
	if err != nil || out.Version != 7 || out.StatusCode != 200 || out.ExpiresAtUnixNano != 123456789 ||
		out.Header.Get("Content-Type") != "text/html" || string(out.Body) != "hello" || out.SchemaVersion != 1 {
		t.Fatalf("round trip mismatch: %+v %v", out, err)
	}
	if _, err := MarshalCachedResponse(sample(strings.Repeat("x", 2000)), 1024); err != ErrEntryTooLarge {
		t.Fatalf("expected too large, got %v", err)
	}
	bad := sample("x")
	bad.SchemaVersion = 9
	if _, err := MarshalCachedResponse(bad, 1024); err != ErrSchemaVersion {
		t.Fatalf("expected schema error, got %v", err)
	}
	if _, err := UnmarshalCachedResponse(data[:len(data)/2], 1024); err == nil {
		t.Fatal("truncated bytes must fail")
	}
	if _, err := UnmarshalCachedResponse([]byte(`{"v":2}`), 1024); err != ErrSchemaVersion {
		t.Fatalf("wrong version must fail, got %v", err)
	}
}

// Feature: v1-m5, Property 19: CachedResponse round trip.
func TestL2EnvelopeRoundTripProperty(t *testing.T) {
	f := func(body []byte, status uint16, ver uint64, exp int64) bool {
		in := &CachedResponse{Version: ver, StatusCode: int(status), Header: http.Header{"X": {"y"}}, Body: body, ExpiresAtUnixNano: exp}
		data, err := MarshalCachedResponse(in, 1<<20)
		if err != nil {
			return len(body) > 1<<20
		}
		out, err := UnmarshalCachedResponse(data, 1<<20)
		return err == nil && out.Version == ver && out.StatusCode == int(status) && bytes.Equal(out.Body, body) && out.ExpiresAtUnixNano == exp
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
}

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *fakeClock) Add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func newDisk(t *testing.T, max int64, clk *fakeClock) *DiskL2Store {
	t.Helper()
	s, err := NewDiskL2Store(filepath.Join(t.TempDir(), "l2"), DiskL2Options{MaxDiskBytes: max, MaxEntryBytes: 4096, SweepInterval: -1, Now: clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func TestDiskL2RoundTripPermsAndExpiry(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	s := newDisk(t, 1<<20, clk)
	ctx := context.Background()
	if err := s.Set(ctx, "k", sample("body"), time.Minute); err != nil {
		t.Fatal(err)
	}
	got, ok, err := s.Get(ctx, "k")
	if !ok || err != nil || string(got.Body) != "body" {
		t.Fatalf("get failed: %v %v", ok, err)
	}
	p := s.path(hashKey("k"))
	fi, err := os.Stat(p)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("file mode %v %v", fi, err)
	}
	di, _ := os.Stat(filepath.Dir(p))
	if di.Mode().Perm() != 0o700 {
		t.Fatalf("shard mode %v", di.Mode().Perm())
	}
	clk.Add(2 * time.Minute)
	if _, ok, _ := s.Get(ctx, "k"); ok {
		t.Fatal("expired entry must miss")
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("expired file must be removed")
	}
	_ = s.Set(ctx, "d", sample("x"), time.Minute)
	_ = s.Delete(ctx, "d")
	if _, ok, _ := s.Get(ctx, "d"); ok {
		t.Fatal("deleted entry must miss")
	}
	if err := s.Set(ctx, "z", sample("x"), 0); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.Get(ctx, "z"); ok {
		t.Fatal("ttl<=0 must skip the write")
	}
}

func TestDiskL2TooLargeAndCorrupt(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	s := newDisk(t, 1<<20, clk)
	ctx := context.Background()
	if err := s.Set(ctx, "big", sample(strings.Repeat("x", 5000)), time.Minute); err != ErrEntryTooLarge {
		t.Fatalf("expected too large, got %v", err)
	}
	_ = s.Set(ctx, "c", sample("ok"), time.Minute)
	p := s.path(hashKey("c"))
	if err := os.WriteFile(p, []byte("not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if r, ok, err := s.Get(ctx, "c"); r != nil || ok || err != nil {
		t.Fatalf("corrupt must be a clean miss: %v %v %v", r, ok, err)
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("corrupt file must be removed")
	}
}

// Feature: v1-m5, Property 20: disk L2 stays within its byte budget.
func TestDiskL2QuotaEviction(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	const budget = 20_000
	s := newDisk(t, budget, clk)
	ctx := context.Background()
	rng := rand.New(rand.NewSource(1))
	for i := 0; i < 200; i++ {
		body := strings.Repeat("a", rng.Intn(3000)+1)
		if err := s.Set(ctx, fmt.Sprintf("k%d", i), sample(body), time.Hour); err != nil {
			t.Fatal(err)
		}
		if s.TotalBytes() > budget {
			t.Fatalf("budget exceeded at %d: %d", i, s.TotalBytes())
		}
	}
	if _, ok, _ := s.Get(ctx, "k199"); !ok {
		t.Fatal("newest entry must survive eviction")
	}
}

func TestDiskL2SweepKeepsFreshWrites(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	s := newDisk(t, 1<<20, clk)
	ctx := context.Background()
	_ = s.Set(ctx, "old", sample("o"), time.Second)
	clk.Add(time.Minute)
	_ = s.Set(ctx, "new", sample("n"), time.Hour)
	if n := s.Sweep(); n != 1 {
		t.Fatalf("sweep removed %d", n)
	}
	if _, ok, _ := s.Get(ctx, "new"); !ok {
		t.Fatal("fresh entry removed by sweep")
	}
}

func TestDiskL2Concurrent(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	s := newDisk(t, 30_000, clk)
	ctx := context.Background()
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				k := fmt.Sprintf("k%d", i%10)
				_ = s.Set(ctx, k, sample(strings.Repeat("z", 200)), time.Second)
				if r, ok, err := s.Get(ctx, k); ok && (err != nil || len(r.Body) != 200) {
					t.Errorf("corrupt read")
				}
				if i%17 == 0 {
					clk.Add(2 * time.Second)
					s.Sweep()
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestDiskL2ReindexOnOpen(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1_700_000_000, 0)}
	dir := filepath.Join(t.TempDir(), "l2")
	s, _ := NewDiskL2Store(dir, DiskL2Options{MaxDiskBytes: 1 << 20, SweepInterval: -1, Now: clk.Now})
	_ = s.Set(context.Background(), "persist", sample("p"), time.Hour)
	_ = s.Close()
	s2, err := NewDiskL2Store(dir, DiskL2Options{MaxDiskBytes: 1 << 20, SweepInterval: -1, Now: clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if s2.TotalBytes() == 0 {
		t.Fatal("existing entries must be indexed")
	}
	if _, ok, _ := s2.Get(context.Background(), "persist"); !ok {
		t.Fatal("persisted entry must hit")
	}
}
