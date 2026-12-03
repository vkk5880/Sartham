package telemetry

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/cache"
)

const goodTP = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"

func runMiddleware(hdr map[string][]string) (http.Header, TraceContext) {
	var got http.Header
	var tc TraceContext
	h := TraceparentMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		tc, _ = TraceFromContext(r.Context())
	}))
	r := httptest.NewRequest("GET", "/", nil)
	for k, vs := range hdr {
		for _, v := range vs {
			r.Header.Add(k, v)
		}
	}
	h.ServeHTTP(httptest.NewRecorder(), r)
	return got, tc
}

func TestTraceparentPassesValidThrough(t *testing.T) {
	h, tc := runMiddleware(map[string][]string{"Traceparent": {goodTP}, "Tracestate": {"congo=t61rcWkgMzE"}})
	if h.Get("Traceparent") != goodTP || h.Get("Tracestate") != "congo=t61rcWkgMzE" {
		t.Fatalf("valid headers must pass: %v", h)
	}
	if tc.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || tc.SpanID != "00f067aa0ba902b7" || tc.TraceFlags != "01" {
		t.Fatalf("context: %+v", tc)
	}
}

func TestTraceparentReplacesMissingOrMalformed(t *testing.T) {
	re := regexp.MustCompile(`^00-[0-9a-f]{32}-[0-9a-f]{16}-01$`)
	bad := []string{"", "garbage", strings.ToUpper(goodTP), "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01", "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
		goodTP + "-extra", goodTP[:54], "00-4bf92f3577b34da6a3ce929d0e0e473g-00f067aa0ba902b7-01", "00_4bf92f3577b34da6a3ce929d0e0e4736_00f067aa0ba902b7_01"}
	seen := map[string]bool{}
	for _, b := range bad {
		hdr := map[string][]string{"Tracestate": {"a=b"}}
		if b != "" {
			hdr["Traceparent"] = []string{b}
		}
		h, tc := runMiddleware(hdr)
		if !re.MatchString(h.Get("Traceparent")) || tc.Traceparent != h.Get("Traceparent") {
			t.Errorf("%q: not replaced with a valid value: %q", b, h.Get("Traceparent"))
		}
		if h.Get("Tracestate") != "" {
			t.Errorf("%q: a tracestate must not survive a replaced traceparent", b)
		}
		seen[h.Get("Traceparent")] = true
	}
	if len(seen) < len(bad) {
		t.Fatal("generated trace ids must be unique")
	}
}

func TestTracestateValidation(t *testing.T) {
	members := make([]string, 33)
	for i := range members {
		members[i] = "k" + string(rune('a'+i%26)) + string(rune('a'+i/26)) + "=v"
	}
	cases := map[string]string{
		"too long":    "a=" + strings.Repeat("x", 600),
		"too many":    strings.Join(members, ","),
		"CR":          "a=b\rc",
		"LF":          "a=b\nc",
		"control":     "a=b\x01c",
		"DEL":         "a=b\x7fc",
		"only commas": " , ,",
	}
	for name, ts := range cases {
		hdr := map[string][]string{"Traceparent": {goodTP}}
		if !strings.ContainsAny(ts, "\r\n") {
			hdr["Tracestate"] = []string{ts}
		}
		if ValidTracestate(ts) {
			t.Errorf("%s must be invalid", name)
		}
		h, tc := runMiddleware(hdr)
		if h.Get("Tracestate") != "" || tc.Tracestate != "" {
			t.Errorf("%s: invalid tracestate must be dropped", name)
		}
	}
	exactly32 := strings.Join(members[:32], ",")
	if !ValidTracestate(exactly32) {
		t.Fatal("32 members are allowed")
	}
	h, _ := runMiddleware(map[string][]string{"Traceparent": {goodTP}, "Tracestate": {"a=1", "b=2"}})
	if h.Get("Tracestate") != "" {
		t.Fatal("duplicate tracestate headers must be dropped")
	}
}

func TestTraceIDFromContext(t *testing.T) {
	var id string
	h := TraceparentMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { id = TraceIDFromContext(r.Context()) }))
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Traceparent", goodTP)
	h.ServeHTTP(httptest.NewRecorder(), r)
	if id != "4bf92f3577b34da6a3ce929d0e0e4736" || TraceIDFromContext(httptest.NewRequest("GET", "/", nil).Context()) != "" {
		t.Fatalf("trace id: %q", id)
	}
}

func scrape(t *testing.T, m *GatewayMetrics, method string) (int, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	m.Handler().ServeHTTP(rec, httptest.NewRequest(method, "/internal/metrics", nil))
	return rec.Code, rec.Body.String()
}

