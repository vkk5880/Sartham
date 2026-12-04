package telemetry

// ParquetSink ships edge telemetry to the analytics daemon (design.md S3, S4, S7).
// The gateway never writes Parquet itself: Emit is a non-blocking enqueue and a
// single goroutine POSTs signed JSON batches to /internal/telemetry/ingest.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// Sink defaults (design.md S7).
const (
	DefaultSinkBufferSize    = 4096
	DefaultSinkBatchSize     = 250
	DefaultSinkFlushInterval = 2 * time.Second
	DefaultSinkPostTimeout   = 5 * time.Second

	// IngestPath is the signed analytics ingest endpoint.
	IngestPath = "/internal/telemetry/ingest"
	// IngestHMACHeader carries the lowercase hex HMAC-SHA256 signature.
	IngestHMACHeader = "X-Gateway-HMAC"

	maxSinkRouteBytes = 2048
	redactedMarker    = "[REDACTED]"
)

// Telemetry layers and cache statuses (design.md S1, S1b, S1c).
const (
	LayerL1Cache      = "L1_CACHE"
	LayerL2Cache      = "L2_CACHE"
	LayerLiveSlotEdge = "LIVESLOT_EDGE"
	LayerNextSSRPool  = "NEXT_SSR_POOL"

	CacheStatusHit           = "HIT"
	CacheStatusMiss          = "MISS"
	CacheStatusBypass        = "BYPASS"
	CacheStatusL1Hit         = "L1_HIT"
	CacheStatusL2Hit         = "L2_HIT"
	CacheStatusSWRHit        = "SWR_HIT"
	CacheStatusLiveSlotEdge  = "LIVESLOT_EDGE"
	CacheStatusLiveSlotHydra = "LIVE_SLOT_HYDRATED"
)

