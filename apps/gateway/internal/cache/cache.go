package cache

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/maypok86/otter/v2"
)

// Cache defaults.
const (
	DefaultMaxInFlightBytes = 32 << 20
	DefaultRefreshWorkers   = 64
	DefaultRefreshTimeout   = 10 * time.Second
	l1EntryOverhead         = 512
	maxPathIndexKeys        = 1024
	patRevL2Key             = "patrevs:v1"
	pathIndexTTL            = 24 * time.Hour
	revocationRetention     = 24 * time.Hour
	maxRevocations          = 4096
	// StaleGraceWindow is how long past its TTL an entry is still served (stale)
	// while one background refresh runs.
	StaleGraceWindow = 30 * time.Second
	liveSlotMarker   = "data-live-slot-token"
)

// publicAPIPaths are the anonymous public read endpoints cached at the edge.
// Any url purge also invalidates every cached variant of these paths.
var publicAPIPaths = []string{"/api/posts", "/api/search"}

// CacheLookupMeta describes a GetReadOnly hit.
type CacheLookupMeta struct {
	Hit   bool
	Stale bool
	// Tier is "l1" or "l2" on a hit.
	Tier string
}

// ErrCacheClosed is returned after Close.
var ErrCacheClosed = errors.New("cache: closed")

// RefreshFunc fetches a fresh response for a stale key. It runs on a detached,
// bounded context, so it must not capture the original request context.
type RefreshFunc func(ctx context.Context) (*CachedResponse, time.Duration, error)

// TwoTierConfig configures a TwoTierCache.
type TwoTierConfig struct {
	CacheMaxMB int
	// L2 is optional. The caller closes it.
	L2 L2CacheStore
	// Versions persists the global version. Nil keeps it in memory only.
	Versions VersionStore
	// VersionPollInterval re-reads a shared Versions store (Mode A). Zero disables polling.
	VersionPollInterval   time.Duration
	MaxEntryBytes         int
	MaxInFlightBytes      int64
	MaxRefreshConcurrency int
	RefreshTimeout        time.Duration
	// Now reads the time for TTL and stale-grace checks. Nil uses time.Now.
	Now func() time.Time
}

// CacheLookupResult is the outcome of a Lookup.
type CacheLookupResult struct {
	Resp  *CachedResponse
	Hit   bool
	Stale bool
	// Tier is "l1" or "l2" on a hit.
	Tier string
}

// CacheStats is a point-in-time snapshot for metrics.
type CacheStats struct {
	Hits          uint64
	Misses        uint64
	Evictions     uint64
	SWRHits       uint64
	L2Hits        uint64
	RAMBytes      uint64
	Entries       int
	InFlightBytes int64
	GlobalVersion uint64
}

// LoadToken is taken before an origin load starts and fences the store.
type LoadToken struct {
	Version uint64
	Stamp   int64
}

type patternRevocation struct {
	pattern string
	stamp   int64
}

// TwoTierCache is an otter/v2 W-TinyLFU L1 over an optional L2 with struct-level
// O(1) stale-while-revalidate. Entries are immutable once stored.
type TwoTierCache struct {
	cfg TwoTierConfig
	l1  *otter.Cache[string, *CachedResponse]
	l2  L2CacheStore

	version  atomic.Uint64
	lastStmp atomic.Int64

	revMu   sync.RWMutex
	pathRev map[string]int64
	patRevs []patternRevocation

	idxMu    sync.Mutex
	pathKeys map[string]map[string]struct{}
	l2idxMu  sync.Mutex
	patL2Mu  sync.Mutex

	refMu      sync.Mutex
	refreshing map[string]struct{}
	refSem     chan struct{}
	wg         sync.WaitGroup

	inflight                                 atomic.Int64
	hits, misses, evictions, swrHits, l2Hits atomic.Uint64

	// clock reads the time for TTL and grace checks (replaced in tests).
	clock func() time.Time

	stop   chan struct{}
	closed atomic.Bool
	once   sync.Once
}

