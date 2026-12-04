// Package barrier implements the bounded write-hold barrier used by cutovers
// (low-RAM deploys, exclusive_lock migrations, migrate-server) and the worker
// quiesce coordinator. It sits before the reverse proxy: a request that has
// entered next is counted in-flight and is never retried or replayed.
package barrier

import (
	"bytes"
	"container/list"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/sartham/gateway/internal/proxy"
)

// Defaults and HMAC purposes.
const (
	DefaultMaxPayloadBytes   = 2 * 1024 * 1024
	DefaultMaxQueueDepth     = 500
	DefaultHoldTimeout       = 8 * time.Second
	DefaultQuiesceTimeout    = 8 * time.Second
	DefaultRetryAfterSeconds = 3
	PurposeBarrier           = "barrier"
	PurposeQuiesce           = "quiesce"

	defaultQuiescePollInterval = 100 * time.Millisecond
	defaultWorkerHTTPTimeout   = 5 * time.Second
	maxControlBodyBytes        = proxy.MaxHMACBodyBytes
	maxQuiesceResponseBytes    = 64 * 1024
	quiescePath                = "/api/internal/quiesce"
	inFlightPollInterval       = 5 * time.Millisecond
)

// BarrierConfig configures a WriteHoldBarrier. Zero values take the defaults.
type BarrierConfig struct {
	MaxPayloadBytes    int64
	MaxQueueDepth      int
	HoldTimeout        time.Duration
	QuiesceTimeout     time.Duration
	RetryAfterSeconds  int
	InternalHMACSecret string
	// WorkerURLs returns the base URLs of the active workers to quiesce on Engage.
	WorkerURLs func() []string
	HTTPClient *http.Client
	Nonces     proxy.NonceStore
	Now        func() time.Time
	// QuiescePollInterval is the delay between quiesce polls (default 100 ms).
	QuiescePollInterval time.Duration
}

// BarrierStats is a point-in-time snapshot.
type BarrierStats struct {
	Active           bool
	Queued           int
	InFlight         int64
	Rejected503Total uint64
}

// BarrierControlResponse is the JSON body of the control handlers.
type BarrierControlResponse struct {
	OK       bool   `json:"ok"`
	Active   bool   `json:"active"`
	Queued   int    `json:"queued"`
	InFlight int64  `json:"inFlight"`
	Error    string `json:"error,omitempty"`
}

type waiter struct {
	ready    chan struct{} // closed when the waiter may proceed
	started  chan struct{} // closed once the waiter's write has reached next (see handOff)
	released bool          // guarded by WriteHoldBarrier.mu
	elem     *list.Element
}

// WriteHoldBarrier parks small writes while active and rejects large ones.
type WriteHoldBarrier struct {
	cfg BarrierConfig

	mu       sync.Mutex
	active   bool
	queue    *list.List
	inFlight atomic.Int64
	rejected atomic.Uint64
	queued   atomic.Int64
}

// NewWriteHoldBarrier validates cfg and applies defaults. A secret shorter than
// the HMAC minimum is accepted here but makes every control call fail closed.
func NewWriteHoldBarrier(cfg BarrierConfig) (*WriteHoldBarrier, error) {
	if cfg.MaxPayloadBytes < 0 || cfg.MaxQueueDepth < 0 || cfg.HoldTimeout < 0 || cfg.QuiesceTimeout < 0 || cfg.RetryAfterSeconds < 0 || cfg.QuiescePollInterval < 0 {
		return nil, errors.New("barrier: negative configuration value")
	}
	if cfg.MaxPayloadBytes == 0 {
		cfg.MaxPayloadBytes = DefaultMaxPayloadBytes
	}
	if cfg.MaxQueueDepth == 0 {
		cfg.MaxQueueDepth = DefaultMaxQueueDepth
	}
	if cfg.HoldTimeout == 0 {
		cfg.HoldTimeout = DefaultHoldTimeout
	}
	if cfg.QuiesceTimeout == 0 {
		cfg.QuiesceTimeout = DefaultQuiesceTimeout
	}
	if cfg.RetryAfterSeconds == 0 {
		cfg.RetryAfterSeconds = DefaultRetryAfterSeconds
	}
	if cfg.QuiescePollInterval == 0 {
		cfg.QuiescePollInterval = defaultQuiescePollInterval
	}
	if cfg.Nonces == nil {
		cfg.Nonces = proxy.NewInMemoryNonceStore()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: defaultWorkerHTTPTimeout}
	}
	// Never follow redirects: they would carry the signed headers elsewhere.
	client := *cfg.HTTPClient
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	cfg.HTTPClient = &client
	return &WriteHoldBarrier{cfg: cfg, queue: list.New()}, nil
}

