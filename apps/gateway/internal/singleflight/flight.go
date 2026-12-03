// Package singleflight collapses a thundering herd of identical cache misses
// into one origin load. It knows nothing about HTTP requests: callers pass a
// key, a path and a loader.
package singleflight

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sartham/gateway/internal/cache"
)

// Defaults from Requirement 10.
const (
	DefaultMaxKeys       = 4096
	DefaultMaxWaiters    = 16384
	DefaultMaxRespBytes  = 10 << 20
	DefaultLeaderTimeout = 15 * time.Second
	DefaultMicroTTL      = 2 * time.Second
	DefaultFallbackTTL   = 60 * time.Second
)

// Errors.
var (
	ErrMaxKeysExceeded    = errors.New("singleflight: too many distinct in-flight keys")
	ErrMaxWaitersExceeded = errors.New("singleflight: too many waiters for one key")
	ErrResponseTooLarge   = errors.New("singleflight: origin response is too large to coalesce")
)

// LoaderFunc fetches one fresh response from the origin.
type LoaderFunc func(ctx context.Context) (*cache.CachedResponse, error)

// Source says how an Outcome was produced.
type Source string

// Sources.
const (
	SourceCache     Source = "cache"
	SourceLeader    Source = "leader"
	SourceCoalesced Source = "coalesced"
	SourceBypass    Source = "bypass"
)

// Outcome is the result of one Execute call.
type Outcome struct {
	Resp   *cache.CachedResponse
	Source Source
	Stale  bool
}

// Request describes one call.
type Request struct {
	Key  string
	Path string
	// Method other than GET is never coalesced.
	Method string
	// Bypass marks always_bypass (and similar) paths: never coalesced or stored.
	Bypass   bool
	HasQuery bool
	// RouteTTL is the route rule TTL. Zero defers to the origin's max-age.
	RouteTTL time.Duration
}

// Config tunes a RequestCoalescer.
type Config struct {
	MicroTTL      time.Duration
	FallbackTTL   time.Duration
	MaxKeys       int
	MaxWaiters    int
	MaxRespBytes  int
	LeaderTimeout time.Duration
}

// ResolveTTL returns min(base, micro) for query paths and base otherwise. A
// zero result means bypass and is never treated as infinite.
func ResolveTTL(base time.Duration, hasQuery bool, micro time.Duration) time.Duration {
	if base <= 0 {
		return 0
	}
	if hasQuery {
		if micro <= 0 {
			return 0
		}
		if micro < base {
			return micro
		}
	}
	return base
}

// originMaxAge reads s-maxage or max-age from Cache-Control.
func originMaxAge(h http.Header) time.Duration {
	var maxAge, sMax time.Duration = -1, -1
	for _, line := range h.Values("Cache-Control") {
		for _, tok := range strings.Split(line, ",") {
			name, val, ok := strings.Cut(strings.TrimSpace(tok), "=")
			if !ok {
				continue
			}
			n, err := strconv.Atoi(strings.Trim(strings.TrimSpace(val), `"`))
			if err != nil || n < 0 {
				continue
			}
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "s-maxage":
				sMax = time.Duration(n) * time.Second
			case "max-age":
				maxAge = time.Duration(n) * time.Second
			}
		}
	}
	if sMax >= 0 {
		return sMax
	}
	return maxAge
}

type flight struct {
	done      chan struct{}
	waiters   int
	resp      *cache.CachedResponse
	err       error
	cacheable bool
}

// RequestCoalescer wraps a TwoTierCache with singleflight loading.
type RequestCoalescer struct {
	cache *cache.TwoTierCache
	cfg   Config

	mu      sync.Mutex
	flights map[string]*flight
}

// NewRequestCoalescer applies defaults to cfg.
func NewRequestCoalescer(c *cache.TwoTierCache, cfg Config) *RequestCoalescer {
	if cfg.FallbackTTL <= 0 {
		cfg.FallbackTTL = DefaultFallbackTTL
	}
	if cfg.MaxKeys <= 0 {
		cfg.MaxKeys = DefaultMaxKeys
	}
	if cfg.MicroTTL == 0 {
		cfg.MicroTTL = DefaultMicroTTL
	}
	if cfg.MaxWaiters <= 0 {
		cfg.MaxWaiters = DefaultMaxWaiters
	}
	if cfg.MaxRespBytes <= 0 {
		cfg.MaxRespBytes = DefaultMaxRespBytes
	}
	if cfg.LeaderTimeout <= 0 {
		cfg.LeaderTimeout = DefaultLeaderTimeout
	}
	return &RequestCoalescer{cache: c, cfg: cfg, flights: map[string]*flight{}}
}

// ResolveRequestTTL picks the base TTL (route, then the origin's max-age, then
// the fallback) and applies the micro-TTL to query paths.
func (rc *RequestCoalescer) ResolveRequestTTL(routeTTL time.Duration, origin http.Header, hasQuery bool) time.Duration {
	base := routeTTL
	if base <= 0 {
		if a := originMaxAge(origin); a >= 0 {
			base = a
		} else {
			base = rc.cfg.FallbackTTL
		}
	}
	return ResolveTTL(base, hasQuery, rc.cfg.MicroTTL)
}

