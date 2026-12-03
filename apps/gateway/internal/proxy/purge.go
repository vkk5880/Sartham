package proxy

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// HMAC envelope constants shared with apps/cms/src/lib/lifecycle/hmac.ts.
const (
	HMACVersion        = "v1"
	PurgePurpose       = "cache_purge"
	MinHMACSecretLen   = 32
	MaxHMACBodyBytes   = 65536
	MaxClockSkew       = 30 * time.Second
	NonceTTL           = 90 * time.Second
	maxPurgePaths      = 1000
	maxPurgePathLength = 2048
	maxNonceEntries    = 10000
)

var (
	signatureRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	nonceRe     = regexp.MustCompile(`^[A-Za-z0-9._~-]{1,128}$`)
	timestampRe = regexp.MustCompile(`^[0-9]{1,15}$`)
)

// ErrHMACInvalid is the only reason a verification failure reports.
var ErrHMACInvalid = errors.New("proxy: invalid internal signature")

// NonceStore atomically claims a (purpose, nonce) pair.
type NonceStore interface {
	Claim(ctx context.Context, key string, ttl time.Duration) (bool, error)
}

// InMemoryNonceStore is a bounded replay cache. It fails closed when full of
// live entries rather than evicting one, which would reopen a replay window.
type InMemoryNonceStore struct {
	mu      sync.Mutex
	entries map[string]time.Time
	now     func() time.Time
}

// NewInMemoryNonceStore builds an empty store.
func NewInMemoryNonceStore() *InMemoryNonceStore {
	return &InMemoryNonceStore{entries: map[string]time.Time{}, now: time.Now}
}

// Claim implements NonceStore.
func (s *InMemoryNonceStore) Claim(_ context.Context, key string, ttl time.Duration) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if exp, ok := s.entries[key]; ok && exp.After(now) {
		return false, nil
	}
	if len(s.entries) >= maxNonceEntries {
		for k, exp := range s.entries {
			if !exp.After(now) {
				delete(s.entries, k)
			}
		}
		if len(s.entries) >= maxNonceEntries {
			return false, nil
		}
	}
	s.entries[key] = now.Add(ttl)
	return true, nil
}

// PurgeCache is what the handler needs from internal/cache.
type PurgeCache interface {
	BumpGlobalVersion(ctx context.Context) error
	InvalidateURLs(ctx context.Context, paths []string) error
	InvalidateRoutePatterns(ctx context.Context, patterns []string) error
	GlobalVersion() uint64
}

// RouteReloader reloads the route tree from template_routes.
type RouteReloader interface {
	Reload(ctx context.Context) error
}

// BuildCoordinator runs the Next.js build id coordination before invalidation.
type BuildCoordinator func(ctx context.Context, buildID string, revalidate bool) error

// PurgeConfig wires a PurgeHandler.
type PurgeConfig struct {
	Secret      string
	Cache       PurgeCache
	Routes      RouteReloader
	Coordinator BuildCoordinator
	Nonces      NonceStore
	Now         func() time.Time
}

// PurgeHandler serves the signed POST /internal/purge. It is mounted only on
// the loopback internal router.
type PurgeHandler struct{ cfg PurgeConfig }

// NewPurgeHandler validates the wiring.
func NewPurgeHandler(cfg PurgeConfig) (*PurgeHandler, error) {
	if cfg.Cache == nil {
		return nil, errors.New("proxy: purge handler needs a cache")
	}
	if cfg.Nonces == nil {
		cfg.Nonces = NewInMemoryNonceStore()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &PurgeHandler{cfg: cfg}, nil
}

// canonicalEnvelope is the v1 envelope: version, purpose, METHOD, path?query,
// body sha256, timestamp and nonce joined by newlines.
func canonicalEnvelope(purpose, method, pathAndQuery, bodySHA, ts, nonce string) string {
	return strings.Join([]string{HMACVersion, purpose, strings.ToUpper(method), pathAndQuery, bodySHA, ts, nonce}, "\n")
}

// SignInternalRequest produces the v1 header values for a body. It exists for
// tests and the contract suite; production signing happens in the CMS.
func SignInternalRequest(secret, purpose, method, pathAndQuery string, body []byte, ts int64, nonce string) http.Header {
	sum := sha256.Sum256(body)
	env := canonicalEnvelope(purpose, method, pathAndQuery, hex.EncodeToString(sum[:]), strconv.FormatInt(ts, 10), nonce)
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(env))
	h := http.Header{}
	h.Set("X-Internal-Version", HMACVersion)
	h.Set("X-Internal-Purpose", purpose)
	h.Set("X-Internal-Timestamp", strconv.FormatInt(ts, 10))
	h.Set("X-Internal-Nonce", nonce)
	h.Set("X-Internal-Hmac", hex.EncodeToString(m.Sum(nil)))
	return h
}