// NewTwoTierCache builds the cache and loads the persisted global version.
func NewTwoTierCache(cfg TwoTierConfig) (*TwoTierCache, error) {
	if cfg.CacheMaxMB < 1 {
		return nil, errors.New("cache: CacheMaxMB must be at least 1")
	}
	if cfg.MaxEntryBytes <= 0 {
		cfg.MaxEntryBytes = DefaultMaxEntryBytes
	}
	if cfg.MaxInFlightBytes <= 0 {
		cfg.MaxInFlightBytes = DefaultMaxInFlightBytes
	}
	if cfg.MaxRefreshConcurrency <= 0 {
		cfg.MaxRefreshConcurrency = DefaultRefreshWorkers
	}
	if cfg.RefreshTimeout <= 0 {
		cfg.RefreshTimeout = DefaultRefreshTimeout
	}
	c := &TwoTierCache{
		cfg: cfg, l2: cfg.L2, pathRev: map[string]int64{}, pathKeys: map[string]map[string]struct{}{},
		refreshing: map[string]struct{}{}, refSem: make(chan struct{}, cfg.MaxRefreshConcurrency), stop: make(chan struct{}),
		clock: time.Now,
	}
	if cfg.Now != nil {
		c.clock = cfg.Now
	}
	l1, err := otter.New(&otter.Options[string, *CachedResponse]{
		MaximumWeight: uint64(cfg.CacheMaxMB) << 20,
		Weigher:       func(k string, v *CachedResponse) uint32 { return entryWeight(k, v) },
		ExpiryCalculator: otter.ExpiryCreatingFunc(func(e otter.Entry[string, *CachedResponse]) time.Duration {
			return remaining(e.Value)
		}),
		OnDeletion: c.onDeletion,
	})
	if err != nil {
		return nil, errors.New("cache: cannot build the L1 cache")
	}
	c.l1 = l1
	c.loadPersistedPatternRevocations()
	if cfg.Versions != nil {
		v, err := cfg.Versions.Current(context.Background())
		if err != nil {
			return nil, err
		}
		c.version.Store(v)
		if cfg.VersionPollInterval > 0 {
			c.wg.Add(1)
			go c.pollVersion()
		}
	}
	return c, nil
}

func remaining(r *CachedResponse) time.Duration {
	if r.ExpiresAtUnixNano == 0 {
		return time.Hour
	}
	d := time.Duration(r.ExpiresAtUnixNano-time.Now().UnixNano()) + StaleGraceWindow
	if d < time.Millisecond {
		return time.Millisecond
	}
	return d
}

func entryWeight(key string, r *CachedResponse) uint32 {
	n := len(key) + len(r.Body) + len(r.Path) + l1EntryOverhead
	for k, vs := range r.Header {
		n += len(k)
		for _, v := range vs {
			n += len(v)
		}
	}
	if n > 1<<31 {
		n = 1 << 31
	}
	return uint32(n)
}

func (c *TwoTierCache) onDeletion(e otter.DeletionEvent[string, *CachedResponse]) {
	if e.Cause == otter.CauseReplacement {
		return
	}
	if e.Cause == otter.CauseOverflow {
		c.evictions.Add(1)
	}
	if e.Value == nil {
		return
	}
	c.idxMu.Lock()
	if set := c.pathKeys[e.Value.Path]; set != nil {
		delete(set, e.Key)
		if len(set) == 0 {
			delete(c.pathKeys, e.Value.Path)
		}
	}
	c.idxMu.Unlock()
}

// nextStamp returns a strictly increasing nanosecond stamp.
func (c *TwoTierCache) nextStamp() int64 {
	for {
		last := c.lastStmp.Load()
		now := time.Now().UnixNano()
		if now <= last {
			now = last + 1
		}
		if c.lastStmp.CompareAndSwap(last, now) {
			return now
		}
	}
}

// GlobalVersion returns the current struct-level version.
func (c *TwoTierCache) GlobalVersion() uint64 { return c.version.Load() }

// Begin snapshots the version and revocation stamp before an origin load.
func (c *TwoTierCache) Begin() LoadToken {
	return LoadToken{Version: c.version.Load(), Stamp: c.nextStamp()}
}

// revokedAfter reports whether path was hard-revoked after stamp.
func (c *TwoTierCache) revokedAfter(path string, stamp int64) bool {
	c.revMu.RLock()
	defer c.revMu.RUnlock()
	if s, ok := c.pathRev[path]; ok && s > stamp {
		return true
	}
	for _, p := range c.patRevs {
		if p.stamp > stamp && PathMatchesPattern(p.pattern, path) {
			return true
		}
	}
	return false
}

