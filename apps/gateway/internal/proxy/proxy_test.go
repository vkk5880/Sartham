package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type echoUpstream struct {
	srv   *httptest.Server
	hits  atomic.Int64
	slow  chan struct{}
	last  atomic.Value // http.Header
	lastP atomic.Value // string (host)
}

func newEchoUpstream(t *testing.T) *echoUpstream {
	t.Helper()
	e := &echoUpstream{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/sse", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fl := w.(http.Flusher)
		for i := 0; i < 3; i++ {
			_, _ = io.WriteString(w, "data: tick\n\n")
			fl.Flush()
			select {
			case <-time.After(60 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
		}
	})
	mux.HandleFunc("/big", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(make([]byte, 200_000))
	})
	mux.HandleFunc("/range", func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "r.txt", time.Unix(0, 0), strings.NewReader("0123456789"))
	})
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-e.slow:
		case <-r.Context().Done():
		}
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		e.hits.Add(1)
		e.last.Store(r.Header.Clone())
		e.lastP.Store(r.Host)
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"method": r.Method, "path": r.URL.RequestURI(), "body": string(body)})
	})
	e.srv = httptest.NewServer(mux)
	t.Cleanup(e.srv.Close)
	return e
}

func newProxyFixture(t *testing.T, e *echoUpstream) (*ReverseProxyHandler, *UpstreamPool) {
	t.Helper()
	u, _ := url.Parse(e.srv.URL)
	pool, err := NewUpstreamPool(UpstreamPoolConfig{DBDriver: "postgres", HealthProbeIntervalMs: 1000, HealthProbeTimeoutMs: 200}, []*url.URL{u})
	if err != nil {
		t.Fatal(err)
	}
	pool.ProbeOnce(context.Background())
	return NewReverseProxyHandler(pool, ProxyOptions{AllowedHosts: []string{"example.com", "[::1]:3000"}}), pool
}

