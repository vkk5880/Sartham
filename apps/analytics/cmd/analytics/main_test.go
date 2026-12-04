package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sartham/analytics/internal/duckdb"
)

// writeFixtureShard writes one deterministic shard into dir.
func writeFixtureShard(t *testing.T, dir string) {
	t.Helper()
	w, err := duckdb.NewParquetWriter(duckdb.WriterConfig{
		TelemetryRoot: dir,
		NodeID:        "fixture",
		Now:           func() time.Time { return time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC) },
	})
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 1, 2, 3, 0, 0, 0, time.UTC)
	for i := 0; i < 20; i++ {
		route := "/a"
		status := 200
		if i%3 == 0 {
			route = "/b"
		}
		if i%7 == 0 {
			status = 500
		}
		ev := duckdb.TelemetryEvent{
			Timestamp:   base.Add(time.Duration(i) * time.Second),
			Route:       route,
			TTFBMs:      float64(10 + i*5),
			Status:      status,
			WorkerPort:  3000 + i%2,
			CacheStatus: duckdb.CacheStatusMiss,
		}
		if !w.Enqueue(ev) {
			t.Fatalf("enqueue %d failed", i)
		}
	}
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// v1Golden is the V1 CLI output captured from the pre-V2 code on the fixture shard.
const v1Golden = `{
  "telemetry_dir": "<DIR>",
  "summary": {
    "total_requests": 20,
    "avg_ttfb_ms": 57.5,
    "p50_ttfb_ms": 57.5,
    "p95_ttfb_ms": 100.25,
    "p99_ttfb_ms": 104.05,
    "error_count": 3,
    "error_rate": 15,
    "active_workers": 2
  },
  "top_routes": [
    {
      "route": "/a",
      "request_count": 13,
      "avg_ttfb_ms": 58.84615384615385,
      "p95_ttfb_ms": 98.99999999999999,
      "error_count": 2
    },
    {
      "route": "/b",
      "request_count": 7,
      "avg_ttfb_ms": 55,
      "p95_ttfb_ms": 95.49999999999999,
      "error_count": 1
    }
  ],
  "worker_breakdown": [
    {
      "worker_port": 3000,
      "worker_id": "worker-3000",
      "request_count": 10,
      "avg_ttfb_ms": 55,
      "p95_ttfb_ms": 95.49999999999999,
      "error_count": 2
    },
    {
      "worker_port": 3001,
      "worker_id": "worker-3001",
      "request_count": 10,
      "avg_ttfb_ms": 60,
      "p95_ttfb_ms": 100.49999999999999,
      "error_count": 1
    }
  ]
}
`