// usable reports whether r may be served. expired is true inside the grace
// window after the TTL: the entry is served stale and refreshed once.
func (c *TwoTierCache) usable(r *CachedResponse, now int64) (ok, expired bool) {
	if r.ExpiresAtUnixNano != 0 {
		if now >= r.ExpiresAtUnixNano+int64(StaleGraceWindow) {
			return false, false
		}
		expired = now >= r.ExpiresAtUnixNano
	}
	return !c.revokedAfter(r.Path, r.StoredAtUnixNano), expired
}

// readOnlyView returns a shallow view of a stored entry. The body is
// capacity-clamped and the header map is shared: callers must treat both as
// read-only and copy before changing anything.
func readOnlyView(r *CachedResponse) *CachedResponse {
	out := *r
	out.Body = r.Body[:len(r.Body):len(r.Body)]
	return &out
}

// Lookup serves L1, then L2 (promoting into L1). A hit older than the global
// version is returned with Stale set and refreshed once in the background.
//
// The returned response is a zero-copy, read-only view (shared header map,
// capacity-clamped body). Copy before mutating.
func (c *TwoTierCache) Lookup(ctx context.Context, key string, refresh RefreshFunc) CacheLookupResult {
	if c.closed.Load() {
		return CacheLookupResult{}
	}
	now := c.clock().UnixNano()
	if r, ok := c.l1.GetIfPresent(key); ok {
		if ok2, expired := c.usable(r, now); ok2 {
			return c.hit(key, r, "l1", expired, refresh)
		}
		c.l1.Invalidate(key)
	}
	if c.l2 != nil {
		if r, ok, err := c.l2.Get(ctx, key); err == nil && ok {
			if ok2, expired := c.usable(r, now); ok2 {
				c.l2Hits.Add(1)
				r.HasLiveSlots = bytes.Contains(r.Body, []byte(liveSlotMarker))
				c.putL1(key, r)
				return c.hit(key, r, "l2", expired, refresh)
			}
			_ = c.l2.Delete(ctx, key)
		}
	}
	c.misses.Add(1)
	return CacheLookupResult{}
}

// GetReadOnly is Lookup without a refresh function: the same zero-copy hit
// path, grace window and revocation checks, and no background refresh.
func (c *TwoTierCache) GetReadOnly(ctx context.Context, key string) (*CachedResponse, CacheLookupMeta) {
	res := c.Lookup(ctx, key, nil)
	if !res.Hit {
		return nil, CacheLookupMeta{}
	}
	return res.Resp, CacheLookupMeta{Hit: true, Stale: res.Stale, Tier: res.Tier}
}

func (c *TwoTierCache) hit(key string, r *CachedResponse, tier string, expired bool, refresh RefreshFunc) CacheLookupResult {
	c.hits.Add(1)
	stale := expired || r.Version < c.version.Load()
	if stale {
		c.swrHits.Add(1)
		c.startRefresh(key, r.Path, refresh)
	}
	return CacheLookupResult{Resp: readOnlyView(r), Hit: true, Stale: stale, Tier: tier}
}

func (c *TwoTierCache) putL1(key string, r *CachedResponse) {
	c.idxMu.Lock()
	set := c.pathKeys[r.Path]
	if set == nil {
		set = map[string]struct{}{}
		c.pathKeys[r.Path] = set
	}
	set[key] = struct{}{}
	c.idxMu.Unlock()
	c.l1.Set(key, r)
}

func (c *TwoTierCache) startRefresh(key, path string, refresh RefreshFunc) {
	if refresh == nil || c.closed.Load() {
		return
	}
	c.refMu.Lock()
	if _, busy := c.refreshing[key]; busy {
		c.refMu.Unlock()
		return
	}
	select {
	case c.refSem <- struct{}{}:
	default:
		c.refMu.Unlock()
		return
	}
	c.refreshing[key] = struct{}{}
	c.wg.Add(1)
	c.refMu.Unlock()
	go func() {
		defer c.wg.Done()
		defer func() {
			c.refMu.Lock()
			delete(c.refreshing, key)
			c.refMu.Unlock()
			<-c.refSem
		}()
		ctx, cancel := context.WithTimeout(context.Background(), c.cfg.RefreshTimeout)
		defer cancel()
		go func() {
			select {
			case <-c.stop:
				cancel()
			case <-ctx.Done():
			}
		}()
		tok := c.Begin()
		resp, ttl, err := refresh(ctx)
		if err != nil || resp == nil {
			return
		}
		if resp.Path != "" {
			path = resp.Path
		}
		// Keep the stale entry's path when the loader reports none, so the
		// refreshed entry stays reachable by path and pattern invalidation.
		_, _ = c.Store(ctx, tok, key, path, resp, ttl)
	}()
}

