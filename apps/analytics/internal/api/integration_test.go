package api_test

// V2-M6 integration tests over the real analytics binary (`analytics --serve`).
// Every run happens in a temp dir on a 127.0.0.1 ephemeral port with a timeout
// and guaranteed cleanup. The secrets below are fake test values.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	itSecret   = "integration-fake-secret-0123456789ab"
	itNodeID   = "itest-node"
	itMaxBody  = 2097152
	itDeadline = 20 * time.Second
)

var (
	binOnce sync.Once
	binPath string
	binErr  error
	binDir  string

	shardRe = regexp.MustCompile(`^events-\d{8}-\d{2}-` + itNodeID + `-\d{6}\.parquet$`)
)

func TestMain(m *testing.M) {
	code := m.Run()
	if binDir != "" {
		_ = os.RemoveAll(binDir)
	}
	os.Exit(code)
}

// analyticsBinary builds the real binary once per test run into a temp dir.
func analyticsBinary(t *testing.T) string {
	t.Helper()
	binOnce.Do(func() {
		dir, err := os.MkdirTemp("", "analytics-it-bin-")
		if err != nil {
			binErr = err
			return
		}
		binDir = dir
		goBin, err := exec.LookPath("go")
		if err != nil {
			goBin = filepath.Join(runtime.GOROOT(), "bin", "go")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Second)
		defer cancel()
		out := filepath.Join(dir, "analytics")
		cmd := exec.CommandContext(ctx, goBin, "build", "-o", out, "./cmd/analytics")
		cmd.Dir = filepath.Join("..", "..") // apps/analytics
		cmd.Env = append(os.Environ(), "CGO_ENABLED=1", "GOTOOLCHAIN=local")
		if b, err := cmd.CombinedOutput(); err != nil {
			binErr = fmt.Errorf("go build failed: %v\n%s", err, b)
			return
		}
		binPath = out
	})
	if binErr != nil {
		t.Fatalf("cannot build the analytics binary: %v", binErr)
	}
	return binPath
}

func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

type daemon struct {
	t       *testing.T
	cmd     *exec.Cmd
	base    string
	data    string
	shards  string
	stderr  *lockedBuf
	exited  chan struct{}
	exitErr error
}