func isWriteMethod(m string) bool {
	switch m {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	return true
}

func hasPathPrefix(p, prefix string) bool {
	return p == prefix || strings.HasPrefix(p, prefix+"/")
}

// bypassPath reports control-plane and static paths that are never held.
func bypassPath(p string) bool {
	if internal, wellFormed := proxy.IsInternalPath(p); internal || !wellFormed {
		// Malformed paths are not held either: the proxy rejects them before upstream.
		return true
	}
	for _, pre := range []string{"/api/health", "/api/live-slots", "/_themes", "/_plugins"} {
		if hasPathPrefix(p, pre) {
			return true
		}
	}
	return false
}

func (b *WriteHoldBarrier) reject(w http.ResponseWriter) {
	b.rejected.Add(1)
	w.Header().Set("Retry-After", strconv.Itoa(b.cfg.RetryAfterSeconds))
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, "service unavailable", http.StatusServiceUnavailable)
}

func (b *WriteHoldBarrier) oversized(r *http.Request) bool {
	if r.ContentLength > b.cfg.MaxPayloadBytes || r.ContentLength < 0 {
		return true
	}
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type"))), "multipart/form-data")
}

// Middleware places the barrier in front of next.
func (b *WriteHoldBarrier) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isWriteMethod(r.Method) || bypassPath(r.URL.Path) {
			next.ServeHTTP(w, r)
			return
		}
		b.mu.Lock()
		if !b.active {
			b.inFlight.Add(1)
			b.mu.Unlock()
			defer b.inFlight.Add(-1)
			next.ServeHTTP(w, r)
			return
		}
		if b.oversized(r) || b.queue.Len() >= b.cfg.MaxQueueDepth {
			b.mu.Unlock()
			b.reject(w)
			return
		}
		wt := &waiter{ready: make(chan struct{}), started: make(chan struct{})}
		wt.elem = b.queue.PushBack(wt)
		b.queued.Store(int64(b.queue.Len()))
		b.mu.Unlock()

		timer := time.NewTimer(b.cfg.HoldTimeout)
		defer timer.Stop()
		select {
		case <-wt.ready:
		case <-timer.C:
			if !b.abandon(wt) {
				<-wt.ready // already released, inFlight already counted
				break
			}
			b.reject(w)
			return
		case <-r.Context().Done():
			if !b.abandon(wt) {
				<-wt.ready
				b.inFlight.Add(-1)
				close(wt.started)
			}
			b.reject(w)
			return
		}
		// Released: inFlight was incremented by Release on our behalf.
		defer b.inFlight.Add(-1)
		if r.Context().Err() != nil {
			close(wt.started)
			b.reject(w)
			return
		}
		h := newHandOff(wt.started)
		defer h.signal()
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = &handOffBody{ReadCloser: r.Body, h: h}
		}
		stop := time.AfterFunc(maxFlushHandOff, h.signal)
		defer stop.Stop()
		next.ServeHTTP(w, r)
	})
}

// maxFlushHandOff bounds how long one released write can delay the next one during a flush.
const maxFlushHandOff = 25 * time.Millisecond

// handOff tells Release that a write has reached next, so the next parked write may go.
// Closing started before calling next let a later write overtake it, so the signal fires when
// next first reads the request body (the proxy is forwarding it), when next returns, or after
// maxFlushHandOff, whichever comes first.
type handOff struct {
	once    sync.Once
	started chan struct{}
}

func newHandOff(started chan struct{}) *handOff { return &handOff{started: started} }

func (h *handOff) signal() { h.once.Do(func() { close(h.started) }) }

type handOffBody struct {
	io.ReadCloser
	h *handOff
}

func (b *handOffBody) Read(p []byte) (int, error) {
	b.h.signal()
	return b.ReadCloser.Read(p)
}

func (b *handOffBody) Close() error {
	b.h.signal()
	return b.ReadCloser.Close()
}

