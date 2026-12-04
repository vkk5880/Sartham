// Package proxy holds the gateway's upstream balancer, reverse proxy, static
// asset server, TLS bundle and signed purge handler.
package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Balancer errors.
var (
	ErrNoHealthyUpstreams = errors.New("proxy: no healthy upstreams")
	ErrWriterFenced       = errors.New("proxy: primary writer is fenced")
)

// BalanceStrategy selects among healthy nodes for non-writer traffic.
type BalanceStrategy int

// Strategies.
const (
	RoundRobin BalanceStrategy = iota
	LeastConnections
)

// UpstreamPoolConfig configures an UpstreamPool.
type UpstreamPoolConfig struct {
	Strategy BalanceStrategy
	// DBDriver is "sqlite" (single elected writer) or "postgres" (any worker writes).
	DBDriver              string
	HealthProbeIntervalMs int
	HealthProbeTimeoutMs  int
	// HTTPClient is used for health probes. Defaults to a plain client.
	HTTPClient *http.Client
}

// UpstreamNode is one worker.
type UpstreamNode struct {
	URL      *url.URL
	healthy  atomic.Bool
	draining atomic.Bool
	active   atomic.Int64
}

// Healthy reports the last probe result.
func (n *UpstreamNode) Healthy() bool { return n.healthy.Load() }

// ActiveConns reports in-flight requests.
func (n *UpstreamNode) ActiveConns() int64 { return n.active.Load() }

func (n *UpstreamNode) selectable() bool { return n.healthy.Load() && !n.draining.Load() }

// UpstreamPool balances requests and fences the SQLite primary writer.
type UpstreamPool struct {
	cfg   UpstreamPoolConfig
	nodes atomic.Pointer[[]*UpstreamNode]
	rr    atomic.Uint64

	mu     sync.Mutex // guards writer and fenced
	writer string
	fenced map[string]bool

	startOnce sync.Once
	cancel    context.CancelFunc
	wg        sync.WaitGroup
}

// NewUpstreamPool validates cfg and registers the initial targets.
func NewUpstreamPool(cfg UpstreamPoolConfig, targets []*url.URL) (*UpstreamPool, error) {
	if cfg.HealthProbeIntervalMs <= 0 {
		cfg.HealthProbeIntervalMs = 5000
	}
	if cfg.HealthProbeTimeoutMs <= 0 {
		cfg.HealthProbeTimeoutMs = 2000
	}
	if cfg.HealthProbeTimeoutMs >= cfg.HealthProbeIntervalMs {
		return nil, errors.New("proxy: HealthProbeTimeoutMs must be below HealthProbeIntervalMs")
	}
	if cfg.DBDriver == "" {
		cfg.DBDriver = "sqlite"
	}
	if cfg.DBDriver != "sqlite" && cfg.DBDriver != "postgres" {
		return nil, errors.New("proxy: DBDriver must be sqlite or postgres")
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{}
	}
	p := &UpstreamPool{cfg: cfg, fenced: map[string]bool{}}
	empty := []*UpstreamNode{}
	p.nodes.Store(&empty)
	p.SetTargets(targets)
	return p, nil
}

// SetTargets atomically replaces the node set. Nodes with an unchanged URL keep
// their state. A removed writer is dropped without being re-elected until safe.
func (p *UpstreamPool) SetTargets(targets []*url.URL) {
	old := *p.nodes.Load()
	byURL := make(map[string]*UpstreamNode, len(old))
	for _, n := range old {
		byURL[n.URL.String()] = n
	}
	next := make([]*UpstreamNode, 0, len(targets))
	seen := map[string]bool{}
	for _, u := range targets {
		if u == nil || seen[u.String()] {
			continue
		}
		seen[u.String()] = true
		if n, ok := byURL[u.String()]; ok {
			next = append(next, n)
			continue
		}
		next = append(next, &UpstreamNode{URL: u})
	}
	p.mu.Lock()
	if p.writer != "" && !seen[p.writer] {
		p.fenced[p.writer] = true
		p.writer = ""
	}
	p.nodes.Store(&next)
	p.mu.Unlock()
}

// SwapPool is SetTargets under the name the deploy wiring uses.
func (p *UpstreamPool) SwapPool(targets []*url.URL) { p.SetTargets(targets) }

// Nodes returns a snapshot of the current nodes.
func (p *UpstreamPool) Nodes() []*UpstreamNode {
	return append([]*UpstreamNode(nil), *p.nodes.Load()...)
}

// IsMutationRequest classifies a request for writer routing.
func IsMutationRequest(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	switch path.Clean("/" + r.URL.Path) {
	case "/api/live-slots":
		return r.Method != http.MethodPost
	}
	return true
}