// startDaemon runs `analytics --serve` and waits for /health. Cleanup kills it.
func startDaemon(t *testing.T, dataDir string, extraEnv ...string) *daemon {
	t.Helper()
	bin := analyticsBinary(t)
	addr := freeAddr(t)
	home := t.TempDir()
	d := &daemon{t: t, base: "http://" + addr, data: dataDir, shards: filepath.Join(dataDir, "telemetry"), stderr: &lockedBuf{}, exited: make(chan struct{})}
	cmd := exec.Command(bin, "--serve")
	cmd.Env = append([]string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + home,
		"TMPDIR=" + home,
		"CMS_DATA_DIR=" + dataDir,
		"GATEWAY_HMAC_SECRET=" + itSecret,
		"ANALYTICS_BIND_ADDR=" + addr,
		"ANALYTICS_NODE_ID=" + itNodeID,
	}, extraEnv...)
	cmd.Stderr = d.stderr
	cmd.Stdout = d.stderr
	if err := cmd.Start(); err != nil {
		t.Fatalf("start analytics: %v", err)
	}
	d.cmd = cmd
	go func() {
		d.exitErr = cmd.Wait()
		close(d.exited)
	}()
	t.Cleanup(func() {
		select {
		case <-d.exited:
		default:
			_ = cmd.Process.Kill()
			<-d.exited
		}
	})
	deadline := time.Now().Add(itDeadline)
	for time.Now().Before(deadline) {
		select {
		case <-d.exited:
			t.Fatalf("analytics exited before becoming healthy: %v\n%s", d.exitErr, d.stderr.String())
		default:
		}
		resp, err := http.Get(d.base + "/health")
		if err == nil {
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode == 200 {
				if strings.TrimSpace(string(body)) != `{"status":"ok"}` {
					t.Fatalf("health body: %s", body)
				}
				return d
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("analytics did not become healthy:\n%s", d.stderr.String())
	return nil
}

// stop sends SIGTERM and returns the exit code (fails the test on timeout).
func (d *daemon) stop() int {
	d.t.Helper()
	_ = d.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-d.exited:
	case <-time.After(itDeadline):
		_ = d.cmd.Process.Kill()
		<-d.exited
		d.t.Fatalf("analytics did not exit after SIGTERM:\n%s", d.stderr.String())
	}
	if d.cmd.ProcessState == nil {
		d.t.Fatal("no process state")
	}
	return d.cmd.ProcessState.ExitCode()
}

func signHex(secret, method, path string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(method + "\n" + path + "\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// do sends a request. hdr is the X-Gateway-HMAC value ("" sends no header).
func (d *daemon) do(method, target string, body []byte, hdr string) (int, []byte, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, d.base+target, rd)
	if err != nil {
		return 0, nil, err
	}
	if hdr != "" {
		req.Header.Set("X-Gateway-HMAC", hdr)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, b, err
}

// signed sends a request signed exactly like telemetryClient.ts and the gateway sink:
// HMAC-SHA256 over METHOD \n pathname \n body (the query is not part of the signed path).
func (d *daemon) signed(t *testing.T, method, target string, body []byte) (int, []byte) {
	t.Helper()
	u, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	code, b, err := d.do(method, target, body, signHex(itSecret, method, u.EscapedPath(), body))
	if err != nil {
		t.Fatalf("%s %s: %v", method, target, err)
	}
	return code, b
}

func (d *daemon) getJSON(t *testing.T, target string) map[string]any {
	t.Helper()
	code, b := d.signed(t, "GET", target, nil)
	if code != 200 {
		t.Fatalf("GET %s = %d %s", target, code, b)
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("GET %s: invalid JSON %q: %v", target, b, err)
	}
	return out
}

func keysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func wantKeys(t *testing.T, what string, m map[string]any, want ...string) {
	t.Helper()
	sort.Strings(want)
	if got := keysOf(m); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("%s keys = %v, want %v", what, got, want)
	}
}

func asList(t *testing.T, m map[string]any, key string) []map[string]any {
	t.Helper()
	raw, ok := m[key].([]any)
	if !ok {
		t.Fatalf("%q must be a JSON array, got %T (%v)", key, m[key], m[key])
	}
	out := make([]map[string]any, len(raw))
	for i, r := range raw {
		out[i], ok = r.(map[string]any)
		if !ok {
			t.Fatalf("%s[%d] is not an object", key, i)
		}
	}
	return out
}

func listDir(t *testing.T, dir string) (final, tmp []string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		t.Fatal(err)
	}
	for _, e := range entries {
		switch {
		case strings.HasSuffix(e.Name(), ".parquet"):
			final = append(final, e.Name())
		case strings.HasSuffix(e.Name(), ".tmp"):
			tmp = append(tmp, e.Name())
		}
	}
	return final, tmp
}

func waitUntil(t *testing.T, what string, d time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ---- fixture events -------------------------------------------------------------

type fixtureEvent struct {
	m     map[string]any
	layer string
}

func tsAt(offset time.Duration) string {
	return time.Now().UTC().Add(-offset).Format("2006-01-02T15:04:05.000Z")
}

func mk(version int, route string, ttfb float64, status, port int, cache, layer string, extra map[string]any) fixtureEvent {
	m := map[string]any{
		"timestamp": tsAt(time.Duration(len(route)) * time.Second), "route": route, "ttfb_ms": ttfb, "status": status,
		"worker_port": port, "cache_status": cache, "is_rsc": false,
	}
	if version != 0 {
		m["schema_version"] = version
	}
	for k, v := range extra {
		m[k] = v
	}
	return fixtureEvent{m: m, layer: layer}
}

// mixedBatch covers V1 and V2 events over L1, L2 (collection_slug) and L3 (ports 3010..3013).
func mixedBatch() []fixtureEvent {
	return []fixtureEvent{
		mk(1, "/", 2, 200, 0, "HIT", "L1_CACHE", nil),
		mk(1, "/", 3, 200, 0, "HIT", "L1_CACHE", nil),
		mk(1, "/blog", 40, 200, 3010, "MISS", "NEXT_SSR_POOL", nil),
		mk(1, "/blog", 60, 200, 3011, "MISS", "NEXT_SSR_POOL", nil),
		mk(1, "/account", 80, 200, 3012, "BYPASS", "NEXT_SSR_POOL", nil),
		mk(1, "/api/live-slots", 5, 200, 0, "LIVE_SLOT_HYDRATED", "LIVESLOT_EDGE", nil),
		mk(2, "/posts/a", 1, 200, 0, "L1_HIT", "L1_CACHE", map[string]any{"collection_slug": "posts"}),
		mk(2, "/posts/a?token=abc123&page=2", 2, 200, 0, "SWR_HIT", "L1_CACHE", map[string]any{"collection_slug": "posts"}),
		mk(2, "/posts/b", 8, 200, 0, "L2_HIT", "L2_CACHE", map[string]any{"collection_slug": "posts"}),
		mk(2, "/pages/c", 9, 200, 0, "L2_HIT", "L2_CACHE", map[string]any{"collection_slug": "pages"}),
		mk(2, "/api/live-slots?keys=x", 4, 200, 0, "LIVESLOT_EDGE", "LIVESLOT_EDGE", map[string]any{"collection_slug": "posts", "live_slot_count": 7}),
		mk(2, "/posts/err", 120, 500, 3013, "MISS", "NEXT_SSR_POOL", map[string]any{"collection_slug": "posts", "worker_id": "w-3013", "cms_mode": "headless"}),
		mk(2, "/posts/err", 130, 500, 3013, "MISS", "NEXT_SSR_POOL", map[string]any{"collection_slug": "posts", "worker_id": "w-3013"}),
		mk(2, "/missing", 20, 404, 3010, "MISS", "NEXT_SSR_POOL", nil),
	}
}

func batchBody(t *testing.T, evs []fixtureEvent, extra ...map[string]any) []byte {
	t.Helper()
	list := make([]any, 0, len(evs)+len(extra))
	for _, e := range evs {
		list = append(list, e.m)
	}
	for _, x := range extra {
		list = append(list, x)
	}
	b, err := json.Marshal(map[string]any{"events": list})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func invalidEvent() map[string]any {
	return map[string]any{"timestamp": tsAt(0), "route": "/bad", "ttfb_ms": 1, "status": 700, "worker_port": 0, "cache_status": "HIT"}
}

func ingest(t *testing.T, d *daemon, evs []fixtureEvent) {
	t.Helper()
	code, b := d.signed(t, "POST", "/internal/telemetry/ingest", batchBody(t, evs, invalidEvent()))
	if code != 202 {
		t.Fatalf("ingest = %d %s", code, b)
	}
	want := fmt.Sprintf(`{"accepted":%d,"dropped":1}`, len(evs))
	if strings.TrimSpace(string(b)) != want {
		t.Fatalf("ingest body = %s, want %s", b, want)
	}
}

// waitForTotal polls the summary until total_requests reaches n.
func waitForTotal(t *testing.T, d *daemon, n int) {
	t.Helper()
	waitUntil(t, fmt.Sprintf("%d events to be flushed to shards", n), itDeadline, func() bool {
		code, b := d.signed(t, "GET", "/internal/analytics/summary", nil)
		if code != 200 {
			return false
		}
		var s map[string]any
		_ = json.Unmarshal(b, &s)
		v, _ := s["total_requests"].(float64)
		return int(v) == n
	})
}

func assertNoTmp(t *testing.T, dir string) {
	t.Helper()
	final, tmp := listDir(t, dir)
	if len(tmp) != 0 {
		t.Fatalf("leftover .tmp files: %v", tmp)
	}
	if len(final) == 0 {
		t.Fatal("no .parquet shard in " + dir)
	}
	for _, name := range final {
		if !shardRe.MatchString(name) {
			t.Fatalf("shard name %q does not match events-YYYYMMDD-HH-%s-NNNNNN.parquet", name, itNodeID)
		}
	}
}

func near(a, b float64) bool {
	d := a - b
	return d < 1e-6 && d > -1e-6
}

// ---- tests ------------------------------------------------------------------------

func TestIntegrationRealBinaryRoundTrip(t *testing.T) {
	data := t.TempDir()
	d := startDaemon(t, data)
	evs := mixedBatch()
	ingest(t, d, evs)
	waitForTotal(t, d, len(evs))
	assertNoTmp(t, d.shards)

	layerWant := map[string]int{}
	for _, e := range evs {
		layerWant[e.layer]++
	}

	t.Run("summary is unwrapped with the V1 field names", func(t *testing.T) {
		s := d.getJSON(t, "/internal/analytics/summary")
		wantKeys(t, "summary", s, "total_requests", "avg_ttfb_ms", "p50_ttfb_ms", "p95_ttfb_ms", "p99_ttfb_ms", "error_count", "error_rate", "active_workers")
		if s["total_requests"].(float64) != float64(len(evs)) || s["error_count"].(float64) != 2 {
			t.Fatalf("summary: %v", s)
		}
		if !near(s["error_rate"].(float64), 2*100/float64(len(evs))) {
			t.Fatalf("error_rate: %v", s["error_rate"])
		}
		// active_workers counts distinct worker_port values: ports 3010..3013 at least.
		if s["active_workers"].(float64) < 4 {
			t.Fatalf("active_workers: %v", s["active_workers"])
		}
	})

	t.Run("routes are wrapped, scrubbed and ordered", func(t *testing.T) {
		r := d.getJSON(t, "/internal/analytics/routes")
		wantKeys(t, "routes envelope", r, "routes")
		routes := asList(t, r, "routes")
		if len(routes) == 0 || len(routes) > 10 {
			t.Fatalf("default limit is 10, got %d routes", len(routes))
		}
		wantKeys(t, "route item", routes[0], "route", "request_count", "avg_ttfb_ms", "p95_ttfb_ms", "error_count")
		var order []string
		for _, x := range routes {
			order = append(order, fmt.Sprintf("%s=%v", x["route"], x["request_count"]))
		}
		if routes[0]["route"] != "/" || routes[0]["request_count"].(float64) != 2 || routes[1]["route"] != "/blog" || routes[2]["route"] != "/posts/err" {
			t.Fatalf("order (count desc, route asc): %v", order)
		}
		if routes[2]["error_count"].(float64) != 2 {
			t.Fatalf("/posts/err error_count: %v", routes[2])
		}
		raw, _ := json.Marshal(r)
		if !strings.Contains(string(raw), "/posts/a?token=[REDACTED]\\u0026page=2") && !strings.Contains(string(raw), "/posts/a?token=[REDACTED]&page=2") {
			t.Fatalf("scrubbed route missing: %s", raw)
		}
		if strings.Contains(string(raw), "abc123") {
			t.Fatalf("secret query value leaked: %s", raw)
		}
		if two := asList(t, d.getJSON(t, "/internal/analytics/routes?limit=2"), "routes"); len(two) != 2 {
			t.Fatalf("limit=2: %d", len(two))
		}
		for _, x := range asList(t, d.getJSON(t, "/internal/analytics/routes?route_prefix=/posts"), "routes") {
			if !strings.HasPrefix(x["route"].(string), "/posts") {
				t.Fatalf("route_prefix: %v", x)
			}
		}
	})

	t.Run("workers are wrapped and ordered by port", func(t *testing.T) {
		w := d.getJSON(t, "/internal/analytics/workers")
		wantKeys(t, "workers envelope", w, "workers")
		workers := asList(t, w, "workers")
		wantKeys(t, "worker item", workers[0], "worker_port", "worker_id", "request_count", "avg_ttfb_ms", "p95_ttfb_ms", "error_count")
		var ports []float64
		counts := map[float64]float64{}
		for _, x := range workers {
			ports = append(ports, x["worker_port"].(float64))
			counts[x["worker_port"].(float64)] = x["request_count"].(float64)
		}
		if fmt.Sprint(ports) != "[0 3010 3011 3012 3013]" || counts[3010] != 2 || counts[3013] != 2 || counts[3013] != workers[4]["error_count"].(float64) {
			t.Fatalf("workers: %v %v", ports, counts)
		}
	})

	t.Run("layers are wrapped with collections", func(t *testing.T) {
		l := d.getJSON(t, "/internal/analytics/layers")
		wantKeys(t, "layers envelope", l, "layers")
		layers := asList(t, l, "layers")
		var names []string
		sum := 0.0
		for _, x := range layers {
			wantKeys(t, "layer item", x, "layer", "request_count", "percentage", "avg_ttfb_ms", "p95_ttfb_ms", "collections")
			name := x["layer"].(string)
			names = append(names, name)
			if int(x["request_count"].(float64)) != layerWant[name] {
				t.Fatalf("%s request_count %v want %d", name, x["request_count"], layerWant[name])
			}
			sum += x["percentage"].(float64)
			if _, ok := x["collections"].([]any); !ok {
				t.Fatalf("collections must be an array: %v", x)
			}
		}
		if strings.Join(names, ",") != "L1_CACHE,L2_CACHE,LIVESLOT_EDGE,NEXT_SSR_POOL" || !near(sum, 100) {
			t.Fatalf("layers %v sum %v", names, sum)
		}
		l2 := asList(t, layers[1], "collections")
		if len(l2) != 2 || l2[0]["collection_slug"] != "pages" || l2[1]["collection_slug"] != "posts" {
			t.Fatalf("L2 collections: %v", l2)
		}
		wantKeys(t, "collection item", l2[0], "collection_slug", "request_count", "live_slot_count", "avg_ttfb_ms")
		live := asList(t, layers[2], "collections")
		if len(live) != 1 || live[0]["live_slot_count"].(float64) != 7 {
			t.Fatalf("LIVESLOT collections: %v", live)
		}
		only := asList(t, d.getJSON(t, "/internal/analytics/layers?layer=L2_CACHE"), "layers")
		if len(only) != 1 || only[0]["layer"] != "L2_CACHE" {
			t.Fatalf("layer filter: %v", only)
		}
		posts := asList(t, d.getJSON(t, "/internal/analytics/layers?collection_slug=posts"), "layers")
		for _, x := range posts {
			for _, c := range asList(t, x, "collections") {
				if c["collection_slug"] != "posts" {
					t.Fatalf("collection filter: %v", c)
				}
			}
		}
	})

	t.Run("errors are wrapped and grouped", func(t *testing.T) {
		e := d.getJSON(t, "/internal/analytics/errors")
		wantKeys(t, "errors envelope", e, "errors")
		errs := asList(t, e, "errors")
		if len(errs) != 2 {
			t.Fatalf("errors: %v", errs)
		}
		wantKeys(t, "error item", errs[0], "route", "status", "layer", "worker_port", "error_count", "last_seen")
		if errs[0]["route"] != "/posts/err" || errs[0]["status"].(float64) != 500 || errs[0]["layer"] != "NEXT_SSR_POOL" ||
			errs[0]["worker_port"].(float64) != 3013 || errs[0]["error_count"].(float64) != 2 {
			t.Fatalf("first error group: %v", errs[0])
		}
		if errs[1]["route"] != "/missing" || errs[1]["status"].(float64) != 404 {
			t.Fatalf("second error group: %v", errs[1])
		}
		if _, err := time.Parse(time.RFC3339, errs[0]["last_seen"].(string)); err != nil || !strings.HasSuffix(errs[0]["last_seen"].(string), "Z") {
			t.Fatalf("last_seen must be RFC 3339 UTC: %v", errs[0]["last_seen"])
		}
		if one := asList(t, d.getJSON(t, "/internal/analytics/errors?limit=1"), "errors"); len(one) != 1 {
			t.Fatalf("errors limit: %v", one)
		}
	})

	t.Run("filters and empty results", func(t *testing.T) {
		future := url.QueryEscape(time.Now().UTC().Add(time.Hour).Format(time.RFC3339))
		code, b := d.signed(t, "GET", "/internal/analytics/routes?since="+future, nil)
		if code != 200 || strings.TrimSpace(string(b)) != `{"routes":[]}` {
			t.Fatalf("empty routes must be [] not null: %d %s", code, b)
		}
		code, b = d.signed(t, "GET", "/internal/analytics/layers?since="+future, nil)
		if code != 200 || strings.TrimSpace(string(b)) != `{"layers":[]}` {
			t.Fatalf("empty layers: %d %s", code, b)
		}
		code, b = d.signed(t, "GET", "/internal/analytics/summary?since="+future, nil)
		if code != 200 || !strings.Contains(string(b), `"total_requests":0`) {
			t.Fatalf("empty summary is all zeros: %d %s", code, b)
		}
		past := url.QueryEscape(time.Now().UTC().Add(-time.Hour).Format(time.RFC3339))
		if s := d.getJSON(t, "/internal/analytics/summary?since="+past); s["total_requests"].(float64) != float64(len(evs)) {
			t.Fatalf("since in the past: %v", s)
		}
		for _, bad := range []string{"limit=0", "limit=1001", "layer=NOPE", "since=yesterday", "route_prefix=x", "collection_slug=Bad!"} {
			code, b := d.signed(t, "GET", "/internal/analytics/routes?"+bad, nil)
			if code != 400 || !strings.HasPrefix(strings.TrimSpace(string(b)), `{"error":"invalid `) {
				t.Fatalf("%s: %d %s", bad, code, b)
			}
		}
	})

	t.Run("authentication", func(t *testing.T) {
		summary := "/internal/analytics/summary"
		// Unsigned.
		if code, b, err := d.do("GET", summary, nil, ""); err != nil || code != 401 || strings.TrimSpace(string(b)) != `{"error":"unauthorized"}` {
			t.Fatalf("unsigned: %d %s %v", code, b, err)
		}
		// Signature over another path.
		wrongPath := signHex(itSecret, "GET", "/internal/analytics/routes", nil)
		if code, _, err := d.do("GET", summary, nil, wrongPath); err != nil || code != 401 {
			t.Fatalf("wrong-path signature: %d %v", code, err)
		}
		// V2-M5 deploy-style signature: HMAC over the raw body only.
		deploy := func(body []byte) string {
			mac := hmac.New(sha256.New, []byte(itSecret))
			mac.Write(body)
			return hex.EncodeToString(mac.Sum(nil))
		}
		if code, _, err := d.do("GET", summary, nil, deploy(nil)); err != nil || code != 401 {
			t.Fatalf("deploy-style GET signature: %d %v", code, err)
		}
		body := []byte(`{"events":[]}`)
		if code, _, err := d.do("POST", "/internal/telemetry/ingest", body, deploy(body)); err != nil || code != 401 {
			t.Fatalf("deploy-style ingest signature: %d %v", code, err)
		}
		// Wrong secret, not hex, wrong method in the signing string.
		for name, h := range map[string]string{
			"wrong secret": signHex("another-fake-secret-0123456789abcd", "GET", summary, nil),
			"not hex":      "zz-not-hex",
			"wrong method": signHex(itSecret, "POST", summary, nil),
		} {
			if code, _, err := d.do("GET", summary, nil, h); err != nil || code != 401 {
				t.Fatalf("%s: %d %v", name, code, err)
			}
		}
		// Tampered body.
		if code, _, err := d.do("POST", "/internal/telemetry/ingest", []byte(`{"events":[]} `), signHex(itSecret, "POST", "/internal/telemetry/ingest", body)); err != nil || code != 401 {
			t.Fatalf("tampered body: %d %v", code, err)
		}
		// Uppercase hex verifies; the request-URI form (path?query) verifies too.
		if code, _, err := d.do("GET", summary, nil, strings.ToUpper(signHex(itSecret, "GET", summary, nil))); err != nil || code != 200 {
			t.Fatalf("uppercase hex: %d %v", code, err)
		}
		if code, _, err := d.do("GET", summary+"?layer=L1_CACHE", nil, signHex(itSecret, "GET", summary+"?layer=L1_CACHE", nil)); err != nil || code != 200 {
			t.Fatalf("request-URI form: %d %v", code, err)
		}
		// Health stays unauthenticated; wrong method is 405; unknown internal path is 404 after auth.
		if code, _, err := d.do("GET", "/health", nil, ""); err != nil || code != 200 {
			t.Fatalf("health: %d %v", code, err)
		}
		if code, _ := d.signed(t, "POST", summary, []byte("{}")); code != 405 {
			t.Fatalf("POST summary: %d", code)
		}
		if code, _ := d.signed(t, "GET", "/internal/analytics/nope", nil); code != 404 {
			t.Fatalf("unknown path: %d", code)
		}
	})

	t.Run("413 over 2 MiB", func(t *testing.T) {
		big := make([]byte, itMaxBody+1)
		for i := range big {
			big[i] = ' '
		}
		code, b := d.signed(t, "POST", "/internal/telemetry/ingest", big)
		if code != 413 || strings.TrimSpace(string(b)) != `{"error":"payload too large"}` {
			t.Fatalf("oversize: %d %s", code, b)
		}
		// 10001 events is a 400, not an accepted batch.
		many := bytes.Repeat([]byte(`{},`), 10001)
		code, _ = d.signed(t, "POST", "/internal/telemetry/ingest", append(append([]byte(`{"events":[`), many[:len(many)-1]...), []byte(`]}`)...))
		if code != 400 {
			t.Fatalf("10001 events: %d", code)
		}
	})

	t.Run("metrics", func(t *testing.T) {
		code, b := d.signed(t, "GET", "/internal/metrics", nil)
		if code != 200 {
			t.Fatalf("metrics: %d", code)
		}
		text := string(b)
		for _, want := range []string{
			fmt.Sprintf("analytics_events_written_total %d\n", len(evs)),
			"# TYPE analytics_duckdb_query_duration_ms histogram",
			"# TYPE analytics_parquet_shards_total gauge",
		} {
			if !strings.Contains(text, want) {
				t.Fatalf("metrics missing %q in:\n%s", want, text)
			}
		}
	})

	if code := d.stop(); code != 0 {
		t.Fatalf("exit code %d:\n%s", code, d.stderr.String())
	}
	assertNoTmp(t, d.shards)
	for _, secret := range []string{itSecret} {
		if strings.Contains(d.stderr.String(), secret) {
			t.Fatal("secret leaked to the daemon log")
		}
	}
}

func TestIntegrationSIGTERMFlushesPendingEvents(t *testing.T) {
	data := t.TempDir()
	d := startDaemon(t, data)
	evs := mixedBatch()
	ingest(t, d, evs)
	// The 2 s flush ticker has almost certainly not fired yet. SIGTERM must flush the queue.
	if code := d.stop(); code != 0 {
		t.Fatalf("exit code %d:\n%s", code, d.stderr.String())
	}
	assertNoTmp(t, d.shards)
	if _, _, err := d.do("GET", "/health", nil, ""); err == nil {
		t.Fatal("daemon still answers after exit")
	}

	// The V1 CLI report reads the same shards.
	rep := runCLI(t, d.shards)
	wantKeys(t, "CLI report", rep, "telemetry_dir", "summary", "top_routes", "worker_breakdown")
	real, _ := filepath.EvalSymlinks(d.shards)
	if rep["telemetry_dir"] != real {
		t.Fatalf("telemetry_dir %v, want %v", rep["telemetry_dir"], real)
	}
	sum := rep["summary"].(map[string]any)
	wantKeys(t, "CLI summary", sum, "total_requests", "avg_ttfb_ms", "p50_ttfb_ms", "p95_ttfb_ms", "p99_ttfb_ms", "error_count", "error_rate", "active_workers")
	if sum["total_requests"].(float64) != float64(len(evs)) || sum["error_count"].(float64) != 2 {
		t.Fatalf("CLI summary: %v", sum)
	}
	top := rep["top_routes"].([]any)
	if len(top) == 0 || top[0].(map[string]any)["route"] != "/" {
		t.Fatalf("CLI top_routes: %v", top)
	}
	wantKeys(t, "CLI route", top[0].(map[string]any), "route", "request_count", "avg_ttfb_ms", "p95_ttfb_ms", "error_count")
	wb := rep["worker_breakdown"].([]any)
	if len(wb) != 5 {
		t.Fatalf("CLI worker_breakdown: %v", wb)
	}
	wantKeys(t, "CLI worker", wb[0].(map[string]any), "worker_port", "worker_id", "request_count", "avg_ttfb_ms", "p95_ttfb_ms", "error_count")

	// A restart on the same directory continues the sequence (no overwrite) and keeps serving the old shards.
	before, _ := listDir(t, d.shards)
	d2 := startDaemon(t, data)
	waitForTotal(t, d2, len(evs))
	ingest(t, d2, evs[:2])
	if code := d2.stop(); code != 0 {
		t.Fatalf("restart exit code %d:\n%s", code, d2.stderr.String())
	}
	after, tmp := listDir(t, d2.shards)
	if len(tmp) != 0 || len(after) != len(before)+1 {
		t.Fatalf("restart shards before=%v after=%v tmp=%v", before, after, tmp)
	}
	if runCLI(t, d2.shards)["summary"].(map[string]any)["total_requests"].(float64) != float64(len(evs)+2) {
		t.Fatal("CLI total after restart")
	}
}

func runCLI(t *testing.T, dir string) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, analyticsBinary(t), "--telemetry-dir", dir)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir()}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("CLI: %v\n%s", err, stderr.String())
	}
	var rep map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
		t.Fatalf("CLI output is not JSON: %v\n%s", err, stdout.String())
	}
	return rep
}

