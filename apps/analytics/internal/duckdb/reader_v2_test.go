package duckdb

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func v2Events(n int, route string, status int, port int, cache, slug string, ttfb float64) []TelemetryEvent {
	out := make([]TelemetryEvent, 0, n)
	for i := 0; i < n; i++ {
		e := ev(route, status, port, cache)
		e.TTFBMs = ttfb
		e.CollectionSlug = slug
		out = append(out, e)
	}
	return out
}

func writeV2(t *testing.T, root string, events ...[]TelemetryEvent) {
	t.Helper()
	w, err := NewParquetWriter(writerCfg(root))
	if err != nil {
		t.Fatal(err)
	}
	for _, batch := range events {
		for _, e := range batch {
			if !w.Enqueue(e) {
				t.Fatalf("enqueue rejected %+v", e)
			}
		}
	}
	if err := w.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestReaderV1OnlyLayerInference(t *testing.T) {
	root := t.TempDir()
	writeShard(t, root, "v1.parquet", sampleRows)
	r := newReader(t, root)
	ctx := context.Background()
	layers, err := r.GetLayerBreakdown(ctx, "*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	if len(layers) != 2 || layers[0].Layer != LayerL1Cache || layers[0].RequestCount != 2 ||
		layers[1].Layer != LayerNextSSRPool || layers[1].RequestCount != 2 {
		t.Fatalf("layers = %+v", layers)
	}
	if layers[0].Percentage != 50 || layers[0].Collections == nil || len(layers[0].Collections) != 0 {
		t.Fatalf("layer0 = %+v", layers[0])
	}
	f, err := r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{Layer: LayerL1Cache})
	if err != nil || f.TotalRequests != 2 {
		t.Fatalf("layer filter = %+v err %v", f, err)
	}
	f, err = r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{CollectionSlug: "jobs"})
	if err != nil || f.TotalRequests != 0 {
		t.Fatalf("slug filter on V1 = %+v err %v", f, err)
	}
}

func TestReaderV2OnlyAndMixedShards(t *testing.T) {
	root := t.TempDir()
	writeV2(t, root,
		v2Events(3, "/home", 200, 0, "L1_HIT", "", 10),
		v2Events(2, "/blog", 200, 0, "L2_HIT", "jobs", 20),
		v2Events(1, "/api/live-slots", 200, 3010, "LIVESLOT_EDGE", "jobs", 30),
	)
	r := newReader(t, root)
	ctx := context.Background()
	s, err := r.GetSummaryMetrics(ctx, "*.parquet")
	if err != nil || s.TotalRequests != 6 {
		t.Fatalf("v2 summary = %+v err %v", s, err)
	}
	// Add a V1 shard and read both together.
	writeShard(t, root, "legacy.parquet", sampleRows)
	s, err = r.GetSummaryMetrics(ctx, "*.parquet")
	if err != nil || s.TotalRequests != 10 {
		t.Fatalf("mixed summary = %+v err %v", s, err)
	}
	layers, err := r.GetLayerBreakdown(ctx, "*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	var order []string
	for _, l := range layers {
		got[l.Layer] = l.RequestCount
		order = append(order, l.Layer)
	}
	if strings.Join(order, ",") != "L1_CACHE,L2_CACHE,LIVESLOT_EDGE,NEXT_SSR_POOL" ||
		got[LayerL1Cache] != 5 || got[LayerL2Cache] != 2 || got[LayerLiveSlotEdge] != 1 || got[LayerNextSSRPool] != 2 {
		t.Fatalf("layers = %+v", layers)
	}
	var sum float64
	for _, l := range layers {
		sum += l.Percentage
	}
	if sum < 99.999 || sum > 100.001 {
		t.Fatalf("percentages sum %v", sum)
	}
	if c := layers[1].Collections; len(c) != 1 || c[0].CollectionSlug != "jobs" || c[0].RequestCount != 2 {
		t.Fatalf("l2 collections = %+v", layers[1].Collections)
	}
	f, err := r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{CollectionSlug: "jobs"})
	if err != nil || f.TotalRequests != 3 {
		t.Fatalf("slug filter = %+v err %v", f, err)
	}
	f, err = r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{Layer: LayerL2Cache, CollectionSlug: "jobs"})
	if err != nil || f.TotalRequests != 2 {
		t.Fatalf("layer+slug filter = %+v err %v", f, err)
	}
	f, err = r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{Since: time.Date(2026, 11, 23, 14, 2, 0, 0, time.UTC)})
	if err != nil || f.TotalRequests != 6+2 {
		t.Fatalf("since filter = %+v err %v", f, err)
	}
	f, err = r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{RoutePrefix: "/api"})
	if err != nil || f.TotalRequests != 1 {
		t.Fatalf("prefix filter = %+v err %v", f, err)
	}
}