// Store writes a freshly loaded response unless a version bump or a hard
// revocation happened after tok was taken. It reports whether the entry was kept.
func (c *TwoTierCache) Store(ctx context.Context, tok LoadToken, key, path string, resp *CachedResponse, ttl time.Duration) (bool, error) {
	if c.closed.Load() {
		return false, ErrCacheClosed
	}
	if ttl <= 0 || resp == nil {
		return false, nil
	}
	if len(resp.Body) > c.cfg.MaxEntryBytes {
		return false, ErrEntryTooLarge
	}
	if tok.Version != c.version.Load() || c.revokedAfter(path, tok.Stamp) {
		return false, nil
	}
	e := resp.Clone()
	e.Body = e.Body[:len(e.Body):len(e.Body)]
	e.HasLiveSlots = bytes.Contains(e.Body, []byte(liveSlotMarker))
	e.SchemaVersion = CachedResponseSchemaVersion
	e.Version = tok.Version
	e.Path = path
	e.StoredAtUnixNano = c.nextStamp()
	e.ExpiresAtUnixNano = c.clock().Add(ttl).UnixNano()
	c.putL1(key, e)
	if c.revokedAfter(path, tok.Stamp) || tok.Version != c.version.Load() {
		c.l1.Invalidate(key)
		return false, nil
	}
	if c.l2 != nil {
		if err := c.l2.Set(ctx, key, e, ttl); err == nil {
			c.addL2Index(ctx, path, key)
		}
		if c.revokedAfter(path, tok.Stamp) {
			_ = c.l2.Delete(ctx, key)
			c.l1.Invalidate(key)
			return false, nil
		}
	}
	return true, nil
}

func l2IndexKey(path string) string { return "pathidx:" + path }

func (c *TwoTierCache) readL2Index(ctx context.Context, path string) ([]string, error) {
	r, ok, err := c.l2.Get(ctx, l2IndexKey(path))
	if err != nil || !ok {
		return nil, err
	}
	var keys []string
	if json.Unmarshal(r.Body, &keys) != nil {
		return nil, nil
	}
	return keys, nil
}

// addL2Index records key under its path so a hard invalidation can find L2 variants.
func (c *TwoTierCache) addL2Index(ctx context.Context, path, key string) {
	c.l2idxMu.Lock()
	defer c.l2idxMu.Unlock()
	keys, err := c.readL2Index(ctx, path)
	if err != nil {
		return
	}
	for _, k := range keys {
		if k == key {
			return
		}
	}
	keys = append(keys, key)
	if len(keys) > maxPathIndexKeys {
		// Drop the oldest variants from L2 too, so no entry stays live in L2
		// while missing from the index that hard invalidation relies on.
		for _, old := range keys[:len(keys)-maxPathIndexKeys] {
			_ = c.l2.Delete(ctx, old)
		}
		keys = keys[len(keys)-maxPathIndexKeys:]
	}
	body, _ := json.Marshal(keys)
	_ = c.l2.Set(ctx, l2IndexKey(path), &CachedResponse{StatusCode: http.StatusOK, Body: body, Path: path}, pathIndexTTL)
}

// BumpGlobalVersion marks every entry stale in O(1) without removing a key.
// A failure to persist or share the new version is returned, so the caller
// does not answer 2xx.
func (c *TwoTierCache) BumpGlobalVersion(ctx context.Context) error {
	if c.cfg.Versions != nil {
		v, err := c.cfg.Versions.Bump(ctx)
		if err != nil {
			return err
		}
		c.raiseVersion(v)
		return nil
	}
	c.version.Add(1)
	return nil
}

func (c *TwoTierCache) raiseVersion(v uint64) {
	for {
		cur := c.version.Load()
		if v <= cur || c.version.CompareAndSwap(cur, v) {
			return
		}
	}
}

func (c *TwoTierCache) pollVersion() {
	defer c.wg.Done()
	t := time.NewTicker(c.cfg.VersionPollInterval)
	defer t.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-t.C:
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			if v, err := c.cfg.Versions.Current(ctx); err == nil {
				c.raiseVersion(v)
			}
			cancel()
		}
	}
}

