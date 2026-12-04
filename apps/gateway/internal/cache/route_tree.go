package cache

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync/atomic"
)

// RouteAction is what the pipeline does with a request.
type RouteAction int

// Actions.
const (
	ActionBypass RouteAction = iota
	ActionServeFromCache
)

// RouteRule is one `template_routes` row.
type RouteRule struct {
	Pattern    string
	CacheMode  string
	TTLSeconds int
}

// RouteDecision is the resolved policy for one request.
type RouteDecision struct {
	Action     RouteAction
	CacheMode  string
	TTLSeconds int
	// StripTokens asks the pipeline to apply the Public_Shell token strip.
	StripTokens bool
	// KeepCredentials is true when the upstream request must carry credentials unchanged.
	KeepCredentials bool
	// Reserved is true for the never-cached prefixes.
	Reserved bool
	// PublicEdge is true for the opt-in anonymous public read endpoints
	// (/api/posts, /api/search and /_next/static/*).
	PublicEdge bool
	// CapToUpstreamTTL asks the TTL resolver to use min(TTLSeconds, upstream s-maxage/max-age).
	CapToUpstreamTTL bool
}

// Public edge cache policy (design S7).
const (
	postsEdgeTTLSeconds  = 60
	searchEdgeTTLSeconds = 60
	staticEdgeTTLSeconds = 3600
	maxPublicEdgeQuery   = 2048
	staticAssetPrefix    = "/_next/static/"
)

// matchPublicEdge handles the allowlisted anonymous public read endpoints.
// handled is false for every other path. A handled path that fails any
// condition returns a reserved bypass decision, never a cache decision.
func matchPublicEdge(r *http.Request, canon string) (d RouteDecision, handled bool) {
	var ttl int
	capUp := false
	switch {
	case canon == "/api/posts":
		ttl = postsEdgeTTLSeconds
	case canon == "/api/search":
		ttl, capUp = searchEdgeTTLSeconds, true
	case strings.HasPrefix(canon, staticAssetPrefix) && len(canon) > len(staticAssetPrefix):
		ttl = staticEdgeTTLSeconds
	default:
		return RouteDecision{}, false
	}
	bypass := RouteDecision{Action: ActionBypass, CacheMode: RenderAlwaysBypass, KeepCredentials: true, Reserved: true}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return bypass, true
	}
	if r.Header.Get("Range") != "" || IsAuthenticatedRequest(r) || IsPreviewRequest(r) || len(r.URL.RawQuery) > maxPublicEdgeQuery {
		return bypass, true
	}
	if r.URL.RawQuery != "" {
		q, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil {
			return bypass, true
		}
		for k := range q {
			if strings.EqualFold(k, "draft") || strings.EqualFold(k, "preview") {
				return bypass, true
			}
		}
	}
	return RouteDecision{Action: ActionServeFromCache, CacheMode: RenderPublicCached, TTLSeconds: ttl, PublicEdge: true, CapToUpstreamTTL: capUp}, true
}

// reservedPrefixes always bypass and keep credentials.
var reservedPrefixes = []string{"/admin", "/api", "/setup", "/__preview", "/cart", "/checkout", "/login", "/_next", "/_themes", "/_plugins", "/internal"}

// Route tree errors.
var (
	ErrInvalidRoutePattern = errors.New("cache: invalid route pattern")
	ErrOverlappingRoute    = errors.New("cache: overlapping route pattern")
	ErrInvalidCacheMode    = errors.New("cache: invalid cache_mode")
)

type routeNode struct {
	children map[string]*routeNode
	param    *routeNode
	rule     *RouteRule
	wildcard *RouteRule
}

type routeSnapshot struct {
	root *routeNode
	// bypassAll is the fail-closed state before any successful load.
	bypassAll bool
}

// RouteTree is a pure matcher swapped atomically behind one pointer.
type RouteTree struct{ snap atomic.Pointer[routeSnapshot] }

// NewRouteTree starts fail-closed: everything bypasses until rules are loaded.
func NewRouteTree() *RouteTree {
	t := &RouteTree{}
	t.snap.Store(&routeSnapshot{bypassAll: true})
	return t
}

// FailClosed swaps in the bypass-everything snapshot.
func (t *RouteTree) FailClosed() { t.snap.Store(&routeSnapshot{bypassAll: true}) }

// HasSnapshot reports whether rules were ever loaded successfully.
func (t *RouteTree) HasSnapshot() bool { return !t.snap.Load().bypassAll }

// IsReservedPath reports whether the canonical path is under a reserved prefix.
func IsReservedPath(p string) bool {
	p = strings.ToLower(p)
	for _, pre := range reservedPrefixes {
		if p == pre || strings.HasPrefix(p, pre+"/") {
			return true
		}
	}
	return false
}

func validCacheMode(m string) bool {
	return m == RenderPublicCached || m == RenderCompleteSSR || m == RenderAlwaysBypass
}

