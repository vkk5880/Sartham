package duckdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	_ "github.com/duckdb/duckdb-go/v2" // registers the "duckdb" database/sql driver
)

const (
	maxRouteBytes    = 2048
	maxLiveSlots     = 1000000
	staleTmpAge      = time.Hour
	batchTable       = "telemetry_batch"
	redactedMarker   = "[REDACTED]"
	retentionDaysMin = 1
	retentionDaysMax = 3650
	maxDiskMBMin     = 16
	maxDiskMBMax     = 1048576
	bytesPerMiB      = 1 << 20
)

var (
	nodeIDRe     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`)
	workerIDRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`)
	slugRe       = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	traceIDRe    = regexp.MustCompile(`^[0-9a-f]{32}$`)
	pruneShardRe = regexp.MustCompile(`^events-(\d{8})-(\d{2})(?:-([A-Za-z0-9][A-Za-z0-9_-]*)-(\d+))?\.parquet$`)

	redactedKeys = map[string]struct{}{
		"token": {}, "key": {}, "secret": {}, "code": {}, "password": {}, "jwt": {},
		"session": {}, "api_key": {}, "access_token": {}, "cookie": {}, "authorization": {},
	}
)

func isControlRune(r rune) bool {
	return r <= 0x1f || (r >= 0x7f && r <= 0x9f) || r == 0x2028 || r == 0x2029
}

func hasControl(s string) bool {
	for _, r := range s {
		if isControlRune(r) {
			return true
		}
	}
	return false
}

// ScrubTelemetryRoute normalizes a raw path and redacts secret query values.
// It returns "" for an invalid route. The path rules follow the SDK
// normalizeTelemetryRoute (Unicode NFC normalization is not applied: no
// golang.org/x/text dependency is available to this module).
func ScrubTelemetryRoute(rawRoute string) string {
	if rawRoute == "" || !utf8.ValidString(rawRoute) || hasControl(rawRoute) || strings.Contains(rawRoute, "\\") {
		return ""
	}
	path, query := rawRoute, ""
	if cut := strings.IndexAny(rawRoute, "?#"); cut >= 0 {
		path = rawRoute[:cut]
		if rawRoute[cut] == '?' {
			query = rawRoute[cut+1:]
			if h := strings.IndexByte(query, '#'); h >= 0 {
				query = query[:h]
			}
		}
	}
	if path == "" || path[0] != '/' || strings.HasPrefix(path, "//") {
		return ""
	}
	for i := 0; i < len(path); i++ {
		if path[i] != '%' {
			continue
		}
		if i+2 >= len(path) || !isHex(path[i+1]) || !isHex(path[i+2]) {
			return ""
		}
	}
	for _, seg := range strings.Split(path, "/") {
		dec, err := url.PathUnescape(seg)
		if err != nil || !utf8.ValidString(dec) {
			return ""
		}
		if dec == "." || dec == ".." || hasControl(dec) || strings.ContainsAny(dec, "\\/") {
			return ""
		}
	}
	out := path
	if query != "" {
		pairs := strings.Split(query, "&")
		for i, p := range pairs {
			key := p
			if eq := strings.IndexByte(p, '='); eq >= 0 {
				key = p[:eq]
			}
			dec, err := url.PathUnescape(key)
			if err != nil || !utf8.ValidString(dec) {
				dec = key
			}
			if _, bad := redactedKeys[strings.ToLower(dec)]; bad {
				pairs[i] = key + "=" + redactedMarker
			}
		}
		out += "?" + strings.Join(pairs, "&")
	}
	if len(out) > maxRouteBytes {
		return ""
	}
	return out
}

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// InferLayerFromCacheStatus maps a cache status to a telemetry layer.
// Matching is exact and case-sensitive.
func InferLayerFromCacheStatus(cacheStatus string) string {
	switch cacheStatus {
	case "HIT", CacheStatusL1Hit, CacheStatusSWRHit:
		return LayerL1Cache
	case CacheStatusL2Hit:
		return LayerL2Cache
	case CacheStatusLiveSlotEdge, "LIVE_SLOT_HYDRATED":
		return LayerLiveSlotEdge
	default:
		return LayerNextSSRPool
	}
}

func validLayer(l string) bool {
	switch l {
	case LayerL1Cache, LayerL2Cache, LayerLiveSlotEdge, LayerNextSSRPool:
		return true
	}
	return false
}

