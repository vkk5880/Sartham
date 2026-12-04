package api

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sartham/analytics/internal/duckdb"
)

const (
	testSecret  = "test-gateway-secret-not-real-0123456789"
	testSecret2 = "test-internal-secret-not-real-9876543210"
)

func sign(secret, method, target string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(method + "\n" + target + "\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

type fixture struct {
	srv    *Server
	writer *duckdb.ParquetWriter
	h      http.Handler
}

func newFixture(t *testing.T, seed bool) *fixture {
	t.Helper()
	dir := t.TempDir()
	w, err := duckdb.NewParquetWriter(duckdb.WriterConfig{TelemetryRoot: dir, NodeID: "test", FlushInterval: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close(context.Background()) })
	if seed {
		base := time.Now().UTC().Add(-time.Minute)
		for i := 0; i < 10; i++ {
			status := 200
			if i%5 == 0 {
				status = 503
			}
			ok := w.Enqueue(duckdb.TelemetryEvent{
				Timestamp: base.Add(time.Duration(i) * time.Second), Route: "/p/" + fmt.Sprint(i%2),
				TTFBMs: float64(10 + i), Status: status, WorkerPort: 3000, CacheStatus: duckdb.CacheStatusL1Hit,
			})
			if !ok {
				t.Fatal("seed enqueue failed")
			}
		}
		if err := w.Flush(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	r, err := duckdb.NewTelemetryReader(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	s, err := NewServer(ServerConfig{Reader: r, Writer: w, Secrets: []string{testSecret, testSecret2}, ListenAddr: "127.0.0.1:0", Logf: func(string, ...any) {}})
	if err != nil {
		t.Fatal(err)
	}
	return &fixture{srv: s, writer: w, h: s.Handler()}
}

func (f *fixture) do(method, target string, body []byte, header string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, bytes.NewReader(body))
	if header != "" {
		req.Header.Set(HMACHeader, header)
	}
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	return rec
}

func (f *fixture) signed(method, target string, body []byte) *httptest.ResponseRecorder {
	path := target
	if i := strings.IndexByte(target, '?'); i >= 0 {
		path = target[:i]
	}
	return f.do(method, target, body, sign(testSecret, method, path, body))
}

func errBody(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var m map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("not a JSON error: %q", rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("content type %q", ct)
	}
	return m["error"]
}

func TestServerHealthUnauthenticated(t *testing.T) {
	f := newFixture(t, false)
	rec := f.do("GET", "/health", nil, "")
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"status":"ok"}` {
		t.Fatalf("%d %q", rec.Code, rec.Body.String())
	}
}

func TestServerAuthOrderOfChecks(t *testing.T) {
	f := newFixture(t, false)
	// missing header: 401, also for a wrong-method-free known path and unknown path
	for _, tc := range []struct{ m, p string }{{"GET", "/internal/analytics/summary"}, {"POST", "/internal/telemetry/ingest"}, {"GET", "/internal/nope"}} {
		if rec := f.do(tc.m, tc.p, nil, ""); rec.Code != 401 || errBody(t, rec) != "unauthorized" {
			t.Fatalf("%s %s: %d", tc.m, tc.p, rec.Code)
		}
	}
	// wrong method before auth
	if rec := f.do("GET", "/internal/telemetry/ingest", nil, ""); rec.Code != 405 || errBody(t, rec) != "method not allowed" {
		t.Fatalf("405 expected, got %d", rec.Code)
	}
	if rec := f.do("POST", "/internal/analytics/summary", nil, "abc"); rec.Code != 405 {
		t.Fatalf("405 expected, got %d", rec.Code)
	}
	// bad signature
	if rec := f.do("GET", "/internal/analytics/summary", nil, strings.Repeat("0", 64)); rec.Code != 401 {
		t.Fatalf("401 expected, got %d", rec.Code)
	}
	if rec := f.do("GET", "/internal/analytics/summary", nil, "not-hex"); rec.Code != 401 {
		t.Fatalf("401 expected, got %d", rec.Code)
	}
	// unknown path after auth
	if rec := f.signed("GET", "/internal/nope", nil); rec.Code != 404 || errBody(t, rec) != "not found" {
		t.Fatalf("404 expected, got %d", rec.Code)
	}
}

func TestServerHMACVariants(t *testing.T) {
	f := newFixture(t, false)
	body := []byte(`{"events":[]}`)
	p := "/internal/telemetry/ingest"
	if rec := f.do("POST", p, body, sign(testSecret, "POST", p, body)); rec.Code != 202 {
		t.Fatalf("first secret: %d", rec.Code)
	}
	if rec := f.do("POST", p, body, sign(testSecret2, "POST", p, body)); rec.Code != 202 {
		t.Fatalf("second secret: %d", rec.Code)
	}
	if rec := f.do("POST", p, body, strings.ToUpper(sign(testSecret, "POST", p, body))); rec.Code != 202 {
		t.Fatalf("uppercase hex: %d", rec.Code)
	}
	if rec := f.do("POST", p, body, sign("some-other-secret", "POST", p, body)); rec.Code != 401 {
		t.Fatalf("wrong secret: %d", rec.Code)
	}
	// deploy HMAC signs the raw body only and must not authenticate
	mac := hmac.New(sha256.New, []byte(testSecret))
	mac.Write(body)
	if rec := f.do("POST", p, body, hex.EncodeToString(mac.Sum(nil))); rec.Code != 401 {
		t.Fatalf("deploy HMAC accepted: %d", rec.Code)
	}
	// signature over another path or method or body
	if rec := f.do("POST", p, body, sign(testSecret, "POST", "/internal/analytics/summary", body)); rec.Code != 401 {
		t.Fatalf("other path accepted: %d", rec.Code)
	}
	if rec := f.do("POST", p, body, sign(testSecret, "GET", p, body)); rec.Code != 401 {
		t.Fatalf("other method accepted: %d", rec.Code)
	}
	if rec := f.do("POST", p, []byte(`{"events":[ ]}`), sign(testSecret, "POST", p, body)); rec.Code != 401 {
		t.Fatalf("other body accepted: %d", rec.Code)
	}
	// query: pathname and request URI both accepted
	q := "/internal/analytics/summary?layer=L1_CACHE"
	if rec := f.do("GET", q, nil, sign(testSecret, "GET", "/internal/analytics/summary", nil)); rec.Code != 200 {
		t.Fatalf("pathname sig: %d", rec.Code)
	}
	if rec := f.do("GET", q, nil, sign(testSecret, "GET", q, nil)); rec.Code != 200 {
		t.Fatalf("request URI sig: %d", rec.Code)
	}
}

func TestServerBodyLimit(t *testing.T) {
	f := newFixture(t, false)
	p := "/internal/telemetry/ingest"
	big := bytes.Repeat([]byte("a"), MaxBodyBytes+1)
	// unsigned never reaches 413
	if rec := f.do("POST", p, big, ""); rec.Code != 401 {
		t.Fatalf("unsigned big: %d", rec.Code)
	}
	if rec := f.do("POST", p, big, sign(testSecret, "POST", p, big)); rec.Code != 413 || errBody(t, rec) != "payload too large" {
		t.Fatalf("signed big: %d", rec.Code)
	}
	// chunked-style body without a declared length is bounded as well
	req := httptest.NewRequest("POST", p, io.MultiReader(bytes.NewReader(big)))
	req.ContentLength = -1
	req.Header.Set(HMACHeader, sign(testSecret, "POST", p, big))
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	if rec.Code != 413 {
		t.Fatalf("unbounded body: %d", rec.Code)
	}
}

func TestServerIngest(t *testing.T) {
	f := newFixture(t, false)
	p := "/internal/telemetry/ingest"
	now := time.Now().UTC().Format(time.RFC3339Nano)
	body := []byte(`{"events":[` +
		`{"timestamp":"` + now + `","route":"/ok","ttfb_ms":5,"status":200,"worker_port":3000,"cache_status":"MISS","is_rsc":false},` +
		`{"timestamp":"` + now + `","route":"/bad","ttfb_ms":-1,"status":200,"worker_port":3000,"cache_status":"MISS"},` +
		`{"timestamp":"not-a-time","route":"/bad2"}` +
		`]}`)
	rec := f.signed("POST", p, body)
	if rec.Code != 202 || strings.TrimSpace(rec.Body.String()) != `{"accepted":1,"dropped":2}` {
		t.Fatalf("%d %q", rec.Code, rec.Body.String())
	}
	if err := f.writer.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.writer.WrittenTotal() != 1 {
		t.Fatalf("written %d", f.writer.WrittenTotal())
	}
	if rec := f.signed("POST", p, []byte(`{"events":[]}`)); rec.Code != 202 || strings.TrimSpace(rec.Body.String()) != `{"accepted":0,"dropped":0}` {
		t.Fatalf("empty: %d %q", rec.Code, rec.Body.String())
	}
	for _, bad := range []string{``, `{`, `[]`, `{"events":null}`, `{}`, `{"events":"x"}`} {
		if rec := f.signed("POST", p, []byte(bad)); rec.Code != 400 {
			t.Fatalf("body %q: %d", bad, rec.Code)
		}
	}
	many := `{"events":[` + strings.Repeat(`{},`, MaxIngestBatchEvents) + `{}]}`
	if rec := f.signed("POST", p, []byte(many)); rec.Code != 400 || errBody(t, rec) != "too many events" {
		t.Fatalf("too many: %d", rec.Code)
	}
	exact := `{"events":[` + strings.TrimSuffix(strings.Repeat(`{},`, MaxIngestBatchEvents), ",") + `]}`
	if rec := f.signed("POST", p, []byte(exact)); rec.Code != 202 || !strings.Contains(rec.Body.String(), `"dropped":10000`) {
		t.Fatalf("exact max: %d %q", rec.Code, rec.Body.String())
	}
}

func TestServerAnalyticsShapes(t *testing.T) {
	f := newFixture(t, true)
	rec := f.signed("GET", "/internal/analytics/summary", nil)
	var sum duckdb.SummaryMetrics
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &sum) != nil || sum.TotalRequests != 10 || sum.ErrorCount != 2 {
		t.Fatalf("summary %d %q", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `"summary"`) {
		t.Fatal("summary must be unwrapped")
	}
	for path, key := range map[string]string{
		"/internal/analytics/routes":  "routes",
		"/internal/analytics/workers": "workers",
		"/internal/analytics/layers":  "layers",
		"/internal/analytics/errors":  "errors",
	} {
		rec := f.signed("GET", path, nil)
		var m map[string]json.RawMessage
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &m) != nil || len(m) != 1 || len(m[key]) < 3 || m[key][0] != '[' {
			t.Fatalf("%s: %d %q", path, rec.Code, rec.Body.String())
		}
	}
	rec = f.signed("GET", "/internal/analytics/routes?limit=1", nil)
	var routes struct{ Routes []duckdb.RouteMetric }
	if json.Unmarshal(rec.Body.Bytes(), &routes) != nil || len(routes.Routes) != 1 {
		t.Fatalf("limit: %q", rec.Body.String())
	}
	rec = f.signed("GET", "/internal/analytics/layers", nil)
	if !strings.Contains(rec.Body.String(), `"layer":"L1_CACHE"`) || strings.Contains(rec.Body.String(), `"collections":null`) {
		t.Fatalf("layers: %q", rec.Body.String())
	}
	rec = f.signed("GET", "/internal/analytics/errors", nil)
	if !strings.Contains(rec.Body.String(), `"status":503`) || !strings.Contains(rec.Body.String(), `"last_seen":"`) {
		t.Fatalf("errors: %q", rec.Body.String())
	}
}

func TestServerEmptyDatasetNeverNull(t *testing.T) {
	f := newFixture(t, false)
	rec := f.signed("GET", "/internal/analytics/summary", nil)
	var sum duckdb.SummaryMetrics
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &sum) != nil || sum != (duckdb.SummaryMetrics{}) {
		t.Fatalf("summary %d %q", rec.Code, rec.Body.String())
	}
	for path, want := range map[string]string{
		"/internal/analytics/routes":  `{"routes":[]}`,
		"/internal/analytics/workers": `{"workers":[]}`,
		"/internal/analytics/layers":  `{"layers":[]}`,
		"/internal/analytics/errors":  `{"errors":[]}`,
	} {
		rec := f.signed("GET", path, nil)
		if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != want {
			t.Fatalf("%s: %d %q", path, rec.Code, rec.Body.String())
		}
	}
}

func TestServerFilters(t *testing.T) {
	f := newFixture(t, true)
	bad := map[string]string{
		"since=yesterday":            "since",
		"since=":                     "since",
		"since=0001-01-01T00:00:00Z": "since",
		"route_prefix=nope":          "route_prefix",
		"route_prefix=":              "route_prefix",
		"route_prefix=/a%0Ab":        "route_prefix",
		"route_prefix=/" + strings.Repeat("a", 512): "route_prefix",
		"collection_slug=Bad Slug":                  "collection_slug",
		"layer=L9_CACHE":                            "layer",
		"limit=0":                                   "limit",
		"limit=1001":                                "limit",
		"limit=abc":                                 "limit",
	}
	for q, name := range bad {
		q = strings.ReplaceAll(q, " ", "%20")
		rec := f.signed("GET", "/internal/analytics/routes?"+q, nil)
		if rec.Code != 400 || errBody(t, rec) != "invalid "+name {
			t.Fatalf("%q: %d %q", q, rec.Code, rec.Body.String())
		}
	}
	good := []string{
		"since=2000-01-01T00:00:00Z", "since=2000-01-01T00:00:00%2B02:00", "route_prefix=/p",
		"collection_slug=posts", "layer=L1_CACHE", "limit=1000", "unknown=1", "limit=2&limit=bad",
	}
	for _, q := range good {
		if rec := f.signed("GET", "/internal/analytics/summary?"+q, nil); rec.Code != 200 {
			t.Fatalf("%q: %d %q", q, rec.Code, rec.Body.String())
		}
	}
	// filters narrow results; injection text stays data
	rec := f.signed("GET", "/internal/analytics/summary?route_prefix=/p/1", nil)
	var sum duckdb.SummaryMetrics
	_ = json.Unmarshal(rec.Body.Bytes(), &sum)
	if sum.TotalRequests != 5 {
		t.Fatalf("route_prefix: %d", sum.TotalRequests)
	}
	rec = f.signed("GET", "/internal/analytics/summary?route_prefix=/%27%3B%20DROP%20TABLE%20x%3B--", nil)
	_ = json.Unmarshal(rec.Body.Bytes(), &sum)
	if rec.Code != 200 || sum.TotalRequests != 0 {
		t.Fatalf("injection: %d %d", rec.Code, sum.TotalRequests)
	}
	// filters are ignored on ingest and metrics
	if rec := f.signed("GET", "/internal/metrics?limit=bad", nil); rec.Code != 200 {
		t.Fatalf("metrics with bad filter: %d", rec.Code)
	}
}

func TestServerReaderFailureIs500(t *testing.T) {
	f := newFixture(t, true)
	_ = f.srv.cfg.Reader.Close()
	rec := f.signed("GET", "/internal/analytics/summary", nil)
	if rec.Code != 500 || errBody(t, rec) != "query failed" {
		t.Fatalf("%d %q", rec.Code, rec.Body.String())
	}
	m := f.signed("GET", "/internal/metrics", nil).Body.String()
	if !strings.Contains(m, `analytics_duckdb_queries_total{query="summary",outcome="error"} 1`) {
		t.Fatalf("error outcome not counted:\n%s", m)
	}
}

func TestServerMetrics(t *testing.T) {
	f := newFixture(t, true)
	f.signed("GET", "/internal/analytics/summary", nil)
	f.signed("GET", "/internal/analytics/routes", nil)
	rec := f.signed("GET", "/internal/metrics", nil)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/plain; version=0.0.4; charset=utf-8" {
		t.Fatalf("%d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	out := rec.Body.String()
	for _, want := range []string{
		"# HELP analytics_duckdb_query_duration_ms ", "# TYPE analytics_duckdb_query_duration_ms histogram",
		`analytics_duckdb_query_duration_ms_bucket{query="summary",le="1"}`,
		`analytics_duckdb_query_duration_ms_bucket{query="summary",le="1000"}`,
		`analytics_duckdb_query_duration_ms_bucket{query="summary",le="+Inf"} 1`,
		`analytics_duckdb_query_duration_ms_count{query="summary"} 1`,
		`analytics_duckdb_query_duration_ms_sum{query="routes"}`,
		"# TYPE analytics_duckdb_queries_total counter",
		`analytics_duckdb_queries_total{query="summary",outcome="ok"} 1`,
		`analytics_duckdb_queries_total{query="errors",outcome="ok"} 0`,
		"# TYPE analytics_parquet_shards_total gauge", "analytics_parquet_shards_total 1",
		"# TYPE analytics_events_dropped_total counter", "analytics_events_dropped_total 0",
		"# TYPE analytics_events_written_total counter", "analytics_events_written_total 10",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	if strings.Contains(out, testSecret) {
		t.Fatal("secret leaked")
	}
}

func TestServerErrorsDoNotLeakSecrets(t *testing.T) {
	f := newFixture(t, false)
	rec := f.do("GET", "/internal/analytics/summary", nil, "deadbeef")
	if strings.Contains(rec.Body.String(), "deadbeef") || strings.Contains(rec.Body.String(), testSecret) {
		t.Fatal("response echoes header or secret")
	}
}

func TestServerUnknownOutsideInternalIsJSON404(t *testing.T) {
	f := newFixture(t, false)
	if rec := f.do("GET", "/other", nil, ""); rec.Code != 404 || errBody(t, rec) != "not found" {
		t.Fatalf("%d", rec.Code)
	}
}

func TestServerNewServerValidation(t *testing.T) {
	f := newFixture(t, false)
	cfg := f.srv.cfg
	for name, mut := range map[string]func(*ServerConfig){
		"no reader":  func(c *ServerConfig) { c.Reader = nil },
		"no writer":  func(c *ServerConfig) { c.Writer = nil },
		"no secrets": func(c *ServerConfig) { c.Secrets = []string{"", ""} },
		"bad addr":   func(c *ServerConfig) { c.ListenAddr = "nonsense" },
		"bad port":   func(c *ServerConfig) { c.ListenAddr = "127.0.0.1:70000" },
	} {
		c := cfg
		mut(&c)
		if _, err := NewServer(c); err == nil {
			t.Fatalf("%s: expected error", name)
		}
	}
}

func TestServerResolveHelpers(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if got := ResolveListenAddr("", env(nil)); got != "127.0.0.1:4010" {
		t.Fatal(got)
	}
	if got := ResolveListenAddr("", env(map[string]string{"ANALYTICS_BIND_ADDR": "0.0.0.0:9"})); got != "0.0.0.0:9" {
		t.Fatal(got)
	}
	if got := ResolveListenAddr("127.0.0.1:1", env(map[string]string{"ANALYTICS_BIND_ADDR": "0.0.0.0:9"})); got != "127.0.0.1:1" {
		t.Fatal(got)
	}
	if got := ResolveHMACSecrets(env(nil)); len(got) != 0 {
		t.Fatal(got)
	}
	got := ResolveHMACSecrets(env(map[string]string{"GATEWAY_HMAC_SECRET": "a", "INTERNAL_HMAC_SECRET": "b"}))
	if len(got) != 2 || got[0] != "a" || got[1] != "b" {
		t.Fatal(got)
	}
	got = ResolveHMACSecrets(env(map[string]string{"INTERNAL_HMAC_SECRET": "b"}))
	if len(got) != 1 || got[0] != "b" {
		t.Fatal(got)
	}
}

func TestServerServeListenerAndShutdown(t *testing.T) {
	f := newFixture(t, true)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- f.srv.ServeListener(ctx, ln) }()
	t.Cleanup(cancel)

	url := "http://" + ln.Addr().String()
	var resp *http.Response
	for i := 0; i < 50; i++ {
		resp, err = http.Get(url + "/health")
		if err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("health: %v", err)
	}
	resp.Body.Close()
	if f.srv.ListenAddr() != ln.Addr().String() {
		t.Fatalf("ListenAddr %q", f.srv.ListenAddr())
	}
	req, _ := http.NewRequest("GET", url+"/internal/analytics/summary", nil)
	req.Header.Set(HMACHeader, sign(testSecret, "GET", "/internal/analytics/summary", nil))
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("signed GET: %v", err)
	}
	resp.Body.Close()

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("shutdown: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("server did not stop")
	}
	if err := f.srv.Close(context.Background()); err != nil {
		t.Fatalf("second close: %v", err)
	}
}
