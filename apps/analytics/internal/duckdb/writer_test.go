package duckdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

var shardNameRe = regexp.MustCompile(`^events-\d{8}-\d{2}-[A-Za-z0-9][A-Za-z0-9_-]*-\d{6,}\.parquet$`)

var fixedNow = time.Date(2026, 11, 23, 14, 30, 0, 0, time.UTC)

func writerCfg(root string) WriterConfig {
	return WriterConfig{
		TelemetryRoot: root,
		NodeID:        "node1",
		FlushInterval: time.Hour,
		Now:           func() time.Time { return fixedNow },
	}
}

func newTestWriter(t *testing.T, cfg WriterConfig) *ParquetWriter {
	t.Helper()
	w, err := NewParquetWriter(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close(context.Background()) })
	return w
}

func listDir(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names
}

func shards(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	for _, n := range listDir(t, dir) {
		if strings.HasSuffix(n, ".parquet") {
			out = append(out, n)
		}
	}
	return out
}

func queryOne(t *testing.T, q string, args ...any) any {
	t.Helper()
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var v any
	if err := db.QueryRow(q, args...).Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func ev(route string, status int, port int, cache string) TelemetryEvent {
	return TelemetryEvent{
		Timestamp:   fixedNow,
		Route:       route,
		TTFBMs:      12.5,
		Status:      status,
		WorkerPort:  port,
		CacheStatus: cache,
	}
}

func TestWriterFlushesThreeLayersToValidShard(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))

	slots := 7
	l1 := ev("/home", 200, 0, "L1_HIT")
	l2 := ev("/blog", 200, 0, "L2_HIT")
	l2.CollectionSlug = "jobs"
	l2.Layer = LayerL2Cache
	l3a := ev("/api/live-slots", 200, 3010, "LIVESLOT_EDGE")
	l3a.LiveSlotCount = &slots
	l3a.WorkerID = "worker-3010"
	l3a.CMSMode = "studio"
	l3a.TraceID = "0123456789abcdef0123456789abcdef"
	l3b := ev("/ssr", 500, 3013, "MISS")
	for _, e := range []TelemetryEvent{l1, l2, l3a, l3b} {
		if !w.Enqueue(e) {
			t.Fatalf("enqueue rejected %+v", e)
		}
	}
	if err := w.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}

	names := listDir(t, root)
	if len(names) != 1 || !shardNameRe.MatchString(names[0]) {
		t.Fatalf("unexpected dir contents: %v", names)
	}
	if names[0] != "events-20261123-14-node1-000001.parquet" {
		t.Fatalf("name = %s", names[0])
	}
	p := filepath.Join(root, names[0])

	if got := queryOne(t, `SELECT COUNT(*) FROM read_parquet(?)`, p); got.(int64) != 4 {
		t.Fatalf("count = %v", got)
	}
	if got := queryOne(t, `SELECT DISTINCT compression FROM parquet_metadata(?)`, p); !strings.EqualFold(fmt.Sprint(got), "ZSTD") {
		t.Fatalf("codec = %v", got)
	}
	cols := queryOne(t, `SELECT string_agg(column_name || ':' || column_type, ',' ORDER BY cid) FROM (SELECT row_number() OVER () AS cid, * FROM (DESCRIBE SELECT * FROM read_parquet(?)))`, p)
	want := "schema_version:INTEGER,timestamp:TIMESTAMP,route:VARCHAR,ttfb_ms:DOUBLE,status:INTEGER,worker_port:INTEGER,cache_status:VARCHAR,is_rsc:BOOLEAN,layer:VARCHAR,worker_id:VARCHAR,collection_slug:VARCHAR,live_slot_count:INTEGER,cms_mode:VARCHAR,trace_id:VARCHAR"
	if cols != want {
		t.Fatalf("columns = %v", cols)
	}
	if got := queryOne(t, `SELECT string_agg(DISTINCT layer, ',' ORDER BY layer) FROM read_parquet(?)`, p); got != "L1_CACHE,L2_CACHE,LIVESLOT_EDGE,NEXT_SSR_POOL" {
		t.Fatalf("layers = %v", got)
	}
	if got := queryOne(t, `SELECT collection_slug FROM read_parquet(?) WHERE route = '/blog'`, p); got != "jobs" {
		t.Fatalf("slug = %v", got)
	}
	if got := queryOne(t, `SELECT string_agg(CAST(worker_port AS VARCHAR), ',' ORDER BY worker_port) FROM read_parquet(?) WHERE worker_port > 0`, p); got != "3010,3013" {
		t.Fatalf("ports = %v", got)
	}
	if got := queryOne(t, `SELECT live_slot_count FROM read_parquet(?) WHERE worker_port = 3010`, p); got.(int32) != 7 {
		t.Fatalf("slots = %v", got)
	}
	if got := queryOne(t, `SELECT COUNT(*) FROM read_parquet(?) WHERE worker_id IS NULL AND cms_mode IS NULL AND trace_id IS NULL`, p); got.(int64) != 3 {
		t.Fatalf("null optionals = %v", got)
	}
	if got := queryOne(t, `SELECT CAST("timestamp" AS VARCHAR) FROM read_parquet(?) LIMIT 1`, p); got != "2026-11-23 14:30:00" {
		t.Fatalf("timestamp = %v", got)
	}
	if w.WrittenTotal() != 4 || w.ShardsWritten() != 1 || w.DroppedTotal() != 0 {
		t.Fatalf("counters written=%d shards=%d dropped=%d", w.WrittenTotal(), w.ShardsWritten(), w.DroppedTotal())
	}
	if n, err := w.ShardCount(); err != nil || n != 1 {
		t.Fatalf("ShardCount = %d, %v", n, err)
	}
}

