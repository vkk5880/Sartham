package telemetry

import (
	"context"
	"crypto/hmac"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const sinkTestSecret = "fake-sink-secret-for-tests"

// standIn is a test-local analytics server that verifies the S3 HMAC in constant time.
type standIn struct {
	srv     *httptest.Server
	mu      sync.Mutex
	events  []map[string]any
	badAuth atomic.Int64
	posts   atomic.Int64
	status  atomic.Int64
}

func newStandIn(t *testing.T) *standIn {
	t.Helper()
	s := &standIn{}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.posts.Add(1)
		got, err := hex.DecodeString(r.Header.Get(IngestHMACHeader))
		want, _ := hex.DecodeString(SignIngest(sinkTestSecret, r.Method, r.URL.Path, body))
		if r.Method != http.MethodPost || r.URL.Path != IngestPath || err != nil || !hmac.Equal(got, want) {
			s.badAuth.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if st := int(s.status.Load()); st != 0 {
			w.WriteHeader(st)
			return
		}
		var env struct {
			Events []map[string]any `json:"events"`
		}
		if json.Unmarshal(body, &env) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		s.events = append(s.events, env.Events...)
		s.mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func (s *standIn) got() []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]map[string]any(nil), s.events...)
}

func goodEvent(route string) EdgeTelemetryEvent {
	return EdgeTelemetryEvent{Timestamp: time.Date(2026, 1, 2, 3, 4, 5, 678e6, time.UTC), Route: route, TTFBMs: 1.5, Status: 200, CacheStatus: "MISS"}
}

func TestParquetSinkBatchedPostIsSignedAndScrubbed(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL + "/", Secret: sinkTestSecret, FlushInterval: time.Hour})
	n := 3
	l1 := goodEvent("/blog?token=secret123&page=2#frag")
	l1.CacheStatus = "L1_HIT"
	l2 := goodEvent("/jobs")
	l2.CacheStatus, l2.Layer, l2.CollectionSlug, l2.LiveSlotCount = "L2_HIT", "L2_CACHE", "jobs", &n
	l3 := goodEvent("/a?API_KEY=x&q=1")
	l3.WorkerPort, l3.IsRSC = 3010, true
	for _, e := range []EdgeTelemetryEvent{l1, l2, l3} {
		if !sink.Emit(e) {
			t.Fatalf("Emit rejected %+v", e)
		}
	}
	if err := sink.FlushAndClose(context.Background()); err != nil {
		t.Fatal(err)
	}
	if si.badAuth.Load() != 0 {
		t.Fatal("signature rejected by the stand-in")
	}
	if si.posts.Load() != 1 {
		t.Fatalf("one batched POST expected, got %d", si.posts.Load())
	}
	ev := si.got()
	if len(ev) != 3 || sink.SentCount() != 3 || sink.DroppedCount() != 0 {
		t.Fatalf("events=%d sent=%d dropped=%d", len(ev), sink.SentCount(), sink.DroppedCount())
	}
	if ev[0]["route"] != "/blog?token=[REDACTED]&page=2" || ev[0]["layer"] != "L1_CACHE" || ev[0]["schema_version"].(float64) != 2 {
		t.Fatalf("L1: %v", ev[0])
	}
	if ev[0]["timestamp"] != "2026-01-02T03:04:05.678Z" {
		t.Fatalf("timestamp: %v", ev[0]["timestamp"])
	}
	if ev[1]["collection_slug"] != "jobs" || ev[1]["layer"] != "L2_CACHE" || ev[1]["live_slot_count"].(float64) != 3 {
		t.Fatalf("L2: %v", ev[1])
	}
	if ev[2]["worker_port"].(float64) != 3010 || ev[2]["layer"] != "NEXT_SSR_POOL" || ev[2]["route"] != "/a?API_KEY=[REDACTED]&q=1" || ev[2]["is_rsc"] != true {
		t.Fatalf("L3: %v", ev[2])
	}
	for _, k := range []string{"cookie", "authorization", "client_ip", "ip"} {
		if _, ok := ev[0][k]; ok {
			t.Fatalf("forbidden key %q present", k)
		}
	}
}

func TestParquetSinkBatchSizeTriggersFlush(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: sinkTestSecret, BatchSize: 2, FlushInterval: time.Hour})
	for i := 0; i < 4; i++ {
		sink.Emit(goodEvent("/p"))
	}
	deadline := time.After(5 * time.Second)
	for si.posts.Load() < 2 {
		select {
		case <-deadline:
			t.Fatalf("expected 2 batches before close, got %d", si.posts.Load())
		case <-time.After(5 * time.Millisecond):
		}
	}
	_ = sink.FlushAndClose(context.Background())
	if len(si.got()) != 4 {
		t.Fatalf("got %d events", len(si.got()))
	}
}