// VerifyInternalHMAC checks the v1 envelope in constant time: version, purpose,
// timestamp skew, nonce format, lowercase 64-hex signature, then the replay
// claim. A weak secret fails closed. The body is never hashed unless every
// header is well formed.
func VerifyInternalHMAC(ctx context.Context, h http.Header, method, pathAndQuery string, body []byte, secret, expectedPurpose string, now time.Time, nonces NonceStore) error {
	if len(secret) < MinHMACSecretLen {
		return ErrHMACInvalid
	}
	purpose := h.Get("X-Internal-Purpose")
	tsRaw, nonce, sig := h.Get("X-Internal-Timestamp"), h.Get("X-Internal-Nonce"), h.Get("X-Internal-Hmac")
	if h.Get("X-Internal-Version") != HMACVersion || purpose != expectedPurpose || !timestampRe.MatchString(tsRaw) ||
		!nonceRe.MatchString(nonce) || !signatureRe.MatchString(sig) {
		return ErrHMACInvalid
	}
	ts, err := strconv.ParseInt(tsRaw, 10, 64)
	if err != nil {
		return ErrHMACInvalid
	}
	skew := now.Unix() - ts
	if skew < 0 {
		skew = -skew
	}
	if time.Duration(skew)*time.Second > MaxClockSkew {
		return ErrHMACInvalid
	}
	sum := sha256.Sum256(body)
	env := canonicalEnvelope(purpose, method, pathAndQuery, hex.EncodeToString(sum[:]), tsRaw, nonce)
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(env))
	want := m.Sum(nil)
	got, err := hex.DecodeString(sig)
	if err != nil || !hmac.Equal(got, want) {
		return ErrHMACInvalid
	}
	ok, err := nonces.Claim(ctx, purpose+":"+nonce, NonceTTL)
	if err != nil || !ok {
		return ErrHMACInvalid
	}
	return nil
}

type purgeRequest struct {
	Mode         string   `json:"mode"`
	Paths        []string `json:"paths"`
	Reason       string   `json:"reason"`
	ActorID      string   `json:"actorId"`
	ReloadRoutes bool     `json:"reloadRoutes"`
	BuildID      string   `json:"buildId"`
	Revalidate   bool     `json:"revalidate"`
}

type purgeResponse struct {
	OK      bool   `json:"ok"`
	Mode    string `json:"mode,omitempty"`
	Version uint64 `json:"version,omitempty"`
}

func writePurge(w http.ResponseWriter, status int, resp purgeResponse) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(resp)
}

func readBoundedBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	if r.ContentLength > MaxHMACBodyBytes {
		writePurge(w, http.StatusRequestEntityTooLarge, purgeResponse{})
		return nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxHMACBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writePurge(w, http.StatusRequestEntityTooLarge, purgeResponse{})
		} else {
			writePurge(w, http.StatusBadRequest, purgeResponse{})
		}
		return nil, false
	}
	return body, true
}

