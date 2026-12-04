package proxy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// proxyBufferSize is the size of each pooled ReverseProxy copy buffer.
const proxyBufferSize = 32 << 10

type bufferPool struct{ p sync.Pool }

func newBufferPool() *bufferPool {
	return &bufferPool{p: sync.Pool{New: func() any { b := make([]byte, proxyBufferSize); return &b }}}
}

// Get implements httputil.BufferPool.
func (b *bufferPool) Get() []byte { return *(b.p.Get().(*[]byte)) }

// Put implements httputil.BufferPool.
func (b *bufferPool) Put(buf []byte) {
	if cap(buf) != proxyBufferSize {
		return
	}
	buf = buf[:proxyBufferSize]
	b.p.Put(&buf)
}

// NewDefaultUpstreamTransport is the tuned upstream pool: no environment proxy,
// 256 idle connections per upstream, HTTP/1.1 only and no transparent compression.
func NewDefaultUpstreamTransport() *http.Transport {
	return &http.Transport{
		Proxy:                 nil,
		MaxIdleConns:          2048,
		MaxIdleConnsPerHost:   256,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
		ForceAttemptHTTP2:     false,
		DisableCompression:    true,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
	}
}

// Proxy errors.
var (
	ErrCaptureTooLarge = errors.New("proxy: response is too large or not capturable")
	ErrInvalidHost     = errors.New("proxy: invalid host")
)

// ProxyOptions configures the reverse proxy.
type ProxyOptions struct {
	// AllowedHosts are the configured authorities (host or host:port). A request
	// Host outside this set is rejected with 421. An empty set rejects everything.
	AllowedHosts []string
	// Transport defaults to a pooled http.Transport without compression.
	Transport http.RoundTripper
}

// ReverseProxyHandler forwards requests to the UpstreamPool using Rewrite only.
type ReverseProxyHandler struct {
	pool    *UpstreamPool
	opts    ProxyOptions
	allowed map[string]string // normalized authority -> canonical authority
	rp      *httputil.ReverseProxy
	rt      http.RoundTripper
}

type ctxKey int

type captureKey struct{}

// UpstreamCapture lets an outer middleware learn which worker served a request.
type UpstreamCapture struct{ port atomic.Int32 }

// WithUpstreamCapture returns a context carrying a fresh capture.
func WithUpstreamCapture(ctx context.Context) (context.Context, *UpstreamCapture) {
	c := &UpstreamCapture{}
	return context.WithValue(ctx, captureKey{}, c), c
}

// UpstreamCaptureFrom returns the capture in ctx or nil.
func UpstreamCaptureFrom(ctx context.Context) *UpstreamCapture {
	c, _ := ctx.Value(captureKey{}).(*UpstreamCapture)
	return c
}

func (c *UpstreamCapture) record(n *UpstreamNode) {
	if n == nil || n.URL == nil {
		return
	}
	if p, err := strconv.Atoi(n.URL.Port()); err == nil && p > 0 && p <= 65535 {
		c.port.Store(int32(p))
	}
}

// Port returns the upstream worker port, or 0 when no worker served the request.
func (c *UpstreamCapture) Port() int {
	if c == nil {
		return 0
	}
	return int(c.port.Load())
}

const (
	ctxNode ctxKey = iota
	ctxAuthority
)

// NewReverseProxyHandler builds the handler.
func NewReverseProxyHandler(pool *UpstreamPool, opts ProxyOptions) *ReverseProxyHandler {
	h := &ReverseProxyHandler{pool: pool, opts: opts, allowed: map[string]string{}}
	for _, a := range opts.AllowedHosts {
		if n, ok := normalizeAuthority(a); ok {
			h.allowed[n] = n
		}
	}
	rt := opts.Transport
	if rt == nil {
		rt = NewDefaultUpstreamTransport()
	}
	h.rt = rt
	h.rp = &httputil.ReverseProxy{
		Transport: rt,
		// FlushInterval stays 0: ReverseProxy itself flushes immediately for
		// text/event-stream and for responses of unknown length (chunked).
		BufferPool:   newBufferPool(),
		Rewrite:      h.rewrite,
		ErrorHandler: proxyError,
	}
	return h
}

func proxyError(w http.ResponseWriter, _ *http.Request, _ error) {
	http.Error(w, "Bad Gateway", http.StatusBadGateway)
}