func TestMetricsExactValues(t *testing.T) {
	dir := t.TempDir()
	wal := filepath.Join(dir, "cms.db-wal")
	if err := os.WriteFile(wal, make([]byte, 4096), 0o600); err != nil {
		t.Fatal(err)
	}
	stats := cache.CacheStats{Hits: 12, Misses: 3, Evictions: 2, SWRHits: 5, RAMBytes: 123456}
	m := NewGatewayMetrics(func() cache.CacheStats { return stats }, wal)
	m.ObserveDuration("html", 2*time.Millisecond)
	m.ObserveDuration("api", 10*time.Millisecond)
	m.ObserveDuration("surprise", time.Millisecond)
	code, body := scrape(t, m, "GET")
	if code != 200 {
		t.Fatalf("status %d", code)
	}
	for _, want := range []string{
		"gateway_cache_hits_total 12", "gateway_cache_misses_total 3", "gateway_otter_evictions_total 2", "gateway_cache_swr_hits_total 5",
		"gateway_cache_ram_bytes 123456", "gateway_sqlite_wal_bytes 4096",
		`gateway_liveslot_hydration_duration_seconds_count{mode="html"} 1`, `gateway_liveslot_hydration_duration_seconds_count{mode="api"} 1`,
		`gateway_liveslot_hydration_duration_seconds_count{mode="other"} 1`,
	} {
		if !strings.Contains(body, want+"\n") && !strings.Contains(body, want) {
			t.Errorf("missing %q in:\n%s", want, body)
		}
	}
	// Repeated syncs never double count.
	scrape(t, m, "GET")
	_, body = scrape(t, m, "GET")
	if !strings.Contains(body, "gateway_cache_hits_total 12\n") {
		t.Fatalf("counters double counted:\n%s", body)
	}
	// Monotonic growth and a stats reset never decrements.
	stats = cache.CacheStats{Hits: 20, Misses: 3, Evictions: 2, SWRHits: 5, RAMBytes: 10}
	_, body = scrape(t, m, "GET")
	if !strings.Contains(body, "gateway_cache_hits_total 20\n") || !strings.Contains(body, "gateway_cache_ram_bytes 10\n") {
		t.Fatalf("growth:\n%s", body)
	}
	stats = cache.CacheStats{Hits: 1}
	_, body = scrape(t, m, "GET")
	if !strings.Contains(body, "gateway_cache_hits_total 20\n") {
		t.Fatalf("a counter must never decrement:\n%s", body)
	}
}

func TestMetricsMissingWALAndMethods(t *testing.T) {
	m := NewGatewayMetrics(func() cache.CacheStats { return cache.CacheStats{} }, filepath.Join(t.TempDir(), "cms.db-wal"))
	_, body := scrape(t, m, "GET")
	if !strings.Contains(body, "gateway_sqlite_wal_bytes 0\n") {
		t.Fatalf("a missing WAL must report 0:\n%s", body)
	}
	if code, _ := scrape(t, m, "HEAD"); code != 200 {
		t.Fatalf("HEAD: %d", code)
	}
	for _, method := range []string{"POST", "PUT", "DELETE", "PATCH"} {
		if code, _ := scrape(t, m, method); code != 405 {
			t.Errorf("%s: %d", method, code)
		}
	}
}

func TestMetricsNoUnboundedLabels(t *testing.T) {
	m := NewGatewayMetrics(func() cache.CacheStats { return cache.CacheStats{} }, "")
	m.ObserveDuration("html", time.Millisecond)
	_, body := scrape(t, m, "GET")
	for _, banned := range []string{"path=", "url=", "user=", "trace_id="} {
		if strings.Contains(body, banned) {
			t.Errorf("label %s must never appear", banned)
		}
	}
	if !strings.Contains(body, `mode="html"`) {
		t.Fatal("mode label expected")
	}
}

func TestTracestateRequiresKeyValueMembers(t *testing.T) {
	for _, v := range []string{"novalue", "a=", "=b", "a=1,junk", "a b=1"} {
		if ValidTracestate(v) {
			t.Errorf("%q must be invalid", v)
		}
	}
	if !ValidTracestate("vendor=1, other=2") {
		t.Fatal("key=value list must be valid")
	}
}

func TestObserveDurationKeepsAuthAndCustomLabels(t *testing.T) {
	m := NewGatewayMetrics(nil, "")
	m.ObserveDuration("auth", time.Millisecond)
	m.ObserveDuration("custom", time.Millisecond)
	_, body := scrape(t, m, "GET")
	for _, w := range []string{`{mode="auth"}`, `{mode="custom"}`} {
		if !strings.Contains(body, "gateway_liveslot_hydration_duration_seconds_count"+w+" 1") {
			t.Errorf("missing %s", w)
		}
	}
}