func TestWriterScrubsPIIAndInfersLayer(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))
	if !w.Enqueue(ev("/blog?token=secret123&page=2#frag", 200, 0, "HIT")) {
		t.Fatal("enqueue rejected")
	}
	if err := w.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(root, shards(t, root)[0])
	if got := queryOne(t, `SELECT route FROM read_parquet(?)`, p); got != "/blog?token=[REDACTED]&page=2" {
		t.Fatalf("route = %v", got)
	}
	if got := queryOne(t, `SELECT layer FROM read_parquet(?)`, p); got != LayerL1Cache {
		t.Fatalf("layer = %v", got)
	}
	if got := queryOne(t, `SELECT schema_version FROM read_parquet(?)`, p); got.(int32) != 2 {
		t.Fatalf("schema_version = %v", got)
	}
}

func TestWriterDropsInvalidEvents(t *testing.T) {
	w := newTestWriter(t, writerCfg(t.TempDir()))
	bad := []TelemetryEvent{
		{},
		ev("no-slash", 200, 0, "HIT"),
		ev("/a", 99, 0, "HIT"),
		ev("/a", 600, 0, "HIT"),
		ev("/a", 200, 70000, "HIT"),
		ev("/a", 200, -1, "HIT"),
		ev("/a", 200, 0, ""),
		ev("/a", 200, 0, "bad status"),
		ev("/a/../b", 200, 0, "HIT"),
	}
	neg := ev("/a", 200, 0, "HIT")
	neg.TTFBMs = -1
	bad = append(bad, neg)
	lay := ev("/a", 200, 0, "HIT")
	lay.Layer = "L9"
	bad = append(bad, lay)
	slug := ev("/a", 200, 0, "HIT")
	slug.CollectionSlug = "Bad Slug"
	bad = append(bad, slug)
	for i, e := range bad {
		if w.Enqueue(e) {
			t.Fatalf("case %d accepted: %+v", i, e)
		}
	}
	if w.DroppedTotal() != int64(len(bad)) {
		t.Fatalf("dropped = %d want %d", w.DroppedTotal(), len(bad))
	}
}