func sanitizePurgePaths(in []string) ([]string, bool) {
	if len(in) > maxPurgePaths {
		return nil, false
	}
	seen := map[string]bool{}
	var out []string
	for _, p := range in {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if !strings.HasPrefix(p, "/") {
			p = "/" + p
		}
		if len(p) > maxPurgePathLength || strings.ContainsAny(p, "\x00\r\n\\") {
			return nil, false
		}
		for _, c := range p {
			if c < 0x20 || c == 0x7f {
				return nil, false
			}
		}
		for _, seg := range strings.Split(p, "/") {
			if seg == ".." {
				return nil, false
			}
		}
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	return out, true
}

func isPattern(p string) bool {
	return strings.Contains(p, "/*") || strings.Contains(p, "/:") || strings.HasSuffix(p, "*")
}

// ServeHTTP implements the purge protocol.
func (h *PurgeHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writePurge(w, http.StatusMethodNotAllowed, purgeResponse{})
		return
	}
	body, ok := readBoundedBody(w, r)
	if !ok {
		return
	}
	if err := VerifyInternalHMAC(r.Context(), r.Header, r.Method, r.URL.RequestURI(), body, h.cfg.Secret, PurgePurpose, h.cfg.Now(), h.cfg.Nonces); err != nil {
		writePurge(w, http.StatusUnauthorized, purgeResponse{})
		return
	}
	var req purgeRequest
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || dec.More() {
		writePurge(w, http.StatusBadRequest, purgeResponse{})
		return
	}
	if req.Mode != "url" && req.Mode != "version_bump" {
		writePurge(w, http.StatusBadRequest, purgeResponse{})
		return
	}
	paths, ok := sanitizePurgePaths(req.Paths)
	if !ok {
		writePurge(w, http.StatusBadRequest, purgeResponse{})
		return
	}
	if req.Mode == "url" && len(paths) == 0 {
		writePurge(w, http.StatusBadRequest, purgeResponse{})
		return
	}
	ctx := r.Context()

	// 1. Build coordination runs before any invalidation or bump.
	needsCoord := req.BuildID != "" || req.Revalidate ||
		reasonTriggersCoordinator(req.Reason)
	if needsCoord && h.cfg.Coordinator != nil {
		if err := h.cfg.Coordinator(ctx, req.BuildID, req.Revalidate); err != nil {
			writePurge(w, http.StatusBadGateway, purgeResponse{})
			return
		}
	}

	// 2. Hard revocation of the requested paths.
	setupDone := req.Reason == purgeReasonSetupCompleted
	routesChanged := req.ReloadRoutes || req.Reason == purgeReasonRoutesUpdated || setupDone
	var exact, patterns []string
	for _, p := range paths {
		if isPattern(p) {
			patterns = append(patterns, p)
		} else {
			exact = append(exact, p)
		}
	}
	if setupDone {
		exact = append(exact, "/", "/setup")
		patterns = append(patterns, "/setup/*")
	}
	if req.Mode == "url" || len(exact)+len(patterns) > 0 {
		if err := h.cfg.Cache.InvalidateURLs(ctx, exact); err != nil {
			writePurge(w, http.StatusBadGateway, purgeResponse{})
			return
		}
		if err := h.cfg.Cache.InvalidateRoutePatterns(ctx, patterns); err != nil {
			writePurge(w, http.StatusBadGateway, purgeResponse{})
			return
		}
	}

	// 3. O(1) version bump.
	if req.Mode == "version_bump" {
		if err := h.cfg.Cache.BumpGlobalVersion(ctx); err != nil {
			writePurge(w, http.StatusBadGateway, purgeResponse{})
			return
		}
	}

	// 4. The route tree swaps only after the affected paths were revoked.
	if routesChanged && h.cfg.Routes != nil {
		if err := h.cfg.Routes.Reload(ctx); err != nil {
			writePurge(w, http.StatusInternalServerError, purgeResponse{})
			return
		}
	}
	writePurge(w, http.StatusOK, purgeResponse{OK: true, Mode: req.Mode, Version: h.cfg.Cache.GlobalVersion()})
}

// Reasons the CMS sends verbatim. Matching is exact so free-text reasons can
// never start the build coordinator.
const (
	purgeReasonRoutesUpdated  = "template_routes_updated"
	purgeReasonSetupCompleted = "setup_completed"
)

func reasonTriggersCoordinator(reason string) bool {
	return reason == purgeReasonRoutesUpdated || reason == purgeReasonSetupCompleted
}