// SelectForRequest picks a node and returns a release function that must be
// called exactly once when the request ends (extra calls are no-ops).
func (p *UpstreamPool) SelectForRequest(r *http.Request) (*UpstreamNode, func(), error) {
	var n *UpstreamNode
	var err error
	if p.cfg.DBDriver == "sqlite" && IsMutationRequest(r) {
		n, err = p.selectWriter()
	} else {
		n, err = p.selectBalanced()
	}
	if err != nil {
		return nil, nil, err
	}
	n.active.Add(1)
	var once sync.Once
	return n, func() { once.Do(func() { n.active.Add(-1) }) }, nil
}

func (p *UpstreamPool) selectBalanced() (*UpstreamNode, error) {
	nodes := *p.nodes.Load()
	var cands []*UpstreamNode
	for _, n := range nodes {
		if n.selectable() {
			cands = append(cands, n)
		}
	}
	if len(cands) == 0 {
		return nil, ErrNoHealthyUpstreams
	}
	if p.cfg.Strategy == LeastConnections {
		best := cands[0]
		for _, n := range cands[1:] {
			if n.active.Load() < best.active.Load() {
				best = n
			}
		}
		return best, nil
	}
	i := p.rr.Add(1) - 1
	return cands[int(i%uint64(len(cands)))], nil
}

// selectWriter returns the elected writer. A failed writer is fenced and never
// regains writes unless UnfenceNode is called. Promotion waits until every
// fenced node has drained its in-flight requests, so two writers never overlap.
func (p *UpstreamPool) selectWriter() (*UpstreamNode, error) {
	nodes := *p.nodes.Load()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.writer != "" {
		for _, n := range nodes {
			if n.URL.String() == p.writer {
				if n.selectable() {
					return n, nil
				}
				p.fenced[p.writer] = true
				p.writer = ""
				break
			}
		}
		p.writer = ""
	}
	for _, n := range nodes {
		if p.fenced[n.URL.String()] && n.active.Load() > 0 {
			return nil, ErrWriterFenced
		}
	}
	for _, n := range nodes {
		if n.selectable() && !p.fenced[n.URL.String()] {
			p.writer = n.URL.String()
			return n, nil
		}
	}
	for _, n := range nodes {
		if p.fenced[n.URL.String()] {
			return nil, ErrWriterFenced
		}
	}
	return nil, ErrNoHealthyUpstreams
}

// UnfenceNode lets a previously fenced node be elected again (operator action).
func (p *UpstreamPool) UnfenceNode(u *url.URL) {
	p.mu.Lock()
	delete(p.fenced, u.String())
	p.mu.Unlock()
}

// Writer returns the current elected writer URL, or "".
func (p *UpstreamPool) Writer() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.writer
}

type healthBody struct {
	Status   string `json:"status"`
	Draining bool   `json:"draining"`
}

// ProbeOnce probes every node concurrently and waits for all results.
func (p *UpstreamPool) ProbeOnce(ctx context.Context) {
	var wg sync.WaitGroup
	for _, n := range *p.nodes.Load() {
		wg.Add(1)
		go func(n *UpstreamNode) {
			defer wg.Done()
			p.probe(ctx, n)
		}(n)
	}
	wg.Wait()
}

func (p *UpstreamPool) probe(ctx context.Context, n *UpstreamNode) {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(p.cfg.HealthProbeTimeoutMs)*time.Millisecond)
	defer cancel()
	target := *n.URL
	target.Path = "/api/health"
	target.RawQuery = ""
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		n.healthy.Store(false)
		return
	}
	resp, err := p.cfg.HTTPClient.Do(req)
	if err != nil {
		n.healthy.Store(false)
		return
	}
	defer resp.Body.Close()
	var hb healthBody
	_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&hb)
	// The CMS worker contract (V1-M1 /api/health) answers "healthy"; "ok" and an empty status are also accepted.
	ok := resp.StatusCode == http.StatusOK && (hb.Status == "" || strings.EqualFold(hb.Status, "ok") || strings.EqualFold(hb.Status, "healthy"))
	n.draining.Store(hb.Draining)
	n.healthy.Store(ok)
}

// Start runs the probe loop until Close or ctx ends. Calling it twice is a no-op.
func (p *UpstreamPool) Start(ctx context.Context) {
	p.startOnce.Do(func() {
		ctx, p.cancel = context.WithCancel(ctx)
		p.wg.Add(1)
		go func() {
			defer p.wg.Done()
			p.ProbeOnce(ctx)
			t := time.NewTicker(time.Duration(p.cfg.HealthProbeIntervalMs) * time.Millisecond)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					p.ProbeOnce(ctx)
				}
			}
		}()
	})
}

// Close stops the prober.
func (p *UpstreamPool) Close() {
	if p.cancel != nil {
		p.cancel()
	}
	p.wg.Wait()
}