func TestWriterEnqueueFullQueueReturnsFalseAtOnce(t *testing.T) {
	cfg := writerCfg(t.TempDir())
	cfg.MaxQueueSize = 3
	w := newTestWriter(t, cfg)
	for i := 0; i < 3; i++ {
		if !w.Enqueue(ev("/a", 200, 0, "HIT")) {
			t.Fatalf("enqueue %d rejected", i)
		}
	}
	res := make(chan bool, 1)
	go func() { res <- w.Enqueue(ev("/a", 200, 0, "HIT")) }()
	select {
	case ok := <-res:
		if ok {
			t.Fatal("enqueue on full queue returned true")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("enqueue blocked on a full queue")
	}
	if w.DroppedTotal() != 1 {
		t.Fatalf("dropped = %d", w.DroppedTotal())
	}
}

func TestWriterSequenceContinuesAfterRestart(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))
	for i := 0; i < 2; i++ {
		w.Enqueue(ev("/a", 200, 0, "HIT"))
		if err := w.Flush(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	// A leftover staging file with a higher sequence also reserves its number.
	if err := os.WriteFile(filepath.Join(root, "events-20261123-14-node1-000005.parquet.tmp"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	w2 := newTestWriter(t, writerCfg(root))
	w2.Enqueue(ev("/b", 200, 0, "HIT"))
	if err := w2.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := shards(t, root)
	want := []string{
		"events-20261123-14-node1-000001.parquet",
		"events-20261123-14-node1-000002.parquet",
		"events-20261123-14-node1-000006.parquet",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("shards = %v", got)
	}
}

func TestWriterSequenceIsPerNodeAndHour(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "events-20261123-14-other-000009.parquet"), []byte("x"), 0o640); err != nil {
		t.Fatal(err)
	}
	w := newTestWriter(t, writerCfg(root))
	w.Enqueue(ev("/a", 200, 0, "HIT"))
	if err := w.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "events-20261123-14-node1-000001.parquet")); err != nil {
		t.Fatal(err)
	}
}

func TestWriterEmptyFlushWritesNothing(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))
	if err := w.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if names := listDir(t, root); len(names) != 0 {
		t.Fatalf("files = %v", names)
	}
	if w.ShardsWritten() != 0 {
		t.Fatalf("shards = %d", w.ShardsWritten())
	}
}

func TestWriterCloseFlushesAndIsIdempotent(t *testing.T) {
	root := t.TempDir()
	w, err := NewParquetWriter(writerCfg(root))
	if err != nil {
		t.Fatal(err)
	}
	w.Enqueue(ev("/a", 200, 0, "HIT"))
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	names := listDir(t, root)
	if len(names) != 1 || !strings.HasSuffix(names[0], ".parquet") {
		t.Fatalf("files = %v", names)
	}
	if w.Enqueue(ev("/a", 200, 0, "HIT")) {
		t.Fatal("enqueue after close accepted")
	}
}