func validCacheStatus(s string) bool {
	if s == "" || len(s) > 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

// SanitizeTelemetryEvent validates and normalizes an event: scrubs the route,
// infers the layer, defaults the schema version and converts the timestamp to
// UTC microseconds. It reports false for an invalid event. now is reserved for
// callers that need a reference clock; it does not alter the result.
func SanitizeTelemetryEvent(ev TelemetryEvent, now time.Time) (TelemetryEvent, bool) {
	_ = now
	switch ev.SchemaVersion {
	case 0:
		ev.SchemaVersion = SchemaVersionV2
	case SchemaVersionV1, SchemaVersionV2:
	default:
		return TelemetryEvent{}, false
	}
	if ev.Timestamp.IsZero() || ev.Timestamp.UnixMilli() <= 0 {
		return TelemetryEvent{}, false
	}
	ev.Timestamp = ev.Timestamp.UTC().Truncate(time.Microsecond)
	ev.Route = ScrubTelemetryRoute(ev.Route)
	if ev.Route == "" {
		return TelemetryEvent{}, false
	}
	if math.IsNaN(ev.TTFBMs) || math.IsInf(ev.TTFBMs, 0) || ev.TTFBMs < 0 {
		return TelemetryEvent{}, false
	}
	if ev.Status < 100 || ev.Status > 599 {
		return TelemetryEvent{}, false
	}
	if ev.WorkerPort < 0 || ev.WorkerPort > 65535 {
		return TelemetryEvent{}, false
	}
	if !validCacheStatus(ev.CacheStatus) {
		return TelemetryEvent{}, false
	}
	if ev.Layer == "" {
		ev.Layer = InferLayerFromCacheStatus(ev.CacheStatus)
	} else if !validLayer(ev.Layer) {
		return TelemetryEvent{}, false
	}
	if ev.WorkerID != "" && !workerIDRe.MatchString(ev.WorkerID) {
		return TelemetryEvent{}, false
	}
	if ev.CollectionSlug != "" && !slugRe.MatchString(ev.CollectionSlug) {
		return TelemetryEvent{}, false
	}
	if ev.LiveSlotCount != nil {
		v := *ev.LiveSlotCount
		if v < 0 || v > maxLiveSlots {
			return TelemetryEvent{}, false
		}
		ev.LiveSlotCount = &v
	}
	switch ev.CMSMode {
	case "", "headless", "studio", "visual":
	default:
		return TelemetryEvent{}, false
	}
	if ev.TraceID != "" && (!traceIDRe.MatchString(ev.TraceID) || ev.TraceID == strings.Repeat("0", 32)) {
		return TelemetryEvent{}, false
	}
	return ev, true
}

func envInt(name string, min, max, def int64) int64 {
	raw := os.Getenv(name)
	if raw == "" {
		return def
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < min || v > max {
		fmt.Fprintf(os.Stderr, "analytics: invalid %s, using default %d\n", name, def)
		return def
	}
	return v
}

// LoadRetentionDaysFromEnv reads TELEMETRY_RETENTION_DAYS (1..3650, default 30).
func LoadRetentionDaysFromEnv() int {
	return int(envInt("TELEMETRY_RETENTION_DAYS", retentionDaysMin, retentionDaysMax, DefaultRetentionDays))
}

// LoadMaxDiskMBFromEnv reads TELEMETRY_MAX_DISK_MB (16..1048576, default 512).
func LoadMaxDiskMBFromEnv() int64 {
	return envInt("TELEMETRY_MAX_DISK_MB", maxDiskMBMin, maxDiskMBMax, DefaultMaxDiskMB)
}

// WriterConfig configures a ParquetWriter. Zero numeric fields take defaults.
type WriterConfig struct {
	TelemetryRoot string
	NodeID        string
	MaxQueueSize  int
	BatchSize     int
	FlushInterval time.Duration
	RetentionDays int
	MaxDiskMB     int64
	R2Exporter    R2Exporter
	Now           func() time.Time
}

// ParquetWriter is the single Parquet shard writer. Events are queued without
// blocking and written as ZSTD Parquet shards through an in-memory DuckDB.
type ParquetWriter struct {
	cfg  WriterConfig
	root string
	db   *sql.DB

	queue chan TelemetryEvent
	kick  chan struct{}
	stop  chan struct{}
	done  chan struct{}

	mu     sync.RWMutex // guards closed against Enqueue
	closed bool

	flushMu   sync.Mutex
	closeOnce sync.Once
	closeErr  error

	dropped       atomic.Int64
	written       atomic.Int64
	shardsWritten atomic.Int64
	exportErrors  atomic.Int64
	flushErrors   atomic.Int64
}

// NewParquetWriter validates cfg, opens a hardened in-memory DuckDB confined
// to the telemetry root, removes stale staging files and starts the flush loop.
func NewParquetWriter(cfg WriterConfig) (*ParquetWriter, error) {
	if !nodeIDRe.MatchString(cfg.NodeID) {
		return nil, errors.New("invalid node id")
	}
	if cfg.MaxQueueSize < 0 || cfg.BatchSize < 0 || cfg.FlushInterval < 0 || cfg.RetentionDays < 0 || cfg.MaxDiskMB < 0 {
		return nil, errors.New("writer config values must not be negative")
	}
	if cfg.MaxQueueSize == 0 {
		cfg.MaxQueueSize = DefaultWriterMaxQueueSize
	}
	if cfg.BatchSize == 0 {
		cfg.BatchSize = DefaultWriterBatchSize
	}
	if cfg.FlushInterval == 0 {
		cfg.FlushInterval = DefaultWriterFlushInterval
	}
	if cfg.RetentionDays == 0 {
		cfg.RetentionDays = DefaultRetentionDays
	}
	if cfg.MaxDiskMB == 0 {
		cfg.MaxDiskMB = DefaultMaxDiskMB
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}

	root, err := canonicalRoot(cfg.TelemetryRoot)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0o750); err != nil {
		return nil, fmt.Errorf("create telemetry root: %w", err)
	}
	if root, err = canonicalRoot(root); err != nil {
		return nil, err
	}

	db, err := sql.Open("duckdb", "")
	if err != nil {
		return nil, fmt.Errorf("open duckdb: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	allowed := strings.ReplaceAll(root+string(os.PathSeparator), "'", "''")
	for _, s := range []string{
		"SET allowed_directories = ['" + allowed + "']",
		"SET enable_external_access = false",
		"SET autoinstall_known_extensions = false",
		"SET autoload_known_extensions = false",
	} {
		if _, err := db.Exec(s); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("harden duckdb: %w", err)
		}
	}

	w := &ParquetWriter{
		cfg:   cfg,
		root:  root,
		db:    db,
		queue: make(chan TelemetryEvent, cfg.MaxQueueSize),
		kick:  make(chan struct{}, 1),
		stop:  make(chan struct{}),
		done:  make(chan struct{}),
	}
	w.cleanStaleTmp()
	go w.loop()
	return w, nil
}

// TelemetryRoot returns the canonical shard directory.
func (w *ParquetWriter) TelemetryRoot() string { return w.root }

// DroppedTotal counts events rejected as invalid, on a full queue, after
// Close, or lost to a failed flush.
func (w *ParquetWriter) DroppedTotal() int64 { return w.dropped.Load() }

// WrittenTotal counts events persisted in finalized shards.
func (w *ParquetWriter) WrittenTotal() int64 { return w.written.Load() }

// ShardsWritten counts shards finalized by this writer.
func (w *ParquetWriter) ShardsWritten() int64 { return w.shardsWritten.Load() }

// ExportErrors counts failed R2Exporter uploads.
func (w *ParquetWriter) ExportErrors() int64 { return w.exportErrors.Load() }

// FlushErrors counts failed shard writes.
func (w *ParquetWriter) FlushErrors() int64 { return w.flushErrors.Load() }

// ShardCount returns how many finalized shards are on disk.
func (w *ParquetWriter) ShardCount() (int64, error) {
	files, err := w.listShards()
	return int64(len(files)), err
}

// Enqueue validates and queues an event without blocking. It returns false
// (and counts a drop) for an invalid event, a full queue or a closed writer.
func (w *ParquetWriter) Enqueue(ev TelemetryEvent) bool {
	clean, ok := SanitizeTelemetryEvent(ev, w.cfg.Now())
	if !ok {
		w.dropped.Add(1)
		return false
	}
	w.mu.RLock()
	defer w.mu.RUnlock()
	if w.closed {
		w.dropped.Add(1)
		return false
	}
	select {
	case w.queue <- clean:
	default:
		w.dropped.Add(1)
		return false
	}
	if len(w.queue) >= w.cfg.BatchSize {
		select {
		case w.kick <- struct{}{}:
		default:
		}
	}
	return true
}

func (w *ParquetWriter) loop() {
	defer close(w.done)
	t := time.NewTicker(w.cfg.FlushInterval)
	defer t.Stop()
	for {
		select {
		case <-w.stop:
			return
		case <-t.C:
		case <-w.kick:
		}
		_ = w.Flush(context.Background())
	}
}

// Close flushes queued events, stops the background goroutine and releases
// DuckDB. It is idempotent and safe for concurrent use.
func (w *ParquetWriter) Close(ctx context.Context) error {
	w.closeOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		w.mu.Unlock()
		close(w.stop)
		select {
		case <-w.done:
		case <-ctx.Done():
			w.closeErr = ctx.Err()
		}
		if w.closeErr == nil {
			w.closeErr = w.Flush(ctx)
		}
		if err := w.db.Close(); err != nil && w.closeErr == nil {
			w.closeErr = err
		}
	})
	return w.closeErr
}