// InvalidateURLs hard-revokes paths: it removes every rsc, query, host and Vary
// variant from L1 and L2, and fences in-flight loads so they cannot repopulate
// a key. An L2 failure is returned. Query strings in paths are ignored.
func (c *TwoTierCache) InvalidateURLs(ctx context.Context, paths []string) error {
	var errs []error
	if len(paths) > 0 {
		paths = append(append(make([]string, 0, len(paths)+len(publicAPIPaths)), paths...), publicAPIPaths...)
	}
	for _, p := range paths {
		if i := strings.IndexAny(p, "?#"); i >= 0 {
			p = p[:i]
		}
		if p == "" {
			continue
		}
		c.recordRevocation(p, false)
		c.idxMu.Lock()
		keys := make([]string, 0, len(c.pathKeys[p]))
		for k := range c.pathKeys[p] {
			keys = append(keys, k)
		}
		c.idxMu.Unlock()
		for _, k := range keys {
			c.l1.Invalidate(k)
		}
		if c.l2 != nil {
			if err := c.deleteL2Variants(ctx, p, keys); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// InvalidateRoutePatterns hard-revokes every path that matches a route pattern
// (literals, :param segments and a trailing /*). Cached variants known to L1 and
// the L2 path index are deleted, and a revocation fence hides any other matching
// entry (for example one that only L2 still holds) from every later read and
// from in-flight loads. An L2 failure is returned.
func (c *TwoTierCache) InvalidateRoutePatterns(ctx context.Context, patterns []string) error {
	var errs []error
	recorded := false
	// Fences are recorded in memory first and persisted once after the loop.
	// Deletes below do not depend on the persisted copy.
	for _, pat := range patterns {
		if _, err := splitPattern(pat); err != nil {
			errs = append(errs, err)
			continue
		}
		c.recordRevocation(pat, true)
		recorded = true
		c.idxMu.Lock()
		type hit struct {
			path string
			keys []string
		}
		var hits []hit
		for path, set := range c.pathKeys {
			if !PathMatchesPattern(pat, path) {
				continue
			}
			keys := make([]string, 0, len(set))
			for k := range set {
				keys = append(keys, k)
			}
			hits = append(hits, hit{path, keys})
		}
		c.idxMu.Unlock()
		for _, h := range hits {
			for _, k := range h.keys {
				c.l1.Invalidate(k)
			}
			if c.l2 != nil {
				if err := c.deleteL2Variants(ctx, h.path, h.keys); err != nil {
					errs = append(errs, err)
				}
			}
		}
	}
	if recorded {
		if err := c.persistPatternRevocations(ctx); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (c *TwoTierCache) deleteL2Variants(ctx context.Context, path string, l1Keys []string) error {
	c.l2idxMu.Lock()
	defer c.l2idxMu.Unlock()
	indexed, err := c.readL2Index(ctx, path)
	var errs []error
	if err != nil {
		errs = append(errs, err)
	}
	seen := map[string]struct{}{}
	for _, k := range append(indexed, l1Keys...) {
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}
		if derr := c.l2.Delete(ctx, k); derr != nil {
			errs = append(errs, derr)
		}
	}
	if derr := c.l2.Delete(ctx, l2IndexKey(path)); derr != nil {
		errs = append(errs, derr)
	}
	return errors.Join(errs...)
}

type persistedRevocation struct {
	Pattern string `json:"p"`
	Stamp   int64  `json:"s"`
}

// persistPatternRevocations writes the pattern fences to L2 so they survive a
// restart. Only the L2 store is touched, never L1.
func (c *TwoTierCache) persistPatternRevocations(ctx context.Context) error {
	if c.l2 == nil {
		return nil
	}
	c.patL2Mu.Lock()
	defer c.patL2Mu.Unlock()
	c.revMu.RLock()
	list := make([]persistedRevocation, 0, len(c.patRevs))
	for _, p := range c.patRevs {
		list = append(list, persistedRevocation{Pattern: p.pattern, Stamp: p.stamp})
	}
	c.revMu.RUnlock()
	// Merge with the stored list so peers sharing one L2 keep each other's
	// fences. Read-modify-write is not atomic across gateways, but it narrows
	// the loss window from "any peer write" to "concurrent peer writes".
	if r, ok, gerr := c.l2.Get(ctx, patRevL2Key); gerr == nil && ok {
		var stored []persistedRevocation
		if json.Unmarshal(r.Body, &stored) == nil {
			cutoff := time.Now().UnixNano() - int64(revocationRetention)
			have := make(map[persistedRevocation]struct{}, len(list))
			for _, e := range list {
				have[e] = struct{}{}
			}
			for _, e := range stored {
				if _, dup := have[e]; !dup && e.Stamp >= cutoff {
					list = append(list, e)
				}
			}
			if len(list) > maxRevocations {
				sort.Slice(list, func(i, j int) bool { return list[i].Stamp < list[j].Stamp })
				list = list[len(list)-maxRevocations:]
			}
		}
	}
	body, err := json.Marshal(list)
	if err != nil {
		return err
	}
	return c.l2.Set(ctx, patRevL2Key, &CachedResponse{StatusCode: http.StatusOK, Body: body}, revocationRetention)
}

// loadPersistedPatternRevocations restores pattern fences recorded before a restart.
func (c *TwoTierCache) loadPersistedPatternRevocations() {
	if c.l2 == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	r, ok, err := c.l2.Get(ctx, patRevL2Key)
	if err != nil || !ok {
		return
	}
	var list []persistedRevocation
	if json.Unmarshal(r.Body, &list) != nil {
		return
	}
	cutoff := time.Now().UnixNano() - int64(revocationRetention)
	c.revMu.Lock()
	for _, p := range list {
		if p.Stamp >= cutoff {
			c.patRevs = append(c.patRevs, patternRevocation{pattern: p.Pattern, stamp: p.Stamp})
		}
	}
	c.revMu.Unlock()
}

func (c *TwoTierCache) recordRevocation(target string, pattern bool) {
	stamp := c.nextStamp()
	c.revMu.Lock()
	defer c.revMu.Unlock()
	cutoff := stamp - int64(revocationRetention)
	if pattern {
		c.patRevs = append(c.patRevs, patternRevocation{pattern: target, stamp: stamp})
		if len(c.patRevs) > maxRevocations {
			c.patRevs = c.patRevs[len(c.patRevs)-maxRevocations:]
		}
	} else {
		c.pathRev[target] = stamp
	}
	if len(c.pathRev) > maxRevocations {
		for p, s := range c.pathRev {
			if s < cutoff {
				delete(c.pathRev, p)
			}
		}
	}
	kept := c.patRevs[:0]
	for _, p := range c.patRevs {
		if p.stamp >= cutoff {
			kept = append(kept, p)
		}
	}
	c.patRevs = kept
}

// AcquireInFlight reserves bytes of in-flight payload. It is capped separately
// from the L1 weight.
func (c *TwoTierCache) AcquireInFlight(n int64) (release func(), ok bool) {
	if n < 0 {
		n = 0
	}
	if c.inflight.Add(n) > c.cfg.MaxInFlightBytes {
		c.inflight.Add(-n)
		return nil, false
	}
	var once sync.Once
	return func() { once.Do(func() { c.inflight.Add(-n) }) }, true
}

// Stats returns a metrics snapshot.
func (c *TwoTierCache) Stats() CacheStats {
	c.l1.CleanUp()
	return CacheStats{
		Hits: c.hits.Load(), Misses: c.misses.Load(), Evictions: c.evictions.Load(), SWRHits: c.swrHits.Load(),
		L2Hits: c.l2Hits.Load(), RAMBytes: c.l1.WeightedSize(), Entries: c.l1.EstimatedSize(),
		InFlightBytes: c.inflight.Load(), GlobalVersion: c.version.Load(),
	}
}

// Close stops background work. It is idempotent. The caller closes L2.
func (c *TwoTierCache) Close() {
	c.once.Do(func() {
		c.closed.Store(true)
		close(c.stop)
		c.wg.Wait()
		c.l1.StopAllGoroutines()
	})
}

// PathMatchesPattern reports whether a canonical path matches a route pattern
// made of literals, :param segments and a trailing /*.
func PathMatchesPattern(pattern, path string) bool {
	ps := strings.Split(strings.Trim(pattern, "/"), "/")
	xs := strings.Split(strings.Trim(path, "/"), "/")
	if pattern == "/" {
		return path == "/"
	}
	for i, p := range ps {
		if p == "*" && i == len(ps)-1 {
			return len(xs) > i
		}
		if i >= len(xs) {
			return false
		}
		if strings.HasPrefix(p, ":") {
			continue
		}
		if p != xs[i] {
			return false
		}
	}
	return len(ps) == len(xs)
}