func TestWriterBackgroundFlushOnInterval(t *testing.T) {
	root := t.TempDir()
	cfg := writerCfg(root)
	cfg.FlushInterval = 20 * time.Millisecond
	w := newTestWriter(t, cfg)
	w.Enqueue(ev("/a", 200, 0, "HIT"))
	deadline := time.After(30 * time.Second)
	for w.ShardsWritten() == 0 {
		select {
		case <-deadline:
			t.Fatal("background flush never happened")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestWriterBatchSizeTriggersFlush(t *testing.T) {
	root := t.TempDir()
	cfg := writerCfg(root)
	cfg.BatchSize = 2
	w := newTestWriter(t, cfg)
	w.Enqueue(ev("/a", 200, 0, "HIT"))
	w.Enqueue(ev("/b", 200, 0, "HIT"))
	deadline := time.After(30 * time.Second)
	for w.WrittenTotal() < 2 {
		select {
		case <-deadline:
			t.Fatal("batch flush never happened")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

type fakeExporter struct {
	mu    sync.Mutex
	paths []string
	err   error
}

func (f *fakeExporter) UploadShard(_ context.Context, p string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paths = append(f.paths, p)
	return f.err
}

func TestWriterExporterCalledOncePerShard(t *testing.T) {
	root := t.TempDir()
	exp := &fakeExporter{}
	cfg := writerCfg(root)
	cfg.R2Exporter = exp
	w := newTestWriter(t, cfg)
	for i := 0; i < 2; i++ {
		w.Enqueue(ev("/a", 200, 0, "HIT"))
		if err := w.Flush(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Flush(context.Background()); err != nil { // empty: no call
		t.Fatal(err)
	}
	exp.mu.Lock()
	defer exp.mu.Unlock()
	if len(exp.paths) != 2 {
		t.Fatalf("exports = %v", exp.paths)
	}
	for _, p := range exp.paths {
		if _, err := os.Stat(p); err != nil || !strings.HasSuffix(p, ".parquet") {
			t.Fatalf("exported path %q not a finalized shard (%v)", p, err)
		}
	}
}

func TestWriterExporterErrorIsCountedNotFatal(t *testing.T) {
	root := t.TempDir()
	cfg := writerCfg(root)
	cfg.R2Exporter = &fakeExporter{err: errors.New("boom secret-value")}
	w := newTestWriter(t, cfg)
	w.Enqueue(ev("/a", 200, 0, "HIT"))
	if err := w.Flush(context.Background()); err != nil {
		t.Fatalf("flush failed: %v", err)
	}
	if w.ExportErrors() != 1 || w.WrittenTotal() != 1 || len(shards(t, root)) != 1 {
		t.Fatalf("exportErrors=%d written=%d", w.ExportErrors(), w.WrittenTotal())
	}
}

func TestWriterRejectsBadConfig(t *testing.T) {
	root := t.TempDir()
	for _, node := range []string{"", "a.b", "-x", "a b", "a/b", "..", strings.Repeat("a", 33), "a'b"} {
		cfg := writerCfg(root)
		cfg.NodeID = node
		if w, err := NewParquetWriter(cfg); err == nil {
			_ = w.Close(context.Background())
			t.Fatalf("node id %q accepted", node)
		}
	}
	for _, r := range []string{"", "s3://bucket/x", "../x", root + "/../x", "a\x00b"} {
		cfg := writerCfg(r)
		if w, err := NewParquetWriter(cfg); err == nil {
			_ = w.Close(context.Background())
			t.Fatalf("root %q accepted", r)
		}
	}
	cfg := writerCfg(root)
	cfg.MaxQueueSize = -1
	if _, err := NewParquetWriter(cfg); err == nil {
		t.Fatal("negative queue accepted")
	}
}

func TestWriterDefaultsApplied(t *testing.T) {
	w := newTestWriter(t, WriterConfig{TelemetryRoot: t.TempDir(), NodeID: "n"})
	c := w.cfg
	if c.MaxQueueSize != 4096 || c.BatchSize != 250 || c.FlushInterval != 2*time.Second || c.RetentionDays != 30 || c.MaxDiskMB != 512 || c.Now == nil {
		t.Fatalf("defaults = %+v", c)
	}
}

func TestWriterCreatesRootAndQuotedRootPath(t *testing.T) {
	root := filepath.Join(t.TempDir(), "it's", "telemetry")
	w := newTestWriter(t, writerCfg(root))
	w.Enqueue(ev("/a", 200, 0, "HIT"))
	if err := w.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(shards(t, w.TelemetryRoot())) != 1 {
		t.Fatalf("files = %v", listDir(t, w.TelemetryRoot()))
	}
}

func TestWriterStartupCleansOldTmpOnly(t *testing.T) {
	root := t.TempDir()
	old := filepath.Join(root, "events-20261123-10-node1-000001.parquet.tmp")
	fresh := filepath.Join(root, "events-20261123-14-node1-000002.parquet.tmp")
	foreign := filepath.Join(root, "notes.tmp")
	for _, p := range []string{old, fresh, foreign} {
		if err := os.WriteFile(p, []byte("x"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-2 * time.Hour)
	for _, p := range []string{old, foreign} {
		if err := os.Chtimes(p, past, past); err != nil {
			t.Fatal(err)
		}
	}
	cfg := writerCfg(root)
	cfg.Now = time.Now
	newTestWriter(t, cfg)
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatalf("old tmp survived: %v", err)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("fresh tmp removed: %v", err)
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatalf("foreign file removed: %v", err)
	}
}

func touch(t *testing.T, path string, size int, mod time.Time) {
	t.Helper()
	if err := os.WriteFile(path, make([]byte, size), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mod, mod); err != nil {
		t.Fatal(err)
	}
}

func TestWriterPruneByAge(t *testing.T) {
	root := t.TempDir()
	cfg := writerCfg(root)
	cfg.RetentionDays = 30
	w := newTestWriter(t, cfg)

	touch(t, filepath.Join(root, "events-20260101-00-node1-000001.parquet"), 100, fixedNow) // old (by name)
	touch(t, filepath.Join(root, "events-20260102-05.parquet"), 100, fixedNow)              // old V1 name
	touch(t, filepath.Join(root, "events-20261120-00-node1-000001.parquet"), 100, fixedNow) // recent
	touch(t, filepath.Join(root, "events-20261123-14-node1-000003.parquet"), 100, fixedNow) // newest
	touch(t, filepath.Join(root, "events-20260101-00-node1-000002.parquet.tmp"), 100, fixedNow)
	touch(t, filepath.Join(root, "foreign-20200101.parquet"), 100, fixedNow)
	touch(t, filepath.Join(root, "cms.db"), 100, fixedNow)

	res, err := w.Prune(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if res.DeletedFiles != 2 || res.FreedBytes != 200 {
		t.Fatalf("result = %+v", res)
	}
	got := strings.Join(listDir(t, root), ",")
	want := "cms.db,events-20260101-00-node1-000002.parquet.tmp,events-20261120-00-node1-000001.parquet,events-20261123-14-node1-000003.parquet,foreign-20200101.parquet"
	if got != want {
		t.Fatalf("files = %s", got)
	}
}

func TestWriterPruneKeepsNewestShardEvenWhenExpired(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))
	touch(t, filepath.Join(root, "events-20250101-00-node1-000001.parquet"), 100, fixedNow)
	touch(t, filepath.Join(root, "events-20250101-01-node1-000001.parquet"), 100, fixedNow)
	res, err := w.Prune(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if res.DeletedFiles != 1 {
		t.Fatalf("result = %+v", res)
	}
	if got := shards(t, root); len(got) != 1 || got[0] != "events-20250101-01-node1-000001.parquet" {
		t.Fatalf("shards = %v", got)
	}
}

func TestWriterPruneByQuota(t *testing.T) {
	root := t.TempDir()
	cfg := writerCfg(root)
	cfg.MaxDiskMB = 1
	w := newTestWriter(t, cfg)
	const mb = 1 << 20
	touch(t, filepath.Join(root, "events-20261123-10-node1-000001.parquet"), mb/2, fixedNow)
	touch(t, filepath.Join(root, "events-20261123-11-node1-000001.parquet"), mb/2, fixedNow)
	touch(t, filepath.Join(root, "events-20261123-12-node1-000001.parquet"), mb/2, fixedNow)
	touch(t, filepath.Join(root, "events-20261123-13-node1-000001.parquet"), mb/2, fixedNow)
	touch(t, filepath.Join(root, "events-20261123-09-node1-000001.parquet.tmp"), mb, fixedNow)
	touch(t, filepath.Join(root, "other.parquet"), mb, fixedNow)

	res, err := w.Prune(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if res.DeletedFiles != 2 || res.FreedBytes != mb {
		t.Fatalf("result = %+v", res)
	}
	if res.RemainingMB != 1 {
		t.Fatalf("remaining = %d", res.RemainingMB)
	}
	got := strings.Join(shards(t, root), ",")
	if got != "events-20261123-12-node1-000001.parquet,events-20261123-13-node1-000001.parquet,other.parquet" {
		t.Fatalf("shards = %s", got)
	}
	if _, err := os.Stat(filepath.Join(root, "events-20261123-09-node1-000001.parquet.tmp")); err != nil {
		t.Fatal("tmp deleted")
	}
}

func TestWriterPruneQuotaNeverDeletesLastShard(t *testing.T) {
	root := t.TempDir()
	cfg := writerCfg(root)
	cfg.MaxDiskMB = 1
	w := newTestWriter(t, cfg)
	touch(t, filepath.Join(root, "events-20261123-13-node1-000001.parquet"), 3<<20, fixedNow)
	res, err := w.Prune(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if res.DeletedFiles != 0 || res.RemainingMB != 3 {
		t.Fatalf("result = %+v", res)
	}
}

func TestWriterPruneEmptyDir(t *testing.T) {
	w := newTestWriter(t, writerCfg(t.TempDir()))
	res, err := w.Prune(context.Background())
	if err != nil || res != (PruneResult{}) {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

func TestWriterEnvLoaders(t *testing.T) {
	t.Setenv("TELEMETRY_RETENTION_DAYS", "")
	t.Setenv("TELEMETRY_MAX_DISK_MB", "")
	if LoadRetentionDaysFromEnv() != 30 || LoadMaxDiskMBFromEnv() != 512 {
		t.Fatal("defaults wrong")
	}
	for val, want := range map[string]int{"1": 1, "90": 90, "3650": 3650, "0": 30, "3651": 30, "-1": 30, "abc": 30, "1.5": 30, " 7 ": 30, "99999999999999999999": 30} {
		t.Setenv("TELEMETRY_RETENTION_DAYS", val)
		if got := LoadRetentionDaysFromEnv(); got != want {
			t.Errorf("retention %q = %d want %d", val, got, want)
		}
	}
	for val, want := range map[string]int64{"16": 16, "1024": 1024, "1048576": 1048576, "15": 512, "1048577": 512, "0": 512, "x": 512, "-3": 512} {
		t.Setenv("TELEMETRY_MAX_DISK_MB", val)
		if got := LoadMaxDiskMBFromEnv(); got != want {
			t.Errorf("max disk %q = %d want %d", val, got, want)
		}
	}
}

func TestWriterScrubTelemetryRoute(t *testing.T) {
	cases := map[string]string{
		"/blog?token=secret123&page=2":  "/blog?token=[REDACTED]&page=2",
		"/a?API_KEY=x&q=1":              "/a?API_KEY=[REDACTED]&q=1",
		"/a?%74oken=x":                  "/a?%74oken=[REDACTED]",
		"/a#frag":                       "/a",
		"/a?":                           "/a",
		"/a?token":                      "/a?token=[REDACTED]",
		"/a?code=1&code=2&x=y":          "/a?code=[REDACTED]&code=[REDACTED]&x=y",
		"/a?q=1#x?token=2":              "/a?q=1",
		"/a#x?token=2":                  "/a",
		"/a?Password=p&jwt=j&session=s": "/a?Password=[REDACTED]&jwt=[REDACTED]&session=[REDACTED]",
		"/a?access_token=1&cookie=2&authorization=3&secret=4&key=5": "/a?access_token=[REDACTED]&cookie=[REDACTED]&authorization=[REDACTED]&secret=[REDACTED]&key=[REDACTED]",
		"/a?keyword=1&tokens=2":         "/a?keyword=1&tokens=2",
		"/a?q=hello%20world":            "/a?q=hello%20world",
		"/a%20b":                        "/a%20b",
		"/":                             "/",
		"//x":                           "",
		"":                              "",
		"a":                             "",
		"/a/../b":                       "",
		"/a/%2e%2e/b":                   "",
		"/a/./b":                        "",
		"/a\\b":                         "",
		"/a\x01b":                       "",
		"/a%":                           "",
		"/a%zz":                         "",
		"/a%2Fb":                        "",
		"/a%00":                         "",
		"/a?x=\x07":                     "",
		"/" + strings.Repeat("a", 2048): "",
	}
	for in, want := range cases {
		if got := ScrubTelemetryRoute(in); got != want {
			t.Errorf("ScrubTelemetryRoute(%q) = %q want %q", in, got, want)
		}
	}
}

func TestWriterInferLayerFromCacheStatus(t *testing.T) {
	cases := map[string]string{
		"HIT": LayerL1Cache, "L1_HIT": LayerL1Cache, "SWR_HIT": LayerL1Cache,
		"L2_HIT":        LayerL2Cache,
		"LIVESLOT_EDGE": LayerLiveSlotEdge, "LIVE_SLOT_HYDRATED": LayerLiveSlotEdge,
		"MISS": LayerNextSSRPool, "BYPASS": LayerNextSSRPool, "weird": LayerNextSSRPool, "hit": LayerNextSSRPool, "": LayerNextSSRPool,
	}
	for in, want := range cases {
		if got := InferLayerFromCacheStatus(in); got != want {
			t.Errorf("Infer(%q) = %q want %q", in, got, want)
		}
	}
}

func TestWriterSanitizeTelemetryEvent(t *testing.T) {
	e := ev("/a?token=x", 200, 3010, "L2_HIT")
	e.Timestamp = time.Date(2026, 1, 2, 3, 4, 5, 123456789, time.FixedZone("x", 3600))
	got, ok := SanitizeTelemetryEvent(e, fixedNow)
	if !ok {
		t.Fatal("rejected")
	}
	if got.Route != "/a?token=[REDACTED]" || got.Layer != LayerL2Cache || got.SchemaVersion != 2 {
		t.Fatalf("got %+v", got)
	}
	if got.Timestamp.Location() != time.UTC || got.Timestamp.Nanosecond() != 123456000 {
		t.Fatalf("timestamp = %v", got.Timestamp)
	}
	v1 := ev("/a", 200, 3001, "HIT")
	v1.SchemaVersion = 1
	if g, ok := SanitizeTelemetryEvent(v1, fixedNow); !ok || g.SchemaVersion != 1 {
		t.Fatalf("v1 = %+v ok=%v", g, ok)
	}
	v3 := ev("/a", 200, 0, "HIT")
	v3.SchemaVersion = 3
	if _, ok := SanitizeTelemetryEvent(v3, fixedNow); ok {
		t.Fatal("schema 3 accepted")
	}
	tr := ev("/a", 200, 0, "HIT")
	tr.TraceID = strings.Repeat("0", 32)
	if _, ok := SanitizeTelemetryEvent(tr, fixedNow); ok {
		t.Fatal("zero trace id accepted")
	}
	tr.TraceID = strings.Repeat("A", 32)
	if _, ok := SanitizeTelemetryEvent(tr, fixedNow); ok {
		t.Fatal("upper-case trace id accepted")
	}
	m := ev("/a", 200, 0, "HIT")
	m.CMSMode = "other"
	if _, ok := SanitizeTelemetryEvent(m, fixedNow); ok {
		t.Fatal("bad cms_mode accepted")
	}
	n := ev("/a", 200, 0, "HIT")
	neg := -1
	n.LiveSlotCount = &neg
	if _, ok := SanitizeTelemetryEvent(n, fixedNow); ok {
		t.Fatal("negative live_slot_count accepted")
	}
	w := ev("/a", 200, 0, "HIT")
	w.WorkerID = "bad id!"
	if _, ok := SanitizeTelemetryEvent(w, fixedNow); ok {
		t.Fatal("bad worker_id accepted")
	}
}

func TestWriterInjectionStringsStayData(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))
	route := "/x'); DROP TABLE telemetry_batch; --"
	if !w.Enqueue(ev(route, 200, 0, "HIT")) {
		t.Fatal("rejected")
	}
	if err := w.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(root, shards(t, root)[0])
	if got := queryOne(t, `SELECT route FROM read_parquet(?)`, p); got != route {
		t.Fatalf("route = %v", got)
	}
}

func TestWriterNoGoroutineLeakOnClose(t *testing.T) {
	w, err := NewParquetWriter(writerCfg(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-w.done:
	case <-time.After(10 * time.Second):
		t.Fatal("background goroutine still running after Close")
	}
}

func TestWriterConcurrentEnqueueAndFlush(t *testing.T) {
	root := t.TempDir()
	w := newTestWriter(t, writerCfg(root))
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				w.Enqueue(ev("/c", 200, 0, "HIT"))
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 3; i++ {
			_ = w.Flush(context.Background())
		}
	}()
	wg.Wait()
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if w.WrittenTotal() != 200 {
		t.Fatalf("written = %d", w.WrittenTotal())
	}
	for _, n := range listDir(t, root) {
		if strings.HasSuffix(n, ".tmp") {
			t.Fatalf("leftover %s", n)
		}
	}
}

func TestWriterScrubRouteRejectsInvalidUTF8Escapes(t *testing.T) {
	for _, in := range []string{"/a%ffb", "/%C0%AF", "/%e2%82"} {
		if got := ScrubTelemetryRoute(in); got != "" {
			t.Fatalf("ScrubTelemetryRoute(%q) = %q, want rejection", in, got)
		}
	}
	if got := ScrubTelemetryRoute("/caf%C3%A9"); got != "/caf%C3%A9" {
		t.Fatalf("valid escape changed: %q", got)
	}
	// An undecodable query key is compared raw, like the SDK.
	if got := ScrubTelemetryRoute("/p?%ff=1"); got != "/p?%ff=1" {
		t.Fatalf("invalid UTF-8 key must stay untouched, got %q", got)
	}
}

func TestWriterSanitizeRejectsEpochZeroTimestamp(t *testing.T) {
	ev := TelemetryEvent{Timestamp: time.Unix(0, 0).UTC(), Route: "/", Status: 200, CacheStatus: "HIT"}
	if _, ok := SanitizeTelemetryEvent(ev, time.Now()); ok {
		t.Fatal("epoch zero timestamp must be rejected")
	}
	ev.Timestamp = time.Unix(-5, 0).UTC()
	if _, ok := SanitizeTelemetryEvent(ev, time.Now()); ok {
		t.Fatal("negative timestamp must be rejected")
	}
}