func splitPattern(p string) ([]string, error) {
	if !strings.HasPrefix(p, "/") || strings.Contains(p, "//") || len(p) > 512 {
		return nil, ErrInvalidRoutePattern
	}
	if p == "/" {
		return nil, nil
	}
	p = strings.TrimSuffix(p, "/")
	segs := strings.Split(p[1:], "/")
	for i, s := range segs {
		switch {
		case s == "" || s == "." || s == "..":
			return nil, ErrInvalidRoutePattern
		case s == "*":
			if i != len(segs)-1 {
				return nil, ErrInvalidRoutePattern
			}
		case strings.HasPrefix(s, ":"):
			if len(s) < 2 || !isParamName(s[1:]) {
				return nil, ErrInvalidRoutePattern
			}
		case strings.ContainsAny(s, "*:?#%\\ \x00"):
			return nil, ErrInvalidRoutePattern
		}
	}
	return segs, nil
}

func isParamName(s string) bool {
	for i, c := range s {
		ok := c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (i > 0 && c >= '0' && c <= '9')
		if !ok {
			return false
		}
	}
	return s != ""
}

// ReplaceRules validates and builds the full tree, then swaps it atomically.
// Any invalid or overlapping rule rejects the whole set and leaves the old tree.
func (t *RouteTree) ReplaceRules(rules []RouteRule) error {
	root := &routeNode{}
	for i := range rules {
		r := rules[i]
		if !validCacheMode(r.CacheMode) || r.TTLSeconds < 0 {
			return ErrInvalidCacheMode
		}
		segs, err := splitPattern(r.Pattern)
		if err != nil {
			return fmt.Errorf("%w: %q", err, r.Pattern)
		}
		if first := "/" + strings.Join(segs, "/"); IsReservedPath(first) && len(segs) > 0 {
			return fmt.Errorf("%w: %q is under a reserved prefix", ErrInvalidRoutePattern, r.Pattern)
		}
		node := root
		wildcard := false
		for _, s := range segs {
			switch {
			case s == "*":
				wildcard = true
			case strings.HasPrefix(s, ":"):
				if node.param == nil {
					node.param = &routeNode{}
				}
				node = node.param
			default:
				if node.children == nil {
					node.children = map[string]*routeNode{}
				}
				c := node.children[s]
				if c == nil {
					c = &routeNode{}
					node.children[s] = c
				}
				node = c
			}
		}
		rc := r
		if wildcard {
			if node.wildcard != nil {
				return fmt.Errorf("%w: %q", ErrOverlappingRoute, r.Pattern)
			}
			node.wildcard = &rc
		} else {
			if node.rule != nil {
				return fmt.Errorf("%w: %q", ErrOverlappingRoute, r.Pattern)
			}
			node.rule = &rc
		}
	}
	t.snap.Store(&routeSnapshot{root: root})
	return nil
}

func matchNode(n *routeNode, segs []string, i int) *RouteRule {
	if i == len(segs) {
		return n.rule
	}
	if c := n.children[segs[i]]; c != nil {
		if r := matchNode(c, segs, i+1); r != nil {
			return r
		}
	}
	if n.param != nil {
		if r := matchNode(n.param, segs, i+1); r != nil {
			return r
		}
	}
	return n.wildcard
}

// CanonicalPath cleans the decoded request path.
func CanonicalPath(r *http.Request) string {
	p := r.URL.Path
	if p == "" {
		return "/"
	}
	return path.Clean("/" + p)
}

// Match resolves the policy for r without any I/O.
func (t *RouteTree) Match(r *http.Request) RouteDecision {
	bypass := RouteDecision{Action: ActionBypass, CacheMode: RenderAlwaysBypass, KeepCredentials: true}
	snap := t.snap.Load()
	canon := CanonicalPath(r)
	if d, ok := matchPublicEdge(r, canon); ok {
		return d
	}
	if IsReservedPath(canon) {
		bypass.Reserved = true
		return bypass
	}
	if snap.bypassAll || r.Method != http.MethodGet || r.Header.Get("Range") != "" || IsPreviewRequest(r) {
		return bypass
	}
	var rule *RouteRule
	if snap.root != nil {
		segs := []string(nil)
		if canon != "/" {
			segs = strings.Split(canon[1:], "/")
		}
		rule = matchNode(snap.root, segs, 0)
	}
	mode, ttl := RenderPublicCached, 0
	if rule != nil {
		mode, ttl = rule.CacheMode, rule.TTLSeconds
	}
	switch mode {
	case RenderAlwaysBypass, RenderCompleteSSR:
		bypass.CacheMode, bypass.TTLSeconds = mode, ttl
		return bypass
	}
	d := RouteDecision{Action: ActionServeFromCache, CacheMode: RenderPublicCached, TTLSeconds: ttl}
	if IsAuthenticatedRequest(r) {
		if rule == nil {
			// An unconfigured route never serves an authenticated user from cache.
			bypass.TTLSeconds = ttl
			bypass.CacheMode = RenderPublicCached
			return bypass
		}
		d.StripTokens = true
	}
	return d
}

// ShouldCacheUpstreamResponse applies the origin's X-Render-Mode on top of the route policy.
func ShouldCacheUpstreamResponse(h http.Header) bool {
	switch strings.ToLower(strings.TrimSpace(h.Get("X-Render-Mode"))) {
	case RenderCompleteSSR, RenderAlwaysBypass, RenderPrivate:
		return false
	}
	return true
}