func (h *ReverseProxyHandler) rewrite(pr *httputil.ProxyRequest) {
	node, _ := pr.In.Context().Value(ctxNode).(*UpstreamNode)
	authority, _ := pr.In.Context().Value(ctxAuthority).(string)
	pr.SetURL(node.URL)
	pr.Out.Host = authority
	hardenForwardedHeaders(pr.Out.Header, pr.In, authority)
}

func hardenForwardedHeaders(h http.Header, in *http.Request, authority string) {
	for _, k := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Real-Ip"} {
		h.Del(k)
	}
	if ip, _, err := net.SplitHostPort(in.RemoteAddr); err == nil {
		h.Set("X-Forwarded-For", ip)
	}
	h.Set("X-Forwarded-Host", authority)
	if in.TLS != nil {
		h.Set("X-Forwarded-Proto", "https")
	} else {
		h.Set("X-Forwarded-Proto", "http")
	}
	if in.Method == http.MethodGet || in.Method == http.MethodHead {
		h.Del("Content-Type")
	}
}

// normalizeAuthority lowercases and validates host[:port]. IPv6 literals use brackets.
func normalizeAuthority(a string) (string, bool) {
	a = strings.ToLower(strings.TrimSpace(a))
	if a == "" || len(a) > 255 {
		return "", false
	}
	for _, r := range a {
		if r <= 0x20 || r >= 0x7f || strings.ContainsRune("/\\@?#%", r) {
			return "", false
		}
	}
	host, port, err := net.SplitHostPort(a)
	if err != nil {
		if strings.HasPrefix(a, "[") {
			if !strings.HasSuffix(a, "]") {
				return "", false
			}
			return a, true
		}
		if strings.Contains(a, ":") {
			return "", false
		}
		return strings.TrimSuffix(a, "."), true
	}
	if host == "" || port == "" {
		return "", false
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return strings.TrimSuffix(host, ".") + ":" + port, true
}

// matchAuthority resolves the request Host against the configured set.
// A configured entry without a port matches any port.
func (h *ReverseProxyHandler) matchAuthority(raw string) (string, error) {
	n, ok := normalizeAuthority(raw)
	if !ok {
		return "", ErrInvalidHost
	}
	if c, ok := h.allowed[n]; ok {
		return c, nil
	}
	if host, _, err := net.SplitHostPort(n); err == nil {
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
		if c, ok := h.allowed[host]; ok {
			return c, nil
		}
	}
	return "", errors.New("proxy: host not recognized")
}

// CanonicalAuthority validates host against the configured set and returns the
// configured authority. It is used for cache keys, never the raw Host header.
func (h *ReverseProxyHandler) CanonicalAuthority(host string) (string, error) {
	return h.matchAuthority(host)
}

// IsInternalPath reports whether p, after repeated percent-decoding and
// canonicalization, points at /internal or /api/internal. The second result is
// false when the path is malformed (bad escape or control bytes).
func IsInternalPath(rawPath string) (internal bool, wellFormed bool) {
	p := rawPath
	for i := 0; i < 4; i++ {
		if strings.Contains(p, "%") {
			d, err := url.PathUnescape(p)
			if err != nil {
				return false, false
			}
			p = d
			continue
		}
		break
	}
	if strings.Contains(p, "%") {
		return false, false
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return false, false
		}
	}
	p = strings.ToLower(strings.ReplaceAll(p, "\\", "/"))
	p = path.Clean("/" + p)
	for _, pre := range []string{"/internal", "/api/internal"} {
		if p == pre || strings.HasPrefix(p, pre+"/") {
			return true, true
		}
	}
	return false, true
}

// preflight validates Host and path. It returns the matched authority.
func (h *ReverseProxyHandler) preflight(w http.ResponseWriter, r *http.Request) (string, bool) {
	authority, err := h.matchAuthority(r.Host)
	if err != nil {
		if errors.Is(err, ErrInvalidHost) {
			http.Error(w, "Bad Request", http.StatusBadRequest)
		} else {
			http.Error(w, "Misdirected Request", http.StatusMisdirectedRequest)
		}
		return "", false
	}
	raw := r.URL.EscapedPath()
	for _, candidate := range []string{raw, r.URL.Path} {
		internal, ok := IsInternalPath(candidate)
		if !ok {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return "", false
		}
		if internal {
			w.Header().Set("Cache-Control", "no-store")
			http.NotFound(w, r)
			return "", false
		}
	}
	return authority, true
}