var (
	redactedQueryKeys = map[string]struct{}{
		"token": {}, "key": {}, "secret": {}, "code": {}, "password": {}, "jwt": {},
		"session": {}, "api_key": {}, "access_token": {}, "cookie": {}, "authorization": {},
	}
	workerIDPattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`)
	collectionPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	traceIDPattern    = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

// EdgeTelemetryEvent is one gateway request, in the S1 wire shape.
// It never carries the Cookie header, the Authorization header or the client IP.
type EdgeTelemetryEvent struct {
	SchemaVersion  int
	Timestamp      time.Time
	Route          string
	TTFBMs         float64
	Status         int
	WorkerPort     int
	CacheStatus    string
	IsRSC          bool
	Layer          string
	WorkerID       string
	CollectionSlug string
	LiveSlotCount  *int
	CMSMode        string
	TraceID        string
}

type edgeEventWire struct {
	SchemaVersion  int     `json:"schema_version"`
	Timestamp      string  `json:"timestamp"`
	Route          string  `json:"route"`
	TTFBMs         float64 `json:"ttfb_ms"`
	Status         int     `json:"status"`
	WorkerPort     int     `json:"worker_port"`
	CacheStatus    string  `json:"cache_status"`
	IsRSC          bool    `json:"is_rsc"`
	Layer          string  `json:"layer,omitempty"`
	WorkerID       string  `json:"worker_id,omitempty"`
	CollectionSlug string  `json:"collection_slug,omitempty"`
	LiveSlotCount  *int    `json:"live_slot_count,omitempty"`
	CMSMode        string  `json:"cms_mode,omitempty"`
	TraceID        string  `json:"trace_id,omitempty"`
}

// MarshalJSON writes the S1 shape: snake_case keys and a UTC millisecond timestamp.
func (e EdgeTelemetryEvent) MarshalJSON() ([]byte, error) {
	v := e.SchemaVersion
	if v == 0 {
		v = 2
	}
	return json.Marshal(edgeEventWire{
		SchemaVersion: v, Timestamp: e.Timestamp.UTC().Format("2006-01-02T15:04:05.000Z"), Route: e.Route, TTFBMs: e.TTFBMs,
		Status: e.Status, WorkerPort: e.WorkerPort, CacheStatus: e.CacheStatus, IsRSC: e.IsRSC, Layer: e.Layer, WorkerID: e.WorkerID,
		CollectionSlug: e.CollectionSlug, LiveSlotCount: e.LiveSlotCount, CMSMode: e.CMSMode, TraceID: e.TraceID,
	})
}

// InferLayer maps a cache status to a layer (S1c). Matching is exact and case-sensitive.
func InferLayer(cacheStatus string) string {
	switch cacheStatus {
	case CacheStatusHit, CacheStatusL1Hit, CacheStatusSWRHit:
		return LayerL1Cache
	case CacheStatusL2Hit:
		return LayerL2Cache
	case CacheStatusLiveSlotEdge, CacheStatusLiveSlotHydra:
		return LayerLiveSlotEdge
	default:
		return LayerNextSSRPool
	}
}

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

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

// ScrubRoute applies the S2 algorithm: drop the fragment, validate the path and
// redact secret query values. It returns "" for an invalid route. Unicode NFC
// normalization is not applied (the standard library has none).
func ScrubRoute(raw string) string {
	if raw == "" || !utf8.ValidString(raw) || hasControl(raw) || strings.Contains(raw, "\\") {
		return ""
	}
	path, query := raw, ""
	if cut := strings.IndexAny(raw, "?#"); cut >= 0 {
		path = raw[:cut]
		if raw[cut] == '?' {
			query = raw[cut+1:]
			if h := strings.IndexByte(query, '#'); h >= 0 {
				query = query[:h]
			}
		}
	}
	if path == "" || path[0] != '/' || strings.HasPrefix(path, "//") {
		return ""
	}
	for i := 0; i < len(path); i++ {
		if path[i] == '%' && (i+2 >= len(path) || !isHex(path[i+1]) || !isHex(path[i+2])) {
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
			if _, bad := redactedQueryKeys[strings.ToLower(dec)]; bad && key != "" {
				pairs[i] = key + "=" + redactedMarker
			}
		}
		out += "?" + strings.Join(pairs, "&")
	}
	if len(out) > maxSinkRouteBytes {
		return ""
	}
	return out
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

// normalize scrubs the route, fills the layer and validates the event (S1).
func normalize(e EdgeTelemetryEvent) (EdgeTelemetryEvent, bool) {
	if e.SchemaVersion == 0 {
		e.SchemaVersion = 2
	}
	if e.SchemaVersion != 1 && e.SchemaVersion != 2 {
		return e, false
	}
	if e.Timestamp.IsZero() || e.Timestamp.UnixMilli() <= 0 {
		return e, false
	}
	if e.Route = ScrubRoute(e.Route); e.Route == "" {
		return e, false
	}
	if math.IsNaN(e.TTFBMs) || math.IsInf(e.TTFBMs, 0) || e.TTFBMs < 0 {
		return e, false
	}
	if e.Status < 100 || e.Status > 599 || e.WorkerPort < 0 || e.WorkerPort > 65535 || !validCacheStatus(e.CacheStatus) {
		return e, false
	}
	switch e.Layer {
	case "":
		e.Layer = InferLayer(e.CacheStatus)
	case LayerL1Cache, LayerL2Cache, LayerLiveSlotEdge, LayerNextSSRPool:
	default:
		return e, false
	}
	if e.WorkerID != "" && !workerIDPattern.MatchString(e.WorkerID) {
		return e, false
	}
	if e.CollectionSlug != "" && !collectionPattern.MatchString(e.CollectionSlug) {
		return e, false
	}
	if e.LiveSlotCount != nil && (*e.LiveSlotCount < 0 || *e.LiveSlotCount > 1000000) {
		return e, false
	}
	switch e.CMSMode {
	case "", "headless", "studio", "visual":
	default:
		return e, false
	}
	if e.TraceID != "" && (!traceIDPattern.MatchString(e.TraceID) || e.TraceID == strings.Repeat("0", 32)) {
		return e, false
	}
	return e, true
}

// SignIngest returns the S3 signature: lowercase hex HMAC-SHA256(secret, METHOD "\n" path "\n" body).
func SignIngest(secret, method, path string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strings.ToUpper(method) + "\n" + path + "\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// ParquetSinkConfig configures NewParquetSink. Zero values take the S7 defaults.
type ParquetSinkConfig struct {
	// URL is the analytics base URL (ANALYTICS_INTERNAL_URL): http or https, no userinfo.
	URL string
	// Secret signs every batch. An empty secret disables the sink.
	Secret        string
	BufferSize    int
	BatchSize     int
	FlushInterval time.Duration
	// PostTimeout bounds one POST. Defaults to 5s.
	PostTimeout time.Duration
	// HTTPClient is optional; the default has no redirect following.
	HTTPClient *http.Client
}

// ParquetSink is a bounded, non-blocking telemetry exporter. A disabled sink
// (empty or invalid URL, empty secret) accepts nothing and never errors.
type ParquetSink struct {
	endpoint    string
	signPath    string
	secret      string
	batchSize   int
	flushEvery  time.Duration
	postTimeout time.Duration
	client      *http.Client
	enabled     bool

	events chan EdgeTelemetryEvent
	stop   chan struct{}
	done   chan struct{}

	mu     sync.RWMutex // guards closed against concurrent Emit
	closed bool

	baseCtx    context.Context
	baseCancel context.CancelFunc
	closeOnce  sync.Once

	dropped atomic.Int64
	sent    atomic.Int64
}

// NewParquetSink builds the sink and, when enabled, starts its single sender goroutine.
func NewParquetSink(cfg ParquetSinkConfig) *ParquetSink {
	s := &ParquetSink{done: make(chan struct{}), stop: make(chan struct{})}
	endpoint, signPath, ok := ingestEndpoint(cfg.URL)
	if !ok || cfg.Secret == "" {
		close(s.done)
		return s
	}
	s.enabled, s.endpoint, s.signPath, s.secret = true, endpoint, signPath, cfg.Secret
	size := cfg.BufferSize
	if size <= 0 {
		size = DefaultSinkBufferSize
	}
	if s.batchSize = cfg.BatchSize; s.batchSize <= 0 {
		s.batchSize = DefaultSinkBatchSize
	}
	if s.flushEvery = cfg.FlushInterval; s.flushEvery <= 0 {
		s.flushEvery = DefaultSinkFlushInterval
	}
	if s.postTimeout = cfg.PostTimeout; s.postTimeout <= 0 {
		s.postTimeout = DefaultSinkPostTimeout
	}
	s.client = cfg.HTTPClient
	if s.client == nil {
		s.client = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	s.events = make(chan EdgeTelemetryEvent, size)
	s.baseCtx, s.baseCancel = context.WithCancel(context.Background())
	go s.run()
	return s
}

// ingestEndpoint validates the base URL and returns the full ingest URL.
func ingestEndpoint(raw string) (endpoint, signPath string, ok bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", false
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", "", false
	}
	signPath = strings.TrimRight(u.EscapedPath(), "/") + IngestPath
	return u.Scheme + "://" + u.Host + signPath, signPath, true
}

// Enabled reports whether the sink accepts events.
func (s *ParquetSink) Enabled() bool { return s != nil && s.enabled }

// Emit queues one event. It never blocks: it returns false when the sink is
// disabled or closing, the event is invalid, or the channel is full (drop-newest).
func (s *ParquetSink) Emit(e EdgeTelemetryEvent) bool {
	if !s.Enabled() {
		return false
	}
	ev, ok := normalize(e)
	if !ok {
		s.dropped.Add(1)
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return false
	}
	select {
	case s.events <- ev:
		return true
	default:
		s.dropped.Add(1)
		return false
	}
}

// DroppedCount is the number of events dropped (invalid, full channel, failed POST).
func (s *ParquetSink) DroppedCount() int64 {
	if s == nil {
		return 0
	}
	return s.dropped.Load()
}

// SentCount is the number of events the analytics daemon accepted.
func (s *ParquetSink) SentCount() int64 {
	if s == nil {
		return 0
	}
	return s.sent.Load()
}

// FlushAndClose stops accepting events, sends what is buffered and waits for the
// sender to exit. When ctx ends first it cancels the in-flight POST, counts the
// rest as dropped and returns ctx.Err(). It is idempotent.
func (s *ParquetSink) FlushAndClose(ctx context.Context) error {
	if !s.Enabled() {
		return nil
	}
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
		close(s.stop)
	})
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		s.baseCancel()
		<-s.done
		return ctx.Err()
	}
}

func (s *ParquetSink) run() {
	defer close(s.done)
	defer s.baseCancel()
	ticker := time.NewTicker(s.flushEvery)
	defer ticker.Stop()
	batch := make([]EdgeTelemetryEvent, 0, s.batchSize)
	flush := func() {
		if len(batch) > 0 {
			s.send(batch)
			batch = batch[:0]
		}
	}
	for {
		select {
		case ev := <-s.events:
			batch = append(batch, ev)
			if len(batch) >= s.batchSize {
				flush()
			}
		case <-ticker.C:
			flush()
		case <-s.stop:
			// Emit can no longer enqueue: drain what is left.
			for {
				select {
				case ev := <-s.events:
					batch = append(batch, ev)
					if len(batch) >= s.batchSize {
						flush()
					}
				default:
					flush()
					return
				}
			}
		}
	}
}

// send posts one batch, with at most one retry. A failed batch is dropped and counted.
func (s *ParquetSink) send(batch []EdgeTelemetryEvent) {
	body, err := json.Marshal(struct {
		Events []EdgeTelemetryEvent `json:"events"`
	}{batch})
	if err != nil {
		s.dropped.Add(int64(len(batch)))
		return
	}
	for attempt := 0; attempt < 2; attempt++ {
		if s.baseCtx.Err() != nil {
			break
		}
		if s.post(body) {
			s.sent.Add(int64(len(batch)))
			return
		}
	}
	s.dropped.Add(int64(len(batch)))
}

func (s *ParquetSink) post(body []byte) bool {
	ctx, cancel := context.WithTimeout(s.baseCtx, s.postTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.endpoint, bytes.NewReader(body))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(IngestHMACHeader, SignIngest(s.secret, http.MethodPost, s.signPath, body))
	resp, err := s.client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}