// abandon removes a still-queued waiter. It returns false if Release already took it.
func (b *WriteHoldBarrier) abandon(wt *waiter) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if wt.released {
		return false
	}
	b.queue.Remove(wt.elem)
	b.queued.Store(int64(b.queue.Len()))
	return true
}

// Activate turns the barrier on and waits until every write that entered
// upstream before activation has finished. On error the barrier stays active
// and the caller must Release.
func (b *WriteHoldBarrier) Activate(ctx context.Context) error {
	b.mu.Lock()
	b.active = true
	b.mu.Unlock()
	return b.waitInFlight(ctx)
}

func (b *WriteHoldBarrier) waitInFlight(ctx context.Context) error {
	if b.inFlight.Load() == 0 {
		return nil
	}
	t := time.NewTicker(inFlightPollInterval)
	defer t.Stop()
	for b.inFlight.Load() != 0 {
		select {
		case <-ctx.Done():
			return fmt.Errorf("barrier: waiting for in-flight writes: %w", ctx.Err())
		case <-t.C:
		}
	}
	return nil
}

// Engage activates the barrier, then quiesces the configured workers.
func (b *WriteHoldBarrier) Engage(ctx context.Context) error {
	if err := b.Activate(ctx); err != nil {
		return err
	}
	if b.cfg.WorkerURLs == nil {
		return nil
	}
	urls := b.cfg.WorkerURLs()
	if len(urls) == 0 {
		return nil
	}
	return b.QuiescePool(ctx, urls)
}

// Release turns the barrier off and flushes parked writes in arrival order.
// It is idempotent and never blocks on the writes themselves.
func (b *WriteHoldBarrier) Release() {
	b.mu.Lock()
	b.active = false
	ws := make([]*waiter, 0, b.queue.Len())
	for e := b.queue.Front(); e != nil; e = e.Next() {
		wt := e.Value.(*waiter)
		wt.released = true
		ws = append(ws, wt)
	}
	b.queue.Init()
	b.queued.Store(0)
	b.inFlight.Add(int64(len(ws)))
	b.mu.Unlock()
	if len(ws) == 0 {
		return
	}
	go func() {
		for _, wt := range ws {
			close(wt.ready)
			// Hand over one at a time so writes reach next in arrival order.
			<-wt.started
		}
	}()
}

type quiesceReply struct {
	Drained       bool `json:"drained"`
	ActiveWriters int  `json:"activeWriters"`
}

func newNonce() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}

func (b *WriteHoldBarrier) quiesceOnce(ctx context.Context, base string) (bool, error) {
	body := []byte("{}")
	nonce, err := newNonce()
	if err != nil {
		return false, err
	}
	hdr := proxy.SignInternalRequest(b.cfg.InternalHMACSecret, PurposeQuiesce, http.MethodPost, quiescePath, body, b.cfg.Now().Unix(), nonce)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+quiescePath, bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	for k, v := range hdr {
		req.Header[k] = v
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.cfg.HTTPClient.Do(req)
	if err != nil {
		return false, nil // transient, retry until the deadline
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxQuiesceResponseBytes))
	if resp.StatusCode != http.StatusOK {
		return false, nil
	}
	var rep quiesceReply
	if json.Unmarshal(raw, &rep) != nil {
		return false, nil
	}
	return rep.Drained && rep.ActiveWriters == 0, nil
}

// QuiescePool posts a signed quiesce to every worker until each reports
// drained with zero active writers, then waits for in-flight writes to reach 0.
// The whole call is bounded by QuiesceTimeout.
func (b *WriteHoldBarrier) QuiescePool(ctx context.Context, workerURLs []string) error {
	if len(b.cfg.InternalHMACSecret) < proxy.MinHMACSecretLen {
		return errors.New("barrier: internal HMAC secret too weak to quiesce workers")
	}
	bases := make([]string, 0, len(workerURLs))
	for _, raw := range workerURLs {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
			return fmt.Errorf("barrier: invalid worker URL")
		}
		bases = append(bases, u.Scheme+"://"+u.Host)
	}
	ctx, cancel := context.WithTimeout(ctx, b.cfg.QuiesceTimeout)
	defer cancel()

	errs := make([]error, len(bases))
	var wg sync.WaitGroup
	for i, base := range bases {
		wg.Add(1)
		go func(i int, base string) {
			defer wg.Done()
			for {
				drained, err := b.quiesceOnce(ctx, base)
				if err != nil {
					errs[i] = err
					return
				}
				if drained {
					return
				}
				select {
				case <-ctx.Done():
					errs[i] = fmt.Errorf("barrier: worker %d did not drain: %w", i, ctx.Err())
					return
				case <-time.After(b.cfg.QuiescePollInterval):
				}
			}
		}(i, base)
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return err
	}
	return b.waitInFlight(ctx)
}

