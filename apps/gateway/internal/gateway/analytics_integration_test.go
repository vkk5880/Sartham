package gateway

// V2-M6 gateway to analytics integration. A real gateway.App (the fixture of app_test.go)
// ships telemetry through its ParquetSink to an analytics service. The service is the
// real analytics binary (built from ../../../analytics with CGO) when `go build` works
// inside the test; otherwise a verifying httptest stand-in is used. Each test logs which.
// The gateway module never imports the analytics module.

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
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/telemetry"
)

const (
	anSecret   = "gateway-secret-0123456789" // equals testConfig().GatewayHMACSecret (fake)
	anDeadline = 20 * time.Second
)

func anSign(secret, method, path string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(method + "\n" + path + "\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// analyticsBackend is an analytics service the gateway can ship to.
type analyticsBackend struct {
	kind string // "binary" or "stand-in"
	url  string
	// layers returns request counts per layer once want events have arrived.
	layers func(t *testing.T, want int) map[string]int
	// routes returns the stored route strings.
	routes func(t *testing.T) []string
	// responses returns everything the service answered to queries, for leak checks.
	responses func() string
}

// buildAnalytics builds the real analytics binary into a temp dir, or returns an error.
func buildAnalytics(t *testing.T) (string, error) {
	goBin, err := exec.LookPath("go")
	if err != nil {
		goBin = filepath.Join(runtime.GOROOT(), "bin", "go")
	}
	if _, err := os.Stat(goBin); err != nil {
		return "", fmt.Errorf("go toolchain not found: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	out := filepath.Join(t.TempDir(), "analytics")
	cmd := exec.CommandContext(ctx, goBin, "build", "-o", out, "./cmd/analytics")
	cmd.Dir = filepath.Join("..", "..", "..", "analytics") // apps/analytics (separate module)
	cmd.Env = append(os.Environ(), "CGO_ENABLED=1", "GOTOOLCHAIN=local")
	if b, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("go build: %v\n%s", err, b)
	}
	return out, nil
}

func anFreeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

// newAnalyticsBackend prefers the real binary and falls back to the stand-in.
func newAnalyticsBackend(t *testing.T) *analyticsBackend {
	t.Helper()
	bin, err := buildAnalytics(t)
	if err != nil {
		t.Logf("analytics backend: STAND-IN (real binary unavailable: %v)", err)
		return newStandInBackend(t)
	}
	t.Log("analytics backend: REAL BINARY (analytics --serve)")
	return startBinaryBackend(t, bin)
}

func startBinaryBackend(t *testing.T, bin string) *analyticsBackend {
	t.Helper()
	addr := anFreeAddr(t)
	home := t.TempDir()
	data := t.TempDir()
	cmd := exec.Command(bin, "--serve")
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + home, "TMPDIR=" + home, "CMS_DATA_DIR=" + data,
		"GATEWAY_HMAC_SECRET=" + anSecret, "ANALYTICS_BIND_ADDR=" + addr, "ANALYTICS_NODE_ID=gwtest",
	}
	var logs bytes.Buffer
	cmd.Stdout, cmd.Stderr = &logs, &logs
	if err := cmd.Start(); err != nil {
		t.Fatalf("start analytics: %v", err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		select {
		case <-exited:
			return
		default:
		}
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-exited:
		case <-time.After(10 * time.Second):
			_ = cmd.Process.Kill()
			<-exited
		}
	})
	base := "http://" + addr
	deadline := time.Now().Add(anDeadline)
	for {
		if time.Now().After(deadline) {
			t.Fatalf("analytics did not become healthy:\n%s", logs.String())
		}
		select {
		case <-exited:
			t.Fatalf("analytics exited early:\n%s", logs.String())
		default:
		}
		if resp, err := http.Get(base + "/health"); err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	var mu sync.Mutex
	var seen strings.Builder
	get := func(t *testing.T, target string) (int, []byte) {
		t.Helper()
		path := target
		if i := strings.IndexByte(path, '?'); i >= 0 {
			path = path[:i]
		}
		req, _ := http.NewRequest("GET", base+target, nil)
		req.Header.Set("X-Gateway-HMAC", anSign(anSecret, "GET", path, nil))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", target, err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		mu.Lock()
		seen.Write(b)
		mu.Unlock()
		return resp.StatusCode, b
	}
	return &analyticsBackend{
		kind: "binary",
		url:  base,
		layers: func(t *testing.T, want int) map[string]int {
			t.Helper()
			var got map[string]int
			deadline := time.Now().Add(anDeadline)
			for time.Now().Before(deadline) {
				code, b := get(t, "/internal/analytics/layers")
				if code == 200 {
					var env struct {
						Layers []struct {
							Layer        string `json:"layer"`
							RequestCount int    `json:"request_count"`
						} `json:"layers"`
					}
					if err := json.Unmarshal(b, &env); err != nil {
						t.Fatalf("layers JSON: %v (%s)", err, b)
					}
					got = map[string]int{}
					total := 0
					for _, l := range env.Layers {
						got[l.Layer] = l.RequestCount
						total += l.RequestCount
					}
					if total == want {
						return got
					}
				}
				time.Sleep(100 * time.Millisecond)
			}
			t.Fatalf("timed out waiting for %d events in analytics, last layers %v\n%s", want, got, logs.String())
			return nil
		},
		routes: func(t *testing.T) []string {
			t.Helper()
			code, b := get(t, "/internal/analytics/routes?limit=50")
			if code != 200 {
				t.Fatalf("routes: %d %s", code, b)
			}
			var env struct {
				Routes []struct {
					Route string `json:"route"`
				} `json:"routes"`
			}
			if err := json.Unmarshal(b, &env); err != nil {
				t.Fatal(err)
			}
			var out []string
			for _, r := range env.Routes {
				out = append(out, r.Route)
			}
			return out
		},
		responses: func() string {
			mu.Lock()
			defer mu.Unlock()
			return seen.String()
		},
	}
}

func newStandInBackend(t *testing.T) *analyticsBackend {
	t.Helper()
	var mu sync.Mutex
	var events []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got, err := hex.DecodeString(r.Header.Get("X-Gateway-HMAC"))
		want, _ := hex.DecodeString(anSign(anSecret, r.Method, r.URL.EscapedPath(), body))
		if r.Method != "POST" || r.URL.Path != "/internal/telemetry/ingest" || err != nil || !hmac.Equal(got, want) {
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
		mu.Lock()
		events = append(events, env.Events...)
		mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	t.Cleanup(srv.Close)
	snapshot := func() []map[string]any {
		mu.Lock()
		defer mu.Unlock()
		return append([]map[string]any(nil), events...)
	}
	return &analyticsBackend{
		kind: "stand-in",
		url:  srv.URL,
		layers: func(t *testing.T, want int) map[string]int {
			t.Helper()
			evs := snapshot()
			if len(evs) != want {
				t.Fatalf("stand-in received %d events, want %d", len(evs), want)
			}
			out := map[string]int{}
			for _, e := range evs {
				out[e["layer"].(string)]++
			}
			return out
		},
		routes: func(t *testing.T) []string {
			var out []string
			seen := map[string]bool{}
			for _, e := range snapshot() {
				if r := e["route"].(string); !seen[r] {
					seen[r] = true
					out = append(out, r)
				}
			}
			sort.Strings(out)
			return out
		},
		responses: func() string { b, _ := json.Marshal(snapshot()); return string(b) },
	}
}

func TestIntegrationGatewayServesHitsAndMissThenAnalyticsHasThemByLayer(t *testing.T) {
	backend := newAnalyticsBackend(t)
	f := newFixture(t, true, WithGetenv(envWith(map[string]string{"ANALYTICS_INTERNAL_URL": backend.url})))
	sink := f.app.ParquetSink()
	if sink == nil || !sink.Enabled() {
		t.Fatal("ANALYTICS_INTERNAL_URL must enable the sink")
	}
	if err := (appReloader{f.app}).Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	h := f.app.BuildPublicHandler()

	// A cookie request bypasses the cache (NEXT_SSR_POOL), then one upstream miss, then two L1 hits, then LiveSlot.
	get(h, "/?token=abc123&page=2", map[string]string{"Cookie": "sid=cookie-secret-value", "Authorization": "Bearer auth-secret-value"})
	first := get(h, "/", nil)
	hit1 := get(h, "/", nil)
	hit2 := get(h, "/", nil)
	live := get(h, "/api/live-slots?keys=posts:views:1", nil)
	if first.Header().Get("X-Gateway-Cache") != "miss" || hit1.Header().Get("X-Gateway-Cache") != "hit" || hit2.Header().Get("X-Gateway-Cache") != "hit" || live.Code != 200 {
		t.Fatalf("pipeline: %q %q %q live=%d", first.Header().Get("X-Gateway-Cache"), hit1.Header().Get("X-Gateway-Cache"), hit2.Header().Get("X-Gateway-Cache"), live.Code)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := f.app.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	if sink.SentCount() != 5 || sink.DroppedCount() != 0 {
		t.Fatalf("sink sent=%d dropped=%d, want 5 and 0 (Shutdown must drain the sink)", sink.SentCount(), sink.DroppedCount())
	}

	got := backend.layers(t, 5)
	want := map[string]int{"L1_CACHE": 2, "NEXT_SSR_POOL": 2, "LIVESLOT_EDGE": 1}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("[%s] layers = %v, want %v", backend.kind, got, want)
	}
	routes := backend.routes(t)
	foundScrubbed, foundRoot := false, false
	for _, r := range routes {
		foundScrubbed = foundScrubbed || r == "/?token=[REDACTED]&page=2"
		foundRoot = foundRoot || r == "/"
	}
	if !foundScrubbed || !foundRoot {
		t.Fatalf("[%s] routes = %v", backend.kind, routes)
	}
	all := backend.responses()
	for _, secret := range []string{"abc123", "cookie-secret-value", "auth-secret-value"} {
		if strings.Contains(all, secret) {
			t.Fatalf("[%s] %q reached the analytics store", backend.kind, secret)
		}
	}
}

func anEvent(i int, status string) telemetry.EdgeTelemetryEvent {
	return telemetry.EdgeTelemetryEvent{
		Timestamp: time.Now().Add(-time.Duration(i) * time.Millisecond), Route: fmt.Sprintf("/p/%d", i%7), TTFBMs: float64(1 + i%9),
		Status: 200, CacheStatus: status, CollectionSlug: "posts",
	}
}

func TestIntegrationSinkShutdownDrainsEveryBufferedEvent(t *testing.T) {
	backend := newAnalyticsBackend(t)
	// A one hour flush interval and a large batch: nothing is sent until FlushAndClose drains.
	sink := telemetry.NewParquetSink(telemetry.ParquetSinkConfig{URL: backend.url, Secret: anSecret, FlushInterval: time.Hour, BatchSize: 1000})
	const n = 12
	for i := 0; i < n; i++ {
		status := "L2_HIT"
		if i%3 == 0 {
			status = "MISS"
		}
		if !sink.Emit(anEvent(i, status)) {
			t.Fatalf("Emit %d refused", i)
		}
	}
	if sink.SentCount() != 0 {
		t.Fatal("nothing should be sent before the drain")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := sink.FlushAndClose(ctx); err != nil {
		t.Fatal(err)
	}
	if sink.SentCount() != n || sink.DroppedCount() != 0 {
		t.Fatalf("sent=%d dropped=%d", sink.SentCount(), sink.DroppedCount())
	}
	if sink.Emit(anEvent(99, "HIT")) {
		t.Fatal("Emit after FlushAndClose must refuse")
	}
	got := backend.layers(t, n)
	if got["L2_CACHE"] != 8 || got["NEXT_SSR_POOL"] != 4 || len(got) != 2 {
		t.Fatalf("[%s] layers = %v", backend.kind, got)
	}
}

func TestIntegrationEmitNeverBlocksWhenAnalyticsIsDown(t *testing.T) {
	dead := httptest.NewServer(http.NotFoundHandler())
	url := dead.URL
	dead.Close() // connections to this address are refused
	sink := telemetry.NewParquetSink(telemetry.ParquetSinkConfig{URL: url, Secret: anSecret, BufferSize: 8, BatchSize: 4, FlushInterval: time.Hour, PostTimeout: 2 * time.Second})
	const n = 5000
	done := make(chan int, 1)
	go func() {
		accepted := 0
		for i := 0; i < n; i++ {
			if sink.Emit(anEvent(i, "MISS")) {
				accepted++
			}
		}
		done <- accepted
	}()
	// The deadline is only a hang guard, not a timing threshold.
	select {
	case accepted := <-done:
		if accepted < 1 || accepted > n {
			t.Fatalf("accepted=%d", accepted)
		}
	case <-time.After(60 * time.Second):
		t.Fatal("Emit blocked while analytics was down")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := sink.FlushAndClose(ctx); err != nil {
		t.Fatalf("FlushAndClose must not fail when analytics is down: %v", err)
	}
	if sink.SentCount() != 0 || sink.DroppedCount() != n {
		t.Fatalf("sent=%d dropped=%d, want 0 and %d (every event is delivered or counted as dropped)", sink.SentCount(), sink.DroppedCount(), n)
	}
}

func TestIntegrationEmitNeverBlocksWhenAnalyticsHangs(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(srv.Close)
	defer close(release) // runs before srv.Close so a stuck handler cannot hold the server open
	sink := telemetry.NewParquetSink(telemetry.ParquetSinkConfig{URL: srv.URL, Secret: anSecret, BufferSize: 4, BatchSize: 2, FlushInterval: time.Millisecond, PostTimeout: time.Minute})
	done := make(chan struct{})
	go func() {
		for i := 0; i < 2000; i++ {
			sink.Emit(anEvent(i, "MISS"))
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatal("Emit blocked while analytics hung")
	}
	// FlushAndClose honors its context: it cancels the in-flight POST instead of waiting for the server.
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	closed := make(chan error, 1)
	go func() { closed <- sink.FlushAndClose(ctx) }()
	select {
	case err := <-closed:
		if err == nil {
			t.Fatal("FlushAndClose must report the expired context when the drain cannot finish")
		}
	case <-time.After(60 * time.Second):
		t.Fatal("FlushAndClose hung past its context")
	}
	if sink.SentCount() != 0 {
		t.Fatalf("sent=%d", sink.SentCount())
	}
}