func TestParquetSinkInvalidEventsAreDropped(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: sinkTestSecret, FlushInterval: time.Hour})
	bad := []EdgeTelemetryEvent{
		goodEvent("no-slash"), goodEvent("/a/../b"), goodEvent("//x"), goodEvent("/a%zz"), goodEvent("/a\x00"), goodEvent("/\xff"),
		goodEvent("/a\\b"), goodEvent(""),
	}
	e := goodEvent("/x")
	e.Status = 99
	bad = append(bad, e)
	e = goodEvent("/x")
	e.Timestamp = time.Time{}
	bad = append(bad, e)
	e = goodEvent("/x")
	e.Layer = "NOPE"
	bad = append(bad, e)
	for i, b := range bad {
		if sink.Emit(b) {
			t.Fatalf("event %d should be rejected: %+v", i, b)
		}
	}
	if sink.DroppedCount() != int64(len(bad)) {
		t.Fatalf("dropped=%d want %d", sink.DroppedCount(), len(bad))
	}
	_ = sink.FlushAndClose(context.Background())
	if si.posts.Load() != 0 {
		t.Fatal("nothing should be posted")
	}
}

func TestParquetSinkScrubRoute(t *testing.T) {
	cases := map[string]string{
		"/blog?token=secret123&page=2": "/blog?token=[REDACTED]&page=2",
		"/a?API_KEY=x&q=1":             "/a?API_KEY=[REDACTED]&q=1",
		"/a?%74oken=x":                 "/a?%74oken=[REDACTED]",
		"/a#frag":                      "/a",
		"/a?":                          "/a",
		"/a?token":                     "/a?token=[REDACTED]",
		"/a?code=1&code=2&k=v":         "/a?code=[REDACTED]&code=[REDACTED]&k=v",
		"/a?Authorization=Bearer&x":    "/a?Authorization=[REDACTED]&x",
		"/a?q=1#x?token=y":             "/a?q=1",
		"/a?cookie=a&session=b&jwt=c&secret=d&password=e&key=f&access_token=g": "/a?cookie=[REDACTED]&session=[REDACTED]&jwt=[REDACTED]&secret=[REDACTED]&password=[REDACTED]&key=[REDACTED]&access_token=[REDACTED]",
		"/a?keys=1":                     "/a?keys=1",
		"/%2e%2e/x":                     "",
		"/a/%2F":                        "",
		"/a%":                           "",
		"/a?q\x01":                      "",
		"/" + strings.Repeat("a", 2048): "",
	}
	for in, want := range cases {
		if got := ScrubRoute(in); got != want {
			t.Errorf("ScrubRoute(%q)=%q want %q", in, got, want)
		}
	}
}

func TestParquetSinkInferLayer(t *testing.T) {
	want := map[string]string{"HIT": "L1_CACHE", "L1_HIT": "L1_CACHE", "SWR_HIT": "L1_CACHE", "L2_HIT": "L2_CACHE", "LIVESLOT_EDGE": "LIVESLOT_EDGE",
		"LIVE_SLOT_HYDRATED": "LIVESLOT_EDGE", "MISS": "NEXT_SSR_POOL", "BYPASS": "NEXT_SSR_POOL", "hit": "NEXT_SSR_POOL", "X": "NEXT_SSR_POOL"}
	for in, w := range want {
		if got := InferLayer(in); got != w {
			t.Errorf("InferLayer(%q)=%q want %q", in, got, w)
		}
	}
}

func TestParquetSinkHungTargetFullChannelNeverBlocksEmit(t *testing.T) {
	release := make(chan struct{})
	hung := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer hung.Close()
	defer close(release)

	before := runtime.NumGoroutine()
	sink := NewParquetSink(ParquetSinkConfig{URL: hung.URL, Secret: sinkTestSecret, BufferSize: 4, BatchSize: 1, FlushInterval: time.Hour, PostTimeout: time.Minute})
	result := make(chan bool, 1)
	go func() {
		ok := true
		for i := 0; i < 200; i++ {
			ok = sink.Emit(goodEvent("/p")) && ok
		}
		result <- ok
	}()
	select {
	case ok := <-result:
		if ok {
			t.Fatal("some Emit calls must return false on a full channel")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Emit blocked")
	}
	if sink.DroppedCount() == 0 {
		t.Fatal("DroppedCount must be > 0")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := sink.FlushAndClose(ctx); err == nil {
		t.Fatal("FlushAndClose should report the expired context")
	}
	if sink.Emit(goodEvent("/p")) {
		t.Fatal("Emit after close must be false")
	}
	deadline := time.Now().Add(5 * time.Second)
	for runtime.NumGoroutine() > before+2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > before+2 {
		t.Fatalf("goroutines did not return: before=%d now=%d", before, n)
	}
}

func TestParquetSinkEmitAfterCloseAndIdempotentClose(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: sinkTestSecret, FlushInterval: time.Hour})
	if !sink.Emit(goodEvent("/p")) {
		t.Fatal("Emit")
	}
	if err := sink.FlushAndClose(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := sink.FlushAndClose(context.Background()); err != nil {
		t.Fatal(err)
	}
	if sink.Emit(goodEvent("/p")) {
		t.Fatal("Emit after close must be false")
	}
	if len(si.got()) != 1 {
		t.Fatalf("buffered event must be flushed on close, got %d", len(si.got()))
	}
}

func TestParquetSinkPeriodicFlush(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: sinkTestSecret, FlushInterval: 10 * time.Millisecond})
	defer func() { _ = sink.FlushAndClose(context.Background()) }()
	sink.Emit(goodEvent("/p"))
	deadline := time.After(5 * time.Second)
	for len(si.got()) == 0 {
		select {
		case <-deadline:
			t.Fatal("periodic flush did not happen")
		case <-time.After(5 * time.Millisecond):
		}
	}
}