func envOf(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestCLIV1JSONUnchanged(t *testing.T) {
	dir := t.TempDir()
	writeFixtureShard(t, dir)
	var out bytes.Buffer
	if err := run(context.Background(), []string{"--telemetry-dir", dir}, envOf(nil), &out); err != nil {
		t.Fatal(err)
	}
	got := strings.ReplaceAll(out.String(), dir, "<DIR>")
	if got != v1Golden {
		t.Fatalf("V1 output changed:\n%s", got)
	}
	// --dir alias and CMS_DATA_DIR resolution produce the same document
	out.Reset()
	if err := run(context.Background(), []string{"--dir", dir}, envOf(nil), &out); err != nil {
		t.Fatal(err)
	}
	if strings.ReplaceAll(out.String(), dir, "<DIR>") != v1Golden {
		t.Fatal("--dir differs")
	}
	data := t.TempDir()
	if err := os.Rename(dir, filepath.Join(data, "telemetry")); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := run(context.Background(), []string{}, envOf(map[string]string{"CMS_DATA_DIR": data}), &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"total_requests": 20`) {
		t.Fatal("CMS_DATA_DIR not honored")
	}
}

func TestCLIV1LimitValidation(t *testing.T) {
	var out bytes.Buffer
	err := run(context.Background(), []string{"--top-routes-limit", "0"}, envOf(nil), &out)
	if err == nil || !strings.Contains(err.Error(), "--top-routes-limit must be between 1 and 1000") {
		t.Fatalf("%v", err)
	}
}

func isConfigError(err error) bool {
	var ce *configError
	return errors.As(err, &ce)
}

func TestCLIServeConfigErrorsExit65(t *testing.T) {
	data := t.TempDir()
	base := map[string]string{"CMS_DATA_DIR": data, "GATEWAY_HMAC_SECRET": "fake-secret-for-tests-only-0123456789"}
	with := func(k, v string) map[string]string {
		m := map[string]string{}
		for a, b := range base {
			m[a] = b
		}
		m[k] = v
		return m
	}
	cases := map[string]struct {
		args []string
		env  map[string]string
	}{
		"no secret":      {[]string{"--serve", "--listen", "127.0.0.1:0"}, map[string]string{"CMS_DATA_DIR": data}},
		"bad node id":    {[]string{"--serve", "--listen", "127.0.0.1:4010"}, with("ANALYTICS_NODE_ID", "bad.node")},
		"bad mode":       {[]string{"--serve"}, with("ANALYTICS_MODE", "cron")},
		"bad listen":     {[]string{"--serve", "--listen", "nonsense"}, base},
		"port zero":      {[]string{"--serve", "--listen", "127.0.0.1:0"}, base},
		"port too large": {[]string{"--serve", "--listen", "127.0.0.1:70000"}, base},
		"env bad listen": {[]string{"--serve"}, with("ANALYTICS_BIND_ADDR", "x")},
	}
	for name, tc := range cases {
		var out bytes.Buffer
		err := run(context.Background(), tc.args, envOf(tc.env), &out)
		if !isConfigError(err) {
			t.Fatalf("%s: expected config error, got %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(data, "telemetry")); err == nil {
		t.Fatal("telemetry dir created despite config errors")
	}
}

func TestCLISanitizeHostname(t *testing.T) {
	for in, want := range map[string]string{
		"web-1.example.com": "web-1-example-com", "": "node", "...": "node", "_x": "x",
		strings.Repeat("a", 50): strings.Repeat("a", 32),
	} {
		if got := sanitizeHostname(in); got != want {
			t.Fatalf("%q: got %q want %q", in, got, want)
		}
	}
}

func signReq(secret, method, path string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(method + "\n" + path + "\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

func TestCLIServeEndToEndAndGracefulShutdown(t *testing.T) {
	const secret = "fake-secret-for-tests-only-0123456789"
	data := t.TempDir()
	tdir := filepath.Join(data, "telemetry")
	// two fake old shards: the final prune must remove the older one only
	if err := os.MkdirAll(tdir, 0o750); err != nil {
		t.Fatal(err)
	}
	oldA := filepath.Join(tdir, "events-20200101-00-old-000001.parquet")
	oldB := filepath.Join(tdir, "events-20200101-01-old-000001.parquet")
	for _, p := range []string{oldA, oldB} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var errOut bytes.Buffer
	stderr = &errOut
	addrc := make(chan string, 1)
	serveReady = func(a string) { addrc <- a }
	t.Cleanup(func() { stderr = os.Stderr; serveReady = nil })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	env := envOf(map[string]string{"CMS_DATA_DIR": data, "INTERNAL_HMAC_SECRET": secret, "ANALYTICS_NODE_ID": "t1"})
	// real run on an ephemeral port through the daemon entry point
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	free := ln.Addr().String()
	_ = ln.Close()
	go func() { done <- run(ctx, []string{"--serve", "--listen", free}, env, new(bytes.Buffer)) }()
	var addr string
	select {
	case addr = <-addrc:
	case err := <-done:
		t.Fatalf("serve exited early: %v", err)
	case <-time.After(20 * time.Second):
		t.Fatal("daemon did not start")
	}
	if st, err := os.Stat(tdir); err != nil || st.Mode().Perm()&0o007 != 0 {
		t.Fatalf("telemetry dir mode: %v %v", st, err)
	}

	// healthcheck through run
	if err := run(context.Background(), []string{"--healthcheck", "--listen", addr}, envOf(nil), new(bytes.Buffer)); err != nil {
		t.Fatalf("healthcheck: %v", err)
	}

	body := []byte(`{"events":[{"timestamp":"` + time.Now().UTC().Format(time.RFC3339Nano) + `","route":"/e2e","ttfb_ms":3,"status":200,"worker_port":0,"cache_status":"MISS"}]}`)
	req, _ := http.NewRequest("POST", "http://"+addr+"/internal/telemetry/ingest", bytes.NewReader(body))
	req.Header.Set("X-Gateway-HMAC", signReq(secret, "POST", "/internal/telemetry/ingest", body))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 202 {
		t.Fatalf("ingest: %v", err)
	}
	resp.Body.Close()

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("shutdown error: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("daemon did not stop")
	}
	if _, err := http.Get("http://" + addr + "/health"); err == nil {
		t.Fatal("server still accepting")
	}
	entries, _ := filepath.Glob(filepath.Join(tdir, "events-*-t1-*.parquet"))
	if len(entries) != 1 {
		t.Fatalf("expected the shutdown flush to write one shard, got %v", entries)
	}
	if _, err := os.Stat(oldA); !os.IsNotExist(err) {
		t.Fatal("final prune did not remove the expired shard")
	}
	if strings.Contains(errOut.String(), secret) {
		t.Fatal("secret in log output")
	}
}

func TestCLIHealthcheck(t *testing.T) {
	status := http.StatusOK
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" {
			w.WriteHeader(404)
			return
		}
		w.WriteHeader(status)
	}))
	defer ts.Close()
	addr := strings.TrimPrefix(ts.URL, "http://")
	do := func(args []string, env map[string]string) error {
		return run(context.Background(), args, envOf(env), new(bytes.Buffer))
	}
	if err := do([]string{"--healthcheck", "--listen", addr}, nil); err != nil {
		t.Fatal(err)
	}
	if err := do([]string{"--healthcheck"}, map[string]string{"ANALYTICS_BIND_ADDR": addr}); err != nil {
		t.Fatalf("env addr: %v", err)
	}
	status = http.StatusServiceUnavailable
	if err := do([]string{"--healthcheck", "--listen", addr}, nil); err == nil || isConfigError(err) {
		t.Fatalf("503 must fail with exit 1, got %v", err)
	}
	ts.Close()
	if err := do([]string{"--healthcheck", "--listen", addr}, nil); err == nil || strings.Contains(err.Error(), addr) {
		t.Fatalf("closed server: %v", err)
	}
	// wildcard host is probed on 127.0.0.1
	ts2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	defer ts2.Close()
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(ts2.URL, "http://"))
	for _, host := range []string{"0.0.0.0", "[::]", ""} {
		if err := do([]string{"--healthcheck", "--listen", host + ":" + port}, nil); err != nil {
			t.Fatalf("wildcard %q: %v", host, err)
		}
	}
	if err := do([]string{"--healthcheck", "--listen", "garbage"}, nil); err == nil {
		t.Fatal("garbage address accepted")
	}
}