func (w *ParquetWriter) drainQueue() []TelemetryEvent {
	var batch []TelemetryEvent
	for {
		select {
		case e := <-w.queue:
			batch = append(batch, e)
		default:
			return batch
		}
	}
}

// Flush writes every queued event into one new shard. An empty queue writes nothing.
func (w *ParquetWriter) Flush(ctx context.Context) error {
	w.flushMu.Lock()
	defer w.flushMu.Unlock()
	batch := w.drainQueue()
	if len(batch) == 0 {
		return nil
	}
	if err := w.writeShard(ctx, batch); err != nil {
		w.flushErrors.Add(1)
		w.dropped.Add(int64(len(batch)))
		return err
	}
	return nil
}

func (w *ParquetWriter) nextSeq(prefix string) (int, error) {
	entries, err := os.ReadDir(w.root)
	if err != nil {
		return 0, err
	}
	max := 0
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, prefix) {
			continue
		}
		rest := strings.TrimSuffix(strings.TrimSuffix(name[len(prefix):], ".tmp"), ".parquet")
		if rest == name[len(prefix):] {
			continue
		}
		n, err := strconv.Atoi(rest)
		if err == nil && n > max {
			max = n
		}
	}
	return max + 1, nil
}

const createBatchSQL = `CREATE OR REPLACE TABLE ` + batchTable + ` (
	schema_version INTEGER, "timestamp" TIMESTAMP, route VARCHAR, ttfb_ms DOUBLE,
	status INTEGER, worker_port INTEGER, cache_status VARCHAR, is_rsc BOOLEAN,
	layer VARCHAR, worker_id VARCHAR, collection_slug VARCHAR, live_slot_count INTEGER,
	cms_mode VARCHAR, trace_id VARCHAR)`