// Stats returns a snapshot.
func (b *WriteHoldBarrier) Stats() BarrierStats {
	b.mu.Lock()
	defer b.mu.Unlock()
	return BarrierStats{Active: b.active, Queued: b.queue.Len(), InFlight: b.inFlight.Load(), Rejected503Total: b.rejected.Load()}
}

// IsActive reports whether writes are being held.
func (b *WriteHoldBarrier) IsActive() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.active
}

// QueueDepth is the number of parked writes.
func (b *WriteHoldBarrier) QueueDepth() int { return int(b.queued.Load()) }

// InFlight is the number of writes currently inside next.
func (b *WriteHoldBarrier) InFlight() int64 { return b.inFlight.Load() }

// Rejected503Total counts 503 responses issued by the barrier.
func (b *WriteHoldBarrier) Rejected503Total() uint64 { return b.rejected.Load() }

// PrometheusCollectors returns gateway_barrier_queue_depth and gateway_barrier_rejected_503_total.
func (b *WriteHoldBarrier) PrometheusCollectors() []prometheus.Collector {
	return []prometheus.Collector{
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "gateway_barrier_queue_depth", Help: "Writes parked by the write-hold barrier."},
			func() float64 { return float64(b.QueueDepth()) }),
		prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "gateway_barrier_rejected_503_total", Help: "Writes rejected with 503 by the write-hold barrier."},
			func() float64 { return float64(b.Rejected503Total()) }),
	}
}

func (b *WriteHoldBarrier) writeControl(w http.ResponseWriter, status int, ok bool, msg string) {
	st := b.Stats()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(BarrierControlResponse{OK: ok, Active: st.Active, Queued: st.Queued, InFlight: st.InFlight, Error: msg})
}

// authenticate checks method, bounded body and the v1 HMAC. It writes the
// failure response itself.
func (b *WriteHoldBarrier) authenticate(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		b.writeControl(w, http.StatusMethodNotAllowed, false, "method not allowed")
		return false
	}
	if r.ContentLength > maxControlBodyBytes {
		b.writeControl(w, http.StatusRequestEntityTooLarge, false, "body too large")
		return false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxControlBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			b.writeControl(w, http.StatusRequestEntityTooLarge, false, "body too large")
		} else {
			b.writeControl(w, http.StatusBadRequest, false, "bad request")
		}
		return false
	}
	if err := proxy.VerifyInternalHMAC(r.Context(), r.Header, r.Method, r.URL.RequestURI(), body, b.cfg.InternalHMACSecret, PurposeBarrier, b.cfg.Now(), b.cfg.Nonces); err != nil {
		b.writeControl(w, http.StatusUnauthorized, false, "unauthorized")
		return false
	}
	return true
}

// HandleEngage serves POST /internal/barrier and /internal/barrier/engage.
// If the wait for in-flight writes or workers fails the barrier stays active
// (fail closed) and the caller must POST /internal/barrier/release.
func (b *WriteHoldBarrier) HandleEngage(w http.ResponseWriter, r *http.Request) {
	if !b.authenticate(w, r) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), b.cfg.QuiesceTimeout)
	defer cancel()
	if err := b.Engage(ctx); err != nil {
		b.writeControl(w, http.StatusServiceUnavailable, false, "barrier engaged but quiesce did not complete")
		return
	}
	b.writeControl(w, http.StatusOK, true, "")
}

// HandleRelease serves POST /internal/barrier/release.
func (b *WriteHoldBarrier) HandleRelease(w http.ResponseWriter, r *http.Request) {
	if !b.authenticate(w, r) {
		return
	}
	b.Release()
	b.writeControl(w, http.StatusOK, true, "")
}

// EngageHandler returns HandleEngage as an http.Handler.
func (b *WriteHoldBarrier) EngageHandler() http.Handler { return http.HandlerFunc(b.HandleEngage) }

// ReleaseHandler returns HandleRelease as an http.Handler.
func (b *WriteHoldBarrier) ReleaseHandler() http.Handler { return http.HandlerFunc(b.HandleRelease) }
