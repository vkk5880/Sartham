// Package telemetry holds W3C trace propagation and the Prometheus metrics
// endpoint. It never exports spans and never labels metrics with request data.
package telemetry

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"strings"
)

const (
	traceparentLen   = 55
	maxTracestateLen = 512
	maxTracestateMem = 32
)

// TraceContext is a parsed, validated W3C trace context.
type TraceContext struct {
	Traceparent string
	TraceID     string
	SpanID      string
	TraceFlags  string
	Tracestate  string
}

type ctxKey struct{}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func allZero(s string) bool { return strings.Trim(s, "0") == "" }

// ParseTraceparent validates the version 00 format: length 55, lowercase hex,
// non-zero trace and span ids.
func ParseTraceparent(s string) (TraceContext, bool) {
	if len(s) != traceparentLen || s[2] != '-' || s[35] != '-' || s[52] != '-' || s[:2] != "00" {
		return TraceContext{}, false
	}
	tid, sid, flags := s[3:35], s[36:52], s[53:55]
	if !isLowerHex(tid) || !isLowerHex(sid) || !isLowerHex(flags) || allZero(tid) || allZero(sid) {
		return TraceContext{}, false
	}
	return TraceContext{Traceparent: s, TraceID: tid, SpanID: sid, TraceFlags: flags}, true
}

// ValidTracestate reports whether v is safe to forward: at most 512 bytes, at
// most 32 members and no CR, LF or control characters.
func ValidTracestate(v string) bool {
	if v == "" || len(v) > maxTracestateLen {
		return false
	}
	for i := 0; i < len(v); i++ {
		if v[i] < 0x20 || v[i] == 0x7f {
			return false
		}
	}
	members := 0
	for _, m := range strings.Split(v, ",") {
		m = strings.TrimSpace(m)
		if m == "" {
			continue
		}
		k, val, ok := strings.Cut(m, "=")
		if !ok || k == "" || val == "" || strings.ContainsAny(m, " \t") {
			return false
		}
		members++
	}
	return members >= 1 && members <= maxTracestateMem
}

func newTraceparent() string {
	var b [24]byte
	for {
		if _, err := rand.Read(b[:]); err != nil {
			continue
		}
		tid, sid := hex.EncodeToString(b[:16]), hex.EncodeToString(b[16:])
		if !allZero(tid) && !allZero(sid) {
			return "00-" + tid + "-" + sid + "-01"
		}
	}
}

// TraceparentMiddleware keeps a valid inbound traceparent (and a valid
// tracestate), replaces a missing or malformed one with a generated value, and
// drops an invalid tracestate. The result is written to the request headers
// that reach the upstream and into the request context.
func TraceparentMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tc, ok := ParseTraceparent(r.Header.Get("Traceparent"))
		if !ok {
			tc, _ = ParseTraceparent(newTraceparent())
			r.Header.Del("Tracestate")
		}
		r.Header.Set("Traceparent", tc.Traceparent)
		if ts := r.Header.Get("Tracestate"); ts != "" {
			if len(r.Header.Values("Tracestate")) == 1 && ValidTracestate(ts) {
				tc.Tracestate = ts
			} else {
				r.Header.Del("Tracestate")
			}
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, tc)))
	})
}

// TraceFromContext returns the request's trace context.
func TraceFromContext(ctx context.Context) (TraceContext, bool) {
	tc, ok := ctx.Value(ctxKey{}).(TraceContext)
	return tc, ok
}

// TraceIDFromContext returns the trace id or "".
func TraceIDFromContext(ctx context.Context) string {
	tc, _ := TraceFromContext(ctx)
	return tc.TraceID
}