func (h *ReverseProxyHandler) selectNode(w http.ResponseWriter, r *http.Request) (*UpstreamNode, func(), bool) {
	node, release, err := h.pool.SelectForRequest(r)
	if err != nil {
		w.Header().Set("Retry-After", "1")
		http.Error(w, "Service Unavailable", http.StatusServiceUnavailable)
		return nil, nil, false
	}
	return node, release, true
}

// ServeHTTP streams the upstream response. The active counter is released
// exactly once when the request ends, including on error and disconnect.
func (h *ReverseProxyHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	authority, ok := h.preflight(w, r)
	if !ok {
		return
	}
	node, release, ok := h.selectNode(w, r)
	if !ok {
		return
	}
	defer release()
	ctx := context.WithValue(context.WithValue(r.Context(), ctxNode, node), ctxAuthority, authority)
	if c := UpstreamCaptureFrom(r.Context()); c != nil {
		c.record(node)
	}
	h.rp.ServeHTTP(w, r.WithContext(ctx))
}

// healthAuthority is the Host the worker sees on a probe whose Host is not configured.
const healthAuthority = "127.0.0.1"

// ServeHealth forwards a probe like ServeHTTP but accepts any well-formed Host.
// An unrecognized Host is replaced by a loopback authority before it reaches the
// worker. Malformed hosts and internal or malformed paths are still rejected.
func (h *ReverseProxyHandler) ServeHealth(w http.ResponseWriter, r *http.Request) {
	authority, err := h.matchAuthority(r.Host)
	if err != nil {
		if errors.Is(err, ErrInvalidHost) {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}
		authority = healthAuthority
	}
	for _, candidate := range []string{r.URL.EscapedPath(), r.URL.Path} {
		internal, ok := IsInternalPath(candidate)
		if !ok {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}
		if internal {
			w.Header().Set("Cache-Control", "no-store")
			http.NotFound(w, r)
			return
		}
	}
	node, release, ok := h.selectNode(w, r)
	if !ok {
		return
	}
	defer release()
	ctx := context.WithValue(context.WithValue(r.Context(), ctxNode, node), ctxAuthority, authority)
	if c := UpstreamCaptureFrom(r.Context()); c != nil {
		c.record(node)
	}
	h.rp.ServeHTTP(w, r.WithContext(ctx))
}

// CapturedResponse is a fully buffered upstream response.
type CapturedResponse struct {
	StatusCode int
	Header     http.Header
	Body       []byte
}

// ForwardAndCapture fetches r from an upstream with the same hardening as
// ServeHTTP and buffers at most maxBytes of body. Streaming (SSE), partial
// (206) and oversize responses return ErrCaptureTooLarge so the caller can
// fall back to ServeHTTP. It asks for an identity-encoded body so the edge can
// transform it. Errors and bad requests are returned, not written.
func (h *ReverseProxyHandler) ForwardAndCapture(r *http.Request, maxBytes int) (*CapturedResponse, error) {
	authority, err := h.matchAuthority(r.Host)
	if err != nil {
		return nil, err
	}
	for _, candidate := range []string{r.URL.EscapedPath(), r.URL.Path} {
		if internal, ok := IsInternalPath(candidate); internal || !ok {
			return nil, ErrInvalidHost
		}
	}
	node, release, err := h.pool.SelectForRequest(r)
	if err != nil {
		return nil, err
	}
	defer release()
	out := r.Clone(r.Context())
	target := *node.URL
	target.Path, target.RawPath, target.RawQuery = r.URL.Path, r.URL.RawPath, r.URL.RawQuery
	out.URL = &target
	out.Host = authority
	out.RequestURI = ""
	out.Header = r.Header.Clone()
	for _, hop := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Te", "Trailer", "Transfer-Encoding", "Upgrade"} {
		out.Header.Del(hop)
	}
	hardenForwardedHeaders(out.Header, r, authority)
	out.Header.Set("Accept-Encoding", "identity")
	resp, err := h.rt.RoundTrip(out)
	if err != nil {
		return nil, errors.New("proxy: upstream request failed")
	}
	defer resp.Body.Close()
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if resp.StatusCode == http.StatusPartialContent || strings.HasPrefix(ct, "text/event-stream") ||
		(resp.ContentLength > int64(maxBytes)) {
		return nil, ErrCaptureTooLarge
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, int64(maxBytes)+1))
	if err != nil {
		return nil, errors.New("proxy: upstream read failed")
	}
	if len(body) > maxBytes {
		return nil, ErrCaptureTooLarge
	}
	return &CapturedResponse{StatusCode: resp.StatusCode, Header: resp.Header.Clone(), Body: body}, nil
}
