// Package cache holds the gateway's cache policy, L2 stores, the two-tier L1
// cache and the dynamic route tree.
package cache

import (
	"bytes"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
)

// RenderMode values carried in route policies and the X-Render-Mode header.
const (
	RenderPublicCached = "public_cached"
	RenderCompleteSSR  = "complete_ssr"
	RenderAlwaysBypass = "always_bypass"
	RenderPrivate      = "private"
)

// Cache key errors.
var (
	ErrVaryStar   = errors.New("cache: Vary: * is not cacheable")
	ErrVaryUnsafe = errors.New("cache: Vary names a credential header")
)

var anonymousCookies = map[string]struct{}{
	"sartham_theme_mode": {},
	"cookie_consent":     {},
}

var previewCookies = map[string]struct{}{
	"__prerender_bypass":  {},
	"__next_preview_data": {},
}

// IsAuthenticatedRequest is true for credential headers, a malformed Cookie
// header, preview cookies and every cookie outside the anonymous allowlist.
// It fails closed: anything unknown bypasses the cache.
func IsAuthenticatedRequest(r *http.Request) bool {
	if r.Header.Get("Authorization") != "" || r.Header.Get("Proxy-Authorization") != "" {
		return true
	}
	for _, line := range r.Header.Values("Cookie") {
		cookies, err := http.ParseCookie(line)
		if err != nil {
			return true
		}
		for _, c := range cookies {
			if _, ok := anonymousCookies[c.Name]; !ok {
				return true
			}
		}
	}
	return false
}

// IsPreviewRequest is true when a Next.js draft or preview cookie is present.
// A malformed Cookie header is not a preview request (it is still authenticated).
func IsPreviewRequest(r *http.Request) bool {
	for _, line := range r.Header.Values("Cookie") {
		cookies, _ := http.ParseCookie(line)
		for _, c := range cookies {
			if _, ok := previewCookies[c.Name]; ok {
				return true
			}
		}
	}
	return false
}

// PreparePublicShellOriginRequest returns a credential-free clone for fetching
// the Public_Shell. It returns (nil, false) unless renderMode is public_cached
// and the request is not a preview request. The input is never modified.
func PreparePublicShellOriginRequest(r *http.Request, renderMode string) (*http.Request, bool) {
	if renderMode != RenderPublicCached || IsPreviewRequest(r) {
		return nil, false
	}
	c := r.Clone(r.Context())
	c.Header.Del("Cookie")
	c.Header.Del("Authorization")
	c.Header.Del("Proxy-Authorization")
	return c, true
}

// IsCacheableRequestMethod allows only GET without Range.
func IsCacheableRequestMethod(r *http.Request) bool {
	return r.Method == http.MethodGet && r.Header.Get("Range") == ""
}

// IsRSCRequest reports an RSC flight request (RSC: 1 or an _rsc query param).
func IsRSCRequest(r *http.Request) bool {
	if r.Header.Get("RSC") == "1" {
		return true
	}
	_, ok := r.URL.Query()["_rsc"]
	return ok
}

// NormalizeAcceptEncoding reduces Accept-Encoding to br, gzip or identity.
func NormalizeAcceptEncoding(v string) string {
	v = strings.ToLower(v)
	switch {
	case strings.Contains(v, "br"):
		return "br"
	case strings.Contains(v, "gzip"):
		return "gzip"
	default:
		return "identity"
	}
}

// BuildCacheKey partitions by rsc flag, canonical host, path, sorted query,
// normalized Accept-Encoding and the request values of the headers named in
// the response Vary. canonicalHost comes from configuration, never from the
// raw Host header. The key starts with "rsc=true:" or "rsc=false:".
func BuildCacheKey(r *http.Request, canonicalHost string, respVary []string) (string, error) {
	var varyNames []string
	for _, line := range respVary {
		for _, name := range strings.Split(line, ",") {
			name = strings.ToLower(strings.TrimSpace(name))
			switch name {
			case "":
			case "*":
				return "", ErrVaryStar
			case "cookie", "authorization", "proxy-authorization":
				return "", ErrVaryUnsafe
			case "accept-encoding":
			default:
				varyNames = append(varyNames, name)
			}
		}
	}
	sort.Strings(varyNames)

	q := r.URL.Query()
	q.Del("_rsc")
	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var qs strings.Builder
	for _, k := range keys {
		vals := append([]string(nil), q[k]...)
		sort.Strings(vals)
		for _, v := range vals {
			if qs.Len() > 0 {
				qs.WriteByte('&')
			}
			qs.WriteString(url.QueryEscape(k))
			qs.WriteByte('=')
			qs.WriteString(url.QueryEscape(v))
		}
	}

	var b strings.Builder
	if IsRSCRequest(r) {
		b.WriteString("rsc=true:")
	} else {
		b.WriteString("rsc=false:")
	}
	b.WriteString(strings.ToLower(canonicalHost))
	b.WriteString(r.URL.EscapedPath())
	b.WriteByte('?')
	b.WriteString(qs.String())
	b.WriteString("|ae=")
	b.WriteString(NormalizeAcceptEncoding(r.Header.Get("Accept-Encoding")))
	for _, n := range dedupe(varyNames) {
		b.WriteString("|v:")
		b.WriteString(n)
		b.WriteByte('=')
		b.WriteString(strings.Join(r.Header.Values(n), ","))
	}
	return b.String(), nil
}

func dedupe(s []string) []string {
	out := s[:0:0]
	for i, v := range s {
		if i == 0 || v != s[i-1] {
			out = append(out, v)
		}
	}
	return out
}

// IsCacheableResponse is the anti-poisoning guard. Only a clean 200 passes.
func IsCacheableResponse(status int, h http.Header) bool {
	if status != http.StatusOK {
		return false
	}
	if len(h.Values("Set-Cookie")) > 0 {
		return false
	}
	for _, line := range h.Values("Vary") {
		for _, tok := range strings.Split(line, ",") {
			if strings.TrimSpace(tok) == "*" {
				return false
			}
		}
	}
	for _, line := range h.Values("Cache-Control") {
		for _, tok := range strings.Split(line, ",") {
			name, _, _ := strings.Cut(strings.TrimSpace(tok), "=")
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "private", "no-store", "no-cache":
				return false
			}
		}
	}
	switch strings.ToLower(strings.TrimSpace(h.Get("X-Render-Mode"))) {
	case RenderCompleteSSR, RenderAlwaysBypass, RenderPrivate:
		return false
	}
	return true
}

// ContainsLiveSlotMarker reports whether an HTML body carries LiveSlot markers.
// It is computed once when a response is loaded, so cache hits skip scanning.
func ContainsLiveSlotMarker(body []byte) bool {
	return bytes.Contains(body, []byte(liveSlotMarker))
}