const insertBatchSQL = `INSERT INTO ` + batchTable + ` VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

func nullString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (w *ParquetWriter) writeShard(ctx context.Context, batch []TelemetryEvent) (err error) {
	now := w.cfg.Now().UTC()
	prefix := "events-" + now.Format("20060102-15") + "-" + w.cfg.NodeID + "-"
	seq, err := w.nextSeq(prefix)
	if err != nil {
		return fmt.Errorf("scan telemetry root: %w", err)
	}
	finalName := prefix + fmt.Sprintf("%06d", seq) + ".parquet"
	finalPath := filepath.Join(w.root, finalName)
	tmpPath := finalPath + ".tmp"
	if filepath.Dir(tmpPath) != w.root || !pruneShardRe.MatchString(finalName) {
		return errors.New("refusing shard path outside telemetry root")
	}
	defer func() {
		if err != nil {
			_ = os.Remove(tmpPath)
		}
	}()

	conn, err := w.db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("duckdb conn: %w", err)
	}
	defer conn.Close()
	if _, err = conn.ExecContext(ctx, createBatchSQL); err != nil {
		return fmt.Errorf("create batch table: %w", err)
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "DROP TABLE IF EXISTS "+batchTable) }()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin batch: %w", err)
	}
	stmt, err := tx.PrepareContext(ctx, insertBatchSQL)
	if err != nil {
		_ = tx.Rollback()
		return fmt.Errorf("prepare insert: %w", err)
	}
	for _, e := range batch {
		var slots any
		if e.LiveSlotCount != nil {
			slots = int32(*e.LiveSlotCount)
		}
		if _, err = stmt.ExecContext(ctx, int32(e.SchemaVersion), e.Timestamp, e.Route, e.TTFBMs,
			int32(e.Status), int32(e.WorkerPort), e.CacheStatus, e.IsRSC, e.Layer,
			nullString(e.WorkerID), nullString(e.CollectionSlug), slots,
			nullString(e.CMSMode), nullString(e.TraceID)); err != nil {
			_ = stmt.Close()
			_ = tx.Rollback()
			return fmt.Errorf("insert event: %w", err)
		}
	}
	_ = stmt.Close()
	if err = tx.Commit(); err != nil {
		return fmt.Errorf("commit batch: %w", err)
	}

	// The COPY target is a literal; tmpPath was built from validated parts
	// inside the canonical root, and quotes are escaped anyway.
	lit := strings.ReplaceAll(tmpPath, "'", "''")
	if _, err = conn.ExecContext(ctx, "COPY "+batchTable+" TO '"+lit+"' (FORMAT PARQUET, COMPRESSION ZSTD)"); err != nil {
		return fmt.Errorf("copy to parquet: %w", err)
	}
	if err = syncFile(tmpPath); err != nil {
		return fmt.Errorf("sync shard: %w", err)
	}
	if err = os.Rename(tmpPath, finalPath); err != nil {
		return fmt.Errorf("finalize shard: %w", err)
	}
	if d, derr := os.Open(w.root); derr == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	w.written.Add(int64(len(batch)))
	w.shardsWritten.Add(1)
	if w.cfg.R2Exporter != nil {
		if xerr := w.cfg.R2Exporter.UploadShard(ctx, finalPath); xerr != nil {
			w.exportErrors.Add(1)
		}
	}
	return nil
}

func syncFile(path string) error {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

// cleanStaleTmp removes writer staging files older than one hour.
func (w *ParquetWriter) cleanStaleTmp() {
	entries, err := os.ReadDir(w.root)
	if err != nil {
		return
	}
	cutoff := w.cfg.Now().Add(-staleTmpAge)
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "events-") || !strings.HasSuffix(name, ".parquet.tmp") {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() || !info.ModTime().Before(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(w.root, name))
	}
}

type shardFile struct {
	name string
	hour string // YYYYMMDDHH
	seq  int
	size int64
	at   time.Time
}

// listShards returns finalized shards (V1 and V2 names), oldest first.
func (w *ParquetWriter) listShards() ([]shardFile, error) {
	entries, err := os.ReadDir(w.root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []shardFile
	for _, e := range entries {
		m := pruneShardRe.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		at, err := time.Parse("2006010215", m[1]+m[2])
		if err != nil {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		seq := 0
		if m[4] != "" {
			seq, _ = strconv.Atoi(m[4])
		}
		out = append(out, shardFile{name: e.Name(), hour: m[1] + m[2], seq: seq, size: info.Size(), at: at})
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.hour != b.hour {
			return a.hour < b.hour
		}
		if a.seq != b.seq {
			return a.seq < b.seq
		}
		return a.name < b.name
	})
	return out, nil
}

// Prune deletes shards older than the retention window, then the oldest
// shards until the total fits MaxDiskMB. It never touches .tmp files, foreign
// files or the newest shard.
func (w *ParquetWriter) Prune(ctx context.Context) (PruneResult, error) {
	var res PruneResult
	if err := ctx.Err(); err != nil {
		return res, err
	}
	files, err := w.listShards()
	if err != nil {
		return res, fmt.Errorf("scan telemetry root: %w", err)
	}
	cutoff := w.cfg.Now().UTC().AddDate(0, 0, -w.cfg.RetentionDays)
	limit := w.cfg.MaxDiskMB * bytesPerMiB
	var total int64
	for _, f := range files {
		total += f.size
	}
	var firstErr error
	remove := func(f shardFile) {
		if err := os.Remove(filepath.Join(w.root, f.name)); err != nil {
			if firstErr == nil && !os.IsNotExist(err) {
				firstErr = fmt.Errorf("remove shard: %w", err)
			}
			return
		}
		res.DeletedFiles++
		res.FreedBytes += f.size
		total -= f.size
	}
	keep := files[:0:0]
	for i, f := range files {
		if i < len(files)-1 && f.at.Add(time.Hour).Before(cutoff) {
			remove(f)
			continue
		}
		keep = append(keep, f)
	}
	for len(keep) > 1 && total > limit {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		remove(keep[0])
		keep = keep[1:]
	}
	res.RemainingMB = (total + bytesPerMiB - 1) / bytesPerMiB
	return res, firstErr
}