func TestIntegrationCmsDBStaysUnaffectedAndUnopened(t *testing.T) {
	data := t.TempDir()
	dbPath := filepath.Join(data, "cms.db")
	content := append([]byte("SQLite format 3\x00"), bytes.Repeat([]byte("not a real database "), 200)...)
	if err := os.WriteFile(dbPath, content, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-48 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(dbPath, old, old); err != nil {
		t.Fatal(err)
	}
	fh, err := os.OpenFile(dbPath, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer fh.Close()
	if err := syscall.Flock(int(fh.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(dbPath)

	d := startDaemon(t, data)
	evs := mixedBatch()
	ingest(t, d, evs)
	waitForTotal(t, d, len(evs))

	if links, err := os.ReadDir(fmt.Sprintf("/proc/%d/fd", d.cmd.Process.Pid)); err == nil {
		for _, l := range links {
			target, _ := os.Readlink(fmt.Sprintf("/proc/%d/fd/%s", d.cmd.Process.Pid, l.Name()))
			if strings.Contains(target, "cms.db") {
				t.Fatalf("the daemon holds cms.db open (fd %s -> %s)", l.Name(), target)
			}
		}
	} else {
		t.Logf("skipping /proc fd scan: %v", err)
	}
	if code := d.stop(); code != 0 {
		t.Fatalf("exit code %d:\n%s", code, d.stderr.String())
	}
	assertNoTmp(t, d.shards)

	after, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(dbPath)
	if !bytes.Equal(got, content) || !after.ModTime().Equal(before.ModTime()) || after.Size() != before.Size() {
		t.Fatalf("cms.db changed: size %d->%d mtime %v->%v", before.Size(), after.Size(), before.ModTime(), after.ModTime())
	}
	entries, _ := os.ReadDir(data)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "cms.db-") {
			t.Fatalf("daemon created a cms.db sidecar: %s", e.Name())
		}
	}
	other, err := os.OpenFile(dbPath, os.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := syscall.Flock(int(other.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
		t.Fatal("the exclusive lock must still be held by the test")
	}
}

func TestIntegrationServeRequiresSecretAndValidNodeID(t *testing.T) {
	bin := analyticsBinary(t)
	run := func(env ...string) (int, string) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, bin, "--serve")
		cmd.Env = append([]string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir(), "CMS_DATA_DIR=" + t.TempDir(), "ANALYTICS_BIND_ADDR=" + freeAddr(t)}, env...)
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		err := cmd.Run()
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return ee.ExitCode(), out.String()
		}
		if err != nil {
			t.Fatal(err)
		}
		return 0, out.String()
	}
	if code, out := run(); code != 65 || strings.Contains(out, itSecret) {
		t.Fatalf("no secret: exit %d %s", code, out)
	}
	if code, _ := run("GATEWAY_HMAC_SECRET="+itSecret, "ANALYTICS_NODE_ID=bad.node"); code != 65 {
		t.Fatalf("invalid node id: exit %d", code)
	}
}