func do(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func TestProxyRoundTrip(t *testing.T) {
	e := newEchoUpstream(t)
	h, _ := newProxyFixture(t, e)
	rec := do(h, httptest.NewRequest("GET", "http://example.com/blog?x=1", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"path":"/blog?x=1"`) {
		t.Fatalf("GET: %d %s", rec.Code, rec.Body)
	}
	rec = do(h, httptest.NewRequest("POST", "http://example.com/api/posts", strings.NewReader("hello")))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"body":"hello"`) || !strings.Contains(rec.Body.String(), `"method":"POST"`) {
		t.Fatalf("POST: %d %s", rec.Code, rec.Body)
	}
}

func TestProxyHeaderHardening(t *testing.T) {
	e := newEchoUpstream(t)
	h, _ := newProxyFixture(t, e)
	r := httptest.NewRequest("GET", "http://example.com/", nil)
	r.Header.Set("X-Forwarded-For", "6.6.6.6")
	r.Header.Set("X-Forwarded-Host", "evil.com")
	r.Header.Set("X-Forwarded-Proto", "https")
	r.Header.Set("Forwarded", "for=6.6.6.6;host=evil.com")
	r.Header.Set("X-Real-Ip", "6.6.6.6")
	r.Header.Set("Content-Type", "text/html")
	r.Header.Set("Cookie", "payload-token=abc")
	r.Header.Set("Authorization", "Bearer t")
	r.Header.Set("RSC", "1")
	r.Header.Set("Traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	if rec := do(h, r); rec.Code != 200 {
		t.Fatalf("status %d", rec.Code)
	}
	got := e.last.Load().(http.Header)
	if got.Get("Content-Type") != "" || got.Get("X-Forwarded-Host") != "example.com" || got.Get("X-Forwarded-Proto") != "http" ||
		got.Get("X-Forwarded-For") != "192.0.2.1" || got.Get("Forwarded") != "" || got.Get("X-Real-Ip") != "" {
		t.Fatalf("headers not normalized: %v", got)
	}
	if got.Get("Cookie") != "payload-token=abc" || got.Get("Authorization") != "Bearer t" || got.Get("Rsc") != "1" || got.Get("Traceparent") == "" {
		t.Fatalf("pass-through headers lost: %v", got)
	}
	if e.lastP.Load().(string) != "example.com" {
		t.Fatalf("upstream host: %v", e.lastP.Load())
	}
	tlsReq := httptest.NewRequest("GET", "https://example.com/", nil)
	do(h, tlsReq)
	if e.last.Load().(http.Header).Get("X-Forwarded-Proto") != "https" {
		t.Fatal("TLS requests must report https")
	}
}

func TestProxyHostValidation(t *testing.T) {
	e := newEchoUpstream(t)
	h, _ := newProxyFixture(t, e)
	for host, want := range map[string]int{"evil.com": 421, "example.com:8443": 200, "": 400, "ex ample.com": 400, "a/b": 400, "u@example.com": 400} {
		r := httptest.NewRequest("GET", "/", nil)
		r.Host = host
		if rec := do(h, r); rec.Code != want {
			t.Errorf("host %q: got %d want %d", host, rec.Code, want)
		}
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Host = "[::1]:3000"
	if rec := do(h, r); rec.Code != 200 {
		t.Errorf("IPv6 dev authority: %d", rec.Code)
	}
	before := e.hits.Load()
	r = httptest.NewRequest("GET", "/", nil)
	r.Host = "evil.com"
	do(h, r)
	if e.hits.Load() != before {
		t.Fatal("rejected host reached upstream")
	}
}

// Feature: v1-m5, Property 12: encoded internal-path rejection.
func TestProxyBlocksInternalPaths(t *testing.T) {
	e := newEchoUpstream(t)
	h, _ := newProxyFixture(t, e)
	before := e.hits.Load()
	for _, p := range []string{"/internal/purge", "/api/internal/secret", "/api/./internal", "/foo/../internal", "/%69nternal", "/%2e%2e/internal/x",
		"//internal//purge", "/INTERNAL/purge", "/api//internal", "/%2569nternal", "/api/%69nternal/quiesce", "/internal", "/api/internal"} {
		r := httptest.NewRequest("GET", "http://example.com/", nil)
		u := &url.URL{Path: p}
		if !strings.HasPrefix(p, "//") {
			var err error
			if u, err = url.Parse(p); err != nil {
				t.Fatal(err)
			}
		}
		r.URL = u
		if rec := do(h, r); rec.Code != 404 {
			t.Errorf("%s: got %d", p, rec.Code)
		}
	}
	for _, u := range []*url.URL{{Path: "/a\x00b"}, {Path: "/a\x1fb"}, {Path: "/%zz"}} {
		r := httptest.NewRequest("GET", "http://example.com/", nil)
		r.URL = u
		if rec := do(h, r); rec.Code != 400 {
			t.Errorf("%q: got %d", u.Path, rec.Code)
		}
	}
	if e.hits.Load() != before {
		t.Fatal("blocked path reached upstream")
	}
	if rec := do(h, httptest.NewRequest("GET", "http://example.com/internal-docs", nil)); rec.Code != 200 {
		t.Fatalf("/internal-docs is not an internal path: %d", rec.Code)
	}
}

func TestProxyStreamsSSEAndLargeBodies(t *testing.T) {
	e := newEchoUpstream(t)
	h, pool := newProxyFixture(t, e)
	srv := httptest.NewServer(h)
	defer srv.Close()
	req, _ := http.NewRequest("GET", srv.URL+"/sse", nil)
	req.Host = "example.com"
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	line, _ := bufio.NewReader(resp.Body).ReadString('\n')
	if !strings.HasPrefix(line, "data: tick") || time.Since(start) > 50*time.Millisecond {
		t.Fatalf("first SSE event must arrive before the stream ends: %q after %v", line, time.Since(start))
	}
	resp.Body.Close()
	req, _ = http.NewRequest("GET", srv.URL+"/big", nil)
	req.Host = "example.com"
	resp, _ = http.DefaultClient.Do(req)
	n, _ := io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	if n != 200_000 {
		t.Fatalf("large body truncated: %d", n)
	}
	req, _ = http.NewRequest("GET", srv.URL+"/range", nil)
	req.Host = "example.com"
	req.Header.Set("Range", "bytes=2-4")
	resp, _ = http.DefaultClient.Do(req)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 206 || string(body) != "234" {
		t.Fatalf("range: %d %q", resp.StatusCode, body)
	}
	waitActive(t, pool, 0)
}

func waitActive(t *testing.T, p *UpstreamPool, want int64) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var total int64
		for _, n := range p.Nodes() {
			total += n.ActiveConns()
		}
		if total == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("active connections did not reach %d", want)
}

func TestProxyForwardAndCapture(t *testing.T) {
	e := newEchoUpstream(t)
	h, pool := newProxyFixture(t, e)
	cr, err := h.ForwardAndCapture(httptest.NewRequest("GET", "http://example.com/page", nil), 1<<20)
	if err != nil || cr.StatusCode != 200 || !strings.Contains(string(cr.Body), `"path":"/page"`) {
		t.Fatalf("capture: %v %+v", err, cr)
	}
	if e.last.Load().(http.Header).Get("Accept-Encoding") != "identity" {
		t.Fatal("capture must ask for an identity body")
	}
	waitActive(t, pool, 0)
	for _, p := range []string{"/big", "/sse", "/range"} {
		r := httptest.NewRequest("GET", "http://example.com"+p, nil)
		if p == "/range" {
			r.Header.Set("Range", "bytes=0-1")
		}
		if _, err := h.ForwardAndCapture(r, 100_000); err != ErrCaptureTooLarge {
			t.Errorf("%s: expected ErrCaptureTooLarge, got %v", p, err)
		}
		waitActive(t, pool, 0)
	}
	if _, err := h.ForwardAndCapture(httptest.NewRequest("GET", "http://example.com/internal/x", nil), 100); err == nil {
		t.Fatal("internal path must not be captured")
	}
	// Client disconnect mid-flight releases the counter.
	e.slow = make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := h.ForwardAndCapture(httptest.NewRequest("GET", "http://example.com/slow", nil).WithContext(ctx), 100)
		done <- err
	}()
	time.Sleep(50 * time.Millisecond)
	cancel()
	if err := <-done; err == nil {
		t.Fatal("canceled capture must fail")
	}
	waitActive(t, pool, 0)
}

func TestProxyAllUnhealthyHidesPorts(t *testing.T) {
	e := newEchoUpstream(t)
	h, pool := newProxyFixture(t, e)
	e.srv.Close()
	pool.ProbeOnce(context.Background())
	rec := do(h, httptest.NewRequest("GET", "http://example.com/", nil))
	if rec.Code != 503 || strings.Contains(rec.Body.String(), ":") && strings.Contains(rec.Body.String(), "127.0.0.1") {
		t.Fatalf("unexpected: %d %q", rec.Code, rec.Body)
	}
	u, _ := url.Parse(e.srv.URL)
	if strings.Contains(rec.Body.String(), u.Port()) {
		t.Fatal("port leaked")
	}
}

func TestProxyUpstreamErrorIsSanitizedAndReleased(t *testing.T) {
	e := newEchoUpstream(t)
	h, pool := newProxyFixture(t, e)
	e.srv.CloseClientConnections()
	e.srv.Close() // upstream dies after the probe marked it healthy
	rec := do(h, httptest.NewRequest("GET", "http://example.com/", nil))
	u, _ := url.Parse(e.srv.URL)
	if rec.Code != 502 || strings.Contains(rec.Body.String(), u.Port()) || strings.Contains(rec.Body.String(), "dial") {
		t.Fatalf("unexpected: %d %q", rec.Code, rec.Body)
	}
	waitActive(t, pool, 0)
}