func TestReaderLiveSlotMaxCount(t *testing.T) {
	root := t.TempDir()
	a := v2Events(1, "/api/live-slots", 200, 3010, "LIVESLOT_EDGE", "jobs", 10)
	b := v2Events(1, "/api/live-slots", 200, 3010, "LIVESLOT_EDGE", "jobs", 30)
	n3, n9 := 3, 9
	a[0].LiveSlotCount = &n3
	b[0].LiveSlotCount = &n9
	writeV2(t, root, a, b)
	layers, err := newReader(t, root).GetLayerBreakdown(context.Background(), "*.parquet")
	if err != nil || len(layers) != 1 || len(layers[0].Collections) != 1 {
		t.Fatalf("layers = %+v err %v", layers, err)
	}
	c := layers[0].Collections[0]
	if c.LiveSlotCount != 9 || c.AvgTTFBMs != 20 || c.RequestCount != 2 {
		t.Fatalf("collection = %+v", c)
	}
}

func TestReaderPercentilesKnownDistribution(t *testing.T) {
	root := t.TempDir()
	var rows []string
	for i := 1; i <= 100; i++ {
		rows = append(rows, fmt.Sprintf("(1, TIMESTAMP '2026-11-23 14:00:00', '/a', %d.0, 200, 3001, 'HIT', false)", i))
	}
	writeShard(t, root, "d.parquet", strings.Join(rows, ","))
	s, err := newReader(t, root).GetSummaryMetrics(context.Background(), "*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	near := func(got, want float64) bool { return got > want-1e-6 && got < want+1e-6 }
	if !near(s.P50TTFBMs, 50.5) || !near(s.P95TTFBMs, 95.05) || !near(s.P99TTFBMs, 99.01) {
		t.Fatalf("percentiles = %+v", s)
	}
}

func TestReaderErrorSpikes(t *testing.T) {
	root := t.TempDir()
	writeV2(t, root,
		v2Events(3, "/missing", 404, 0, "L1_HIT", "", 5),
		v2Events(1, "/missing", 404, 0, "MISS", "", 5),
		v2Events(2, "/boom", 500, 3001, "MISS", "", 5),
		v2Events(2, "/aaa", 503, 3002, "MISS", "", 5),
		v2Events(5, "/ok", 200, 3001, "MISS", "", 5),
		v2Events(1, "/redir", 399, 3001, "MISS", "", 5),
	)
	r := newReader(t, root)
	ctx := context.Background()
	errs, err := r.GetErrorSpikes(ctx, "*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	if len(errs) != 4 {
		t.Fatalf("errs = %+v", errs)
	}
	want := []struct {
		route  string
		status int32
		layer  string
		n      int64
	}{
		{"/missing", 404, LayerL1Cache, 3},
		{"/aaa", 503, LayerNextSSRPool, 2},
		{"/boom", 500, LayerNextSSRPool, 2},
		{"/missing", 404, LayerNextSSRPool, 1},
	}
	for i, w := range want {
		g := errs[i]
		if g.Route != w.route || g.Status != w.status || g.Layer != w.layer || g.ErrorCount != w.n {
			t.Fatalf("errs[%d] = %+v want %+v", i, g, w)
		}
	}
	if errs[0].LastSeen != "2026-11-23T14:30:00Z" || errs[1].WorkerPort != 3002 {
		t.Fatalf("errs = %+v", errs)
	}
	lim, err := r.GetErrorSpikes(ctx, "*.parquet", QueryFilter{Limit: 2})
	if err != nil || len(lim) != 2 {
		t.Fatalf("limit = %+v err %v", lim, err)
	}
	flt, err := r.GetErrorSpikes(ctx, "*.parquet", QueryFilter{Layer: LayerNextSSRPool, RoutePrefix: "/b"})
	if err != nil || len(flt) != 1 || flt[0].Route != "/boom" {
		t.Fatalf("filtered = %+v err %v", flt, err)
	}
	if _, err := r.GetErrorSpikes(ctx, "*.parquet", QueryFilter{Limit: -1}); err == nil {
		t.Fatal("negative limit must fail")
	}
	capped, err := r.GetErrorSpikes(ctx, "*.parquet", QueryFilter{Limit: 100000})
	if err != nil || len(capped) != 4 {
		t.Fatalf("capped = %+v err %v", capped, err)
	}
}

func TestReaderEmptyAndMissingDirNonNil(t *testing.T) {
	ctx := context.Background()
	for _, root := range []string{t.TempDir(), filepath.Join(t.TempDir(), "nope")} {
		r := newReader(t, root)
		l, err := r.GetLayerBreakdown(ctx, "*.parquet")
		if err != nil || l == nil || len(l) != 0 {
			t.Fatalf("layers = %#v err %v", l, err)
		}
		e, err := r.GetErrorSpikes(ctx, "*.parquet")
		if err != nil || e == nil || len(e) != 0 {
			t.Fatalf("errors = %#v err %v", e, err)
		}
		s, err := r.GetSummaryMetrics(ctx, "*.parquet")
		if err != nil || *s != (SummaryMetrics{}) {
			t.Fatalf("summary = %+v err %v", s, err)
		}
	}
}

func TestReaderTmpShardsIgnoredV2(t *testing.T) {
	root := t.TempDir()
	writeV2(t, root, v2Events(2, "/a", 200, 0, "L1_HIT", "", 1))
	if err := os.WriteFile(filepath.Join(root, "events-x.parquet.tmp"), []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	l, err := newReader(t, root).GetLayerBreakdown(context.Background(), "*")
	if err != nil || len(l) != 1 || l[0].RequestCount != 2 {
		t.Fatalf("layers = %+v err %v", l, err)
	}
}

func TestReaderInjectionStaysData(t *testing.T) {
	root := t.TempDir()
	writeV2(t, root, v2Events(2, "/a", 404, 0, "L1_HIT", "jobs", 1))
	r := newReader(t, root)
	ctx := context.Background()
	bad := "x'; DROP TABLE t; --"
	f := QueryFilter{RoutePrefix: bad, CollectionSlug: bad}
	s, err := r.GetSummaryMetrics(ctx, "*.parquet", f)
	if err != nil || s.TotalRequests != 0 {
		t.Fatalf("summary = %+v err %v", s, err)
	}
	l, err := r.GetLayerBreakdown(ctx, "*.parquet", f)
	if err != nil || len(l) != 0 {
		t.Fatalf("layers = %+v err %v", l, err)
	}
	e, err := r.GetErrorSpikes(ctx, "*.parquet", f)
	if err != nil || len(e) != 0 {
		t.Fatalf("errors = %+v err %v", e, err)
	}
	if s, err := r.GetSummaryMetrics(ctx, "*.parquet"); err != nil || s.TotalRequests != 2 {
		t.Fatalf("data changed: %+v err %v", s, err)
	}
	if _, err := r.GetLayerBreakdown(ctx, "*.parquet", QueryFilter{Layer: bad}); err == nil {
		t.Fatal("invalid layer must be rejected")
	}
}

func TestReaderIgnoresLockedCmsDB(t *testing.T) {
	data := t.TempDir()
	cms := filepath.Join(data, "cms.db")
	if err := os.WriteFile(cms, []byte("not touched"), 0o600); err != nil {
		t.Fatal(err)
	}
	fh, err := os.OpenFile(cms, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer fh.Close()
	if err := syscall.Flock(int(fh.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(cms)

	root := filepath.Join(data, "telemetry")
	if err := os.MkdirAll(root, 0o750); err != nil {
		t.Fatal(err)
	}
	writeV2(t, root, v2Events(3, "/a", 500, 0, "L1_HIT", "", 1))
	r := newReader(t, root)
	ctx := context.Background()
	if s, err := r.GetSummaryMetrics(ctx, "*.parquet"); err != nil || s.TotalRequests != 3 {
		t.Fatalf("summary = %+v err %v", s, err)
	}
	if _, err := r.GetLayerBreakdown(ctx, "*.parquet"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.GetErrorSpikes(ctx, "*.parquet"); err != nil {
		t.Fatal(err)
	}

	after, _ := os.Stat(cms)
	b, _ := os.ReadFile(cms)
	if !after.ModTime().Equal(before.ModTime()) || string(b) != "not touched" {
		t.Fatal("cms.db was modified")
	}
	// The holder still holds the exclusive lock: a second non-blocking lock fails.
	other, err := os.OpenFile(cms, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := syscall.Flock(int(other.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
		t.Fatal("lock holder lost its lock")
	}
}