func (rc *RequestCoalescer) cacheable(r *cache.CachedResponse) bool {
	return cache.IsCacheableResponse(r.StatusCode, r.Header) && cache.ShouldCacheUpstreamResponse(r.Header)
}

// Execute is ExecuteWithPolicy for a plain GET without a route TTL.
func (rc *RequestCoalescer) Execute(ctx context.Context, key, path string, loader LoaderFunc) (Outcome, error) {
	return rc.ExecuteWithPolicy(ctx, Request{Key: key, Path: path, Method: http.MethodGet}, loader)
}

// ExecuteWithPolicy serves from the cache, or collapses concurrent misses for
// key into one origin load. Non-GET and bypass requests run the loader directly.
func (rc *RequestCoalescer) ExecuteWithPolicy(ctx context.Context, req Request, loader LoaderFunc) (Outcome, error) {
	if req.Method != "" && req.Method != http.MethodGet || req.Bypass {
		resp, err := loader(ctx)
		return Outcome{Resp: resp, Source: SourceBypass}, err
	}
	refresh := func(rctx context.Context) (*cache.CachedResponse, time.Duration, error) {
		resp, err := loader(rctx)
		if err != nil || resp == nil || !rc.cacheable(resp) {
			return nil, 0, errors.New("singleflight: refresh produced no cacheable response")
		}
		if resp.Path == "" {
			resp.Path = req.Path
		}
		return resp, rc.ResolveRequestTTL(req.RouteTTL, resp.Header, req.HasQuery), nil
	}
	if hit := rc.cache.Lookup(ctx, req.Key, refresh); hit.Hit {
		return Outcome{Resp: hit.Resp, Source: SourceCache, Stale: hit.Stale}, nil
	}

	f, leader, err := rc.join(req.Key)
	if err != nil {
		return Outcome{}, err
	}
	if leader {
		go rc.lead(ctx, req, f, loader)
	}
	select {
	case <-f.done:
	case <-ctx.Done():
		return Outcome{}, ctx.Err()
	}
	if f.err != nil {
		return Outcome{}, f.err
	}
	if f.cacheable {
		return Outcome{Resp: cloneHeaders(f.resp), Source: sourceFor(leader)}, nil
	}
	// A private, cookie-setting or complete_ssr response never fans out: the
	// leader keeps its own, every waiter runs an independent origin request.
	if leader {
		return Outcome{Resp: f.resp, Source: SourceLeader}, nil
	}
	resp, err := loader(ctx)
	return Outcome{Resp: resp, Source: SourceBypass}, err
}

func sourceFor(leader bool) Source {
	if leader {
		return SourceLeader
	}
	return SourceCoalesced
}

func cloneHeaders(r *cache.CachedResponse) *cache.CachedResponse {
	c := *r
	c.Header = r.Header.Clone()
	return &c
}

func (rc *RequestCoalescer) join(key string) (*flight, bool, error) {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	if f, ok := rc.flights[key]; ok {
		if f.waiters >= rc.cfg.MaxWaiters {
			return nil, false, ErrMaxWaitersExceeded
		}
		f.waiters++
		return f, false, nil
	}
	if len(rc.flights) >= rc.cfg.MaxKeys {
		return nil, false, ErrMaxKeysExceeded
	}
	f := &flight{done: make(chan struct{}), waiters: 1}
	rc.flights[key] = f
	return f, true, nil
}

// lead runs the origin load on a detached, bounded context so that the first
// caller's cancellation never aborts the other waiters.
func (rc *RequestCoalescer) lead(callerCtx context.Context, req Request, f *flight, loader LoaderFunc) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(callerCtx), rc.cfg.LeaderTimeout)
	defer cancel()
	tok := rc.cache.Begin()
	resp, err := safeLoad(ctx, loader)
	switch {
	case err != nil:
		f.err = err
	case resp == nil:
		f.err = errors.New("singleflight: loader returned no response")
	case len(resp.Body) > rc.cfg.MaxRespBytes:
		// Too large to fan out or store: the leader keeps its response and
		// each waiter runs its own origin request (bypass).
		f.resp = resp
	default:
		f.resp = resp
		f.cacheable = rc.cacheable(resp)
		if f.cacheable {
			// Hold the payload against the shared in-flight cap while it is
			// stored and fanned out. Over the cap, the leader serves alone.
			release, ok := rc.cache.AcquireInFlight(int64(len(resp.Body)))
			if !ok {
				f.cacheable = false
			} else {
				defer release()
			}
		}
		if f.cacheable {
			ttl := rc.ResolveRequestTTL(req.RouteTTL, resp.Header, req.HasQuery)
			if ttl > 0 {
				_, _ = rc.cache.Store(ctx, tok, req.Key, req.Path, resp, ttl)
			} else {
				// TTL zero means bypass: deliver to the leader only.
				f.cacheable = false
			}
		}
	}
	rc.mu.Lock()
	delete(rc.flights, req.Key)
	rc.mu.Unlock()
	close(f.done)
}

func safeLoad(ctx context.Context, loader LoaderFunc) (resp *cache.CachedResponse, err error) {
	defer func() {
		if r := recover(); r != nil {
			resp, err = nil, errors.New("singleflight: loader panicked")
		}
	}()
	return loader(ctx)
}

// InFlight reports the number of live flights (for tests and metrics).
func (rc *RequestCoalescer) InFlight() int {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return len(rc.flights)
}