func TestParquetSinkDisabledNeverErrors(t *testing.T) {
	cases := map[string]ParquetSinkConfig{
		"empty url":    {URL: "", Secret: sinkTestSecret},
		"bad url":      {URL: "://nope", Secret: sinkTestSecret},
		"ftp":          {URL: "ftp://x:21", Secret: sinkTestSecret},
		"userinfo":     {URL: "http://u:p@127.0.0.1:1", Secret: sinkTestSecret},
		"no host":      {URL: "http://", Secret: sinkTestSecret},
		"empty secret": {URL: "http://127.0.0.1:1", Secret: ""},
	}
	for name, cfg := range cases {
		sink := NewParquetSink(cfg)
		if sink.Enabled() || sink.Emit(goodEvent("/p")) {
			t.Errorf("%s: sink must be disabled", name)
		}
		if err := sink.FlushAndClose(context.Background()); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	var nilSink *ParquetSink
	if nilSink.Emit(goodEvent("/p")) || nilSink.FlushAndClose(context.Background()) != nil || nilSink.DroppedCount() != 0 || nilSink.SentCount() != 0 {
		t.Fatal("nil sink must be inert")
	}
}

func TestParquetSinkFailedPostIsCountedAndRetriedOnce(t *testing.T) {
	si := newStandIn(t)
	si.status.Store(http.StatusInternalServerError)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: sinkTestSecret, FlushInterval: time.Hour})
	sink.Emit(goodEvent("/a"))
	sink.Emit(goodEvent("/b"))
	if err := sink.FlushAndClose(context.Background()); err != nil {
		t.Fatal(err)
	}
	if si.posts.Load() != 2 {
		t.Fatalf("one POST plus one retry expected, got %d", si.posts.Load())
	}
	if sink.DroppedCount() != 2 || sink.SentCount() != 0 {
		t.Fatalf("dropped=%d sent=%d", sink.DroppedCount(), sink.SentCount())
	}
}

func TestParquetSinkWrongSecretIsRejectedAndCounted(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: "another-fake-secret", FlushInterval: time.Hour})
	sink.Emit(goodEvent("/a"))
	_ = sink.FlushAndClose(context.Background())
	if si.badAuth.Load() == 0 || sink.DroppedCount() != 1 {
		t.Fatalf("badAuth=%d dropped=%d", si.badAuth.Load(), sink.DroppedCount())
	}
}

func TestParquetSinkUnreachableTargetDoesNotHang(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	sink := NewParquetSink(ParquetSinkConfig{URL: url, Secret: sinkTestSecret, FlushInterval: time.Hour, PostTimeout: time.Second})
	sink.Emit(goodEvent("/a"))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := sink.FlushAndClose(ctx); err != nil {
		t.Fatal(err)
	}
	if sink.DroppedCount() != 1 {
		t.Fatalf("dropped=%d", sink.DroppedCount())
	}
}

func TestParquetSinkConcurrentEmitAndCloseIsRaceFree(t *testing.T) {
	si := newStandIn(t)
	sink := NewParquetSink(ParquetSinkConfig{URL: si.srv.URL, Secret: sinkTestSecret, BufferSize: 64, BatchSize: 8, FlushInterval: 5 * time.Millisecond})
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				sink.Emit(goodEvent("/p"))
			}
		}()
	}
	time.Sleep(10 * time.Millisecond)
	_ = sink.FlushAndClose(context.Background())
	wg.Wait()
	if sink.SentCount()+sink.DroppedCount() < 1 {
		t.Fatal("expected accounting")
	}
}

func TestParquetSinkScrubRouteRejectsInvalidUTF8Escapes(t *testing.T) {
	for _, in := range []string{"/a%ffb", "/%C0%AF", "/%e2%82"} {
		if got := ScrubRoute(in); got != "" {
			t.Fatalf("ScrubRoute(%q) = %q, want rejection", in, got)
		}
	}
	if got := ScrubRoute("/caf%C3%A9"); got != "/caf%C3%A9" {
		t.Fatalf("valid escape changed: %q", got)
	}
	if got := ScrubRoute("/p?%ff=1"); got != "/p?%ff=1" {
		t.Fatalf("invalid UTF-8 key must stay untouched, got %q", got)
	}
}

func TestParquetSinkNormalizeRejectsEpochZero(t *testing.T) {
	e := EdgeTelemetryEvent{Timestamp: time.Unix(0, 0).UTC(), Route: "/", Status: 200, CacheStatus: "HIT"}
	if _, ok := normalize(e); ok {
		t.Fatal("epoch zero timestamp must be rejected")
	}
	e.Timestamp = time.Unix(-5, 0).UTC()
	if _, ok := normalize(e); ok {
		t.Fatal("negative timestamp must be rejected")
	}
}
