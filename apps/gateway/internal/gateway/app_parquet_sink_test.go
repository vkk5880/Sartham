package gateway

import (
	"bufio"
	"context"
	"crypto/hmac"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/telemetry"
)

// analyticsStandIn is a test-local analytics server. It verifies the S3 HMAC in constant time.
type analyticsStandIn struct {
	srv     *httptest.Server
	secret  string
	mu      sync.Mutex
	events  []map[string]any
	badAuth atomic.Int64
}

func newAnalyticsStandIn(t *testing.T, secret string) *analyticsStandIn {
	t.Helper()
	s := &analyticsStandIn{secret: secret}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got, err := hex.DecodeString(r.Header.Get("X-Gateway-HMAC"))
		want, _ := hex.DecodeString(telemetry.SignIngest(s.secret, r.Method, r.URL.Path, body))
		if err != nil || r.URL.Path != "/internal/telemetry/ingest" || !hmac.Equal(got, want) {
			s.badAuth.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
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

func (s *analyticsStandIn) got() []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]map[string]any(nil), s.events...)
}

func envWith(extra map[string]string) config.Getenv {
	return func(k string) string {
		if v, ok := extra[k]; ok {
			return v
		}
		return testEnv(k)
	}
}

func TestAppParquetSinkAbsentWithoutEnv(t *testing.T) {
	f := newFixture(t, false)
	if f.app.ParquetSink() != nil {
		t.Fatal("no ANALYTICS_INTERNAL_URL must mean no sink")
	}
	for _, bad := range []string{"::bad", "ftp://x", "http://u:p@127.0.0.1:4010"} {
		f2 := newFixture(t, false, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": bad})))
		if f2.app.ParquetSink() != nil {
			t.Fatalf("invalid URL %q must mean no sink", bad)
		}
	}
	if rec := get(f.app.BuildPublicHandler(), "/setup", nil); rec.Code != 200 {
		t.Fatalf("requests are served without a sink: %d", rec.Code)
	}
}

func TestAppParquetSinkEmitsHitMissAndLiveSlotAfterShutdown(t *testing.T) {
	si := newAnalyticsStandIn(t, "gateway-secret-0123456789")
	f := newFixture(t, true, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": si.srv.URL + "/"})))
	if f.app.ParquetSink() == nil {
		t.Fatal("sink expected")
	}
	if err := (appReloader{f.app}).Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	h := f.app.BuildPublicHandler()
	get(h, "/?token=abc123&page=2", map[string]string{"Cookie": "sid=cookie-secret-value", "Authorization": "Bearer auth-secret-value"})
	get(h, "/", nil)
	get(h, "/", nil)
	if rec := get(h, "/api/live-slots?keys=posts:views:1", nil); rec.Code != 200 {
		t.Fatalf("live slots: %d", rec.Code)
	}
	if err := f.app.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if si.badAuth.Load() != 0 {
		t.Fatal("stand-in rejected the signature")
	}
	byStatus := map[string]map[string]any{}
	for _, e := range si.got() {
		byStatus[e["cache_status"].(string)] = e
	}
	miss, hit, live, byp := byStatus["MISS"], byStatus["L1_HIT"], byStatus["LIVESLOT_EDGE"], byStatus["BYPASS"]
	if miss == nil || hit == nil || live == nil || byp == nil {
		t.Fatalf("expected MISS, L1_HIT, LIVESLOT_EDGE and BYPASS events, got %v", si.got())
	}
	if miss["layer"] != "NEXT_SSR_POOL" || hit["layer"] != "L1_CACHE" || live["layer"] != "LIVESLOT_EDGE" {
		t.Fatalf("layers: %v %v %v", miss["layer"], hit["layer"], live["layer"])
	}
	if byp["route"] != "/?token=[REDACTED]&page=2" || byp["layer"] != "NEXT_SSR_POOL" {
		t.Fatalf("bypass: %v", byp)
	}
	if hit["route"] != "/" || miss["worker_port"].(float64) != 0 || miss["status"].(float64) != 200 {
		t.Fatalf("hit/miss shape: %v %v", hit, miss)
	}
	if live["route"] != "/api/live-slots?keys=posts:views:1" || live["cms_mode"] != "visual" {
		t.Fatalf("live: %v", live)
	}
	raw, _ := json.Marshal(si.got())
	for _, secret := range []string{"cookie-secret-value", "auth-secret-value", "abc123"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("secret %q leaked into telemetry", secret)
		}
	}
	if f.app.ParquetSink().SentCount() != int64(len(si.got())) {
		t.Fatalf("sent=%d", f.app.ParquetSink().SentCount())
	}
}

func TestAppParquetSinkBypassIsRecorded(t *testing.T) {
	si := newAnalyticsStandIn(t, "gateway-secret-0123456789")
	f := newFixture(t, true, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": si.srv.URL})))
	_ = (appReloader{f.app}).Reload(context.Background())
	get(f.app.BuildPublicHandler(), "/", map[string]string{"Cookie": userCookie(t, "1", "sess-1")})
	_ = f.app.Shutdown(context.Background())
	ev := si.got()
	if len(ev) != 1 || ev[0]["cache_status"] != "BYPASS" || ev[0]["layer"] != "NEXT_SSR_POOL" {
		t.Fatalf("events: %v", ev)
	}
}

func TestAppParquetSinkFallsBackToInternalSecret(t *testing.T) {
	si := newAnalyticsStandIn(t, testInternalSecret)
	data := t.TempDir()
	cfg := testConfig(t, []*upstream{newUpstream(t)}, data)
	cfg.GatewayHMACSecret = ""
	app, err := NewApp(cfg, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": si.srv.URL})))
	if err != nil {
		t.Fatal(err)
	}
	app.pool.ProbeOnce(context.Background())
	get(app.BuildPublicHandler(), "/setup", nil)
	_ = app.Shutdown(context.Background())
	if len(si.got()) != 1 || si.badAuth.Load() != 0 {
		t.Fatalf("events=%v badAuth=%d", si.got(), si.badAuth.Load())
	}
}

func TestAppParquetSinkAnalyticsDownStillServes(t *testing.T) {
	dead := httptest.NewServer(http.NotFoundHandler())
	url := dead.URL
	dead.Close()
	f := newFixture(t, true, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": url})))
	_ = (appReloader{f.app}).Reload(context.Background())
	h := f.app.BuildPublicHandler()
	if a, b := get(h, "/", nil), get(h, "/", nil); a.Code != 200 || b.Code != 200 || b.Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("requests must be served: %d %d", a.Code, b.Code)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := f.app.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown must not fail when analytics is down: %v", err)
	}
	if f.app.ParquetSink().DroppedCount() == 0 {
		t.Fatal("failed batch must be counted as dropped")
	}
}

func TestAppParquetSinkWithOptionOverridesEnv(t *testing.T) {
	si := newAnalyticsStandIn(t, "gateway-secret-0123456789")
	explicit := telemetry.NewParquetSink(telemetry.ParquetSinkConfig{URL: si.srv.URL, Secret: "gateway-secret-0123456789"})
	f := newFixture(t, false, WithParquetSink(explicit))
	if f.app.ParquetSink() != explicit {
		t.Fatal("WithParquetSink must install the sink")
	}
	get(f.app.BuildPublicHandler(), "/setup", nil)
	_ = f.app.Shutdown(context.Background())
	if len(si.got()) != 1 {
		t.Fatalf("events: %v", si.got())
	}
	none := newFixture(t, false, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": si.srv.URL})), WithParquetSink(nil))
	if none.app.ParquetSink() != nil {
		t.Fatal("WithParquetSink(nil) disables the sink")
	}
}

// flushHijackRecorder is a ResponseWriter that supports Flusher and Hijacker.
type flushHijackRecorder struct {
	*httptest.ResponseRecorder
	hijacked bool
}

func (f *flushHijackRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	f.hijacked = true
	c1, c2 := net.Pipe()
	_ = c2.Close()
	return c1, bufio.NewReadWriter(bufio.NewReader(c1), bufio.NewWriter(c1)), nil
}

func TestAppParquetSinkWriterPreservesFlushAndHijack(t *testing.T) {
	rec := &flushHijackRecorder{ResponseRecorder: httptest.NewRecorder()}
	tw := &telemetryWriter{ResponseWriter: rec, start: time.Now(), status: 200}
	tw.Flush()
	if !rec.Flushed {
		t.Fatal("Flush must reach the original writer")
	}
	conn, _, err := tw.Hijack()
	if err != nil || !rec.hijacked {
		t.Fatalf("Hijack must reach the original writer: %v", err)
	}
	_ = conn.Close()
	plain := &telemetryWriter{ResponseWriter: struct{ http.ResponseWriter }{httptest.NewRecorder()}, start: time.Now()}
	if _, _, err := plain.Hijack(); err == nil {
		t.Fatal("Hijack must fail when the original writer cannot hijack")
	}
	plain.Flush() // must not panic
}

func TestAppParquetSinkWriterRecordsStatusWithoutBuffering(t *testing.T) {
	rec := httptest.NewRecorder()
	tw := &telemetryWriter{ResponseWriter: rec, start: time.Now(), status: 200}
	tw.Header().Set("X-Gateway-Cache", "hit")
	tw.WriteHeader(http.StatusNoContent)
	tw.WriteHeader(http.StatusTeapot)
	if tw.status != http.StatusNoContent || tw.cache != "hit" || rec.Code != http.StatusNoContent {
		t.Fatalf("status=%d cache=%q recorder=%d", tw.status, tw.cache, rec.Code)
	}
	tw2 := &telemetryWriter{ResponseWriter: httptest.NewRecorder(), start: time.Now(), status: 200}
	tw2.WriteHeader(http.StatusEarlyHints)
	if tw2.wrote {
		t.Fatal("1xx informational responses are not the final status")
	}
	_, _ = tw2.Write([]byte("body"))
	if tw2.status != 200 || !tw2.wrote {
		t.Fatalf("implicit 200 expected: %d", tw2.status)
	}
}

func TestAppParquetSinkEdgeCacheStatus(t *testing.T) {
	cases := []struct {
		path, label string
		status      int
		want        string
		ok          bool
	}{
		{"/api/live-slots", "", 200, "LIVESLOT_EDGE", true},
		{"/x", "hit", 200, "L1_HIT", true},
		{"/x", "stale", 200, "SWR_HIT", true},
		{"/x", "miss", 200, "MISS", true},
		{"/x", "bypass", 200, "BYPASS", true},
		{"/x", "", 503, "MISS", true},
		{"/_themes/a.css", "", 200, "", false},
		{"/_themes/a.css", "", 500, "", false},
		{"/x", "", 404, "", false},
	}
	for _, c := range cases {
		got, ok := edgeCacheStatus(c.path, c.label, c.status)
		if got != c.want || ok != c.ok {
			t.Errorf("edgeCacheStatus(%q,%q,%d)=%q,%v want %q,%v", c.path, c.label, c.status, got, ok, c.want, c.ok)
		}
	}
}
