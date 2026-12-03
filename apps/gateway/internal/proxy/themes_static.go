package proxy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// MaxStaticAssetBytes caps one served asset (Requirement 6.5).
const MaxStaticAssetBytes = 32 << 20

// ErrMissingR2HTTPClient is returned when R2_PUBLIC_URL is set without an SSRF-safe client.
var ErrMissingR2HTTPClient = errors.New("proxy: R2 fallback requires an SSRF-safe HTTP client")

const (
	immutableCache = "public, max-age=31536000, immutable"
	revalidateCach = "public, max-age=60, must-revalidate"
	svgCSP         = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
)

var (
	staticSlugRe    = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	staticVersionRe = regexp.MustCompile(`^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$`)
	encodedProbeRe  = regexp.MustCompile(`(?i)%(?:2e|2f|5c|25|00)`)
)

var staticContentTypes = map[string]string{
	".css":   "text/css; charset=utf-8",
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".jpeg":  "image/jpeg",
	".gif":   "image/gif",
	".webp":  "image/webp",
	".avif":  "image/avif",
	".ico":   "image/x-icon",
	".woff":  "font/woff",
	".woff2": "font/woff2",
	".ttf":   "font/ttf",
	".otf":   "font/otf",
}

// StaticAssetsConfig configures the handler.
type StaticAssetsConfig struct {
	// DataDir is $CMS_DATA_DIR.
	DataDir string
	// R2PublicURL enables the Mode A fallback. It requires HTTPClient.
	R2PublicURL string
	// HTTPClient must come from egress.NewSafeHTTPClient.
	HTTPClient *http.Client
}

// StaticAssetsHandler serves /_themes/* and /_plugins/*.
type StaticAssetsHandler struct {
	cfg  StaticAssetsConfig
	root *os.Root
	r2   *url.URL

	mu        sync.Mutex
	manifests map[string]manifestEntry
}

type manifestEntry struct {
	mod     time.Time
	size    int64
	version string
}

// NewStaticAssetsHandler opens the data directory through os.Root.
func NewStaticAssetsHandler(cfg StaticAssetsConfig) (*StaticAssetsHandler, error) {
	h := &StaticAssetsHandler{cfg: cfg, manifests: map[string]manifestEntry{}}
	if cfg.R2PublicURL != "" {
		if cfg.HTTPClient == nil {
			return nil, ErrMissingR2HTTPClient
		}
		u, err := url.Parse(cfg.R2PublicURL)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
			return nil, errors.New("proxy: invalid R2_PUBLIC_URL")
		}
		h.r2 = u
	}
	root, err := os.OpenRoot(cfg.DataDir)
	if err != nil {
		return nil, errors.New("proxy: cannot open the data directory")
	}
	h.root = root
	return h, nil
}

// Close releases the data directory handle.
func (h *StaticAssetsHandler) Close() error { return h.root.Close() }

type assetRef struct {
	kind    string // "themes" or "plugins"
	slug    string
	version string // empty when the URL carries none
	rel     string // dist/... or assets/...
}

// parseAssetPath validates the URL remainder after /_themes/ or /_plugins/.
func parseAssetPath(kind string, r *http.Request) (assetRef, bool) {
	if encodedProbeRe.MatchString(r.URL.EscapedPath()) {
		return assetRef{}, false
	}
	p := r.URL.Path
	if strings.ContainsAny(p, "\x00\\") {
		return assetRef{}, false
	}
	prefix := "/_" + kind + "/"
	if !strings.HasPrefix(p, prefix) {
		return assetRef{}, false
	}
	segs := strings.Split(strings.TrimPrefix(p, prefix), "/")
	for _, s := range segs {
		if s == "" || strings.HasPrefix(s, ".") {
			return assetRef{}, false
		}
		for _, c := range s {
			if c < 0x20 || c == 0x7f {
				return assetRef{}, false
			}
		}
	}
	if len(segs) < 3 || !staticSlugRe.MatchString(segs[0]) {
		return assetRef{}, false
	}
	ref := assetRef{kind: kind, slug: segs[0]}
	rest := segs[1:]
	if staticVersionRe.MatchString(rest[0]) {
		ref.version = rest[0]
		rest = rest[1:]
	}
	if len(rest) < 2 || (rest[0] != "dist" && rest[0] != "assets") {
		return assetRef{}, false
	}
	ref.rel = strings.Join(rest, "/")
	ext := strings.ToLower(path.Ext(ref.rel))
	if _, ok := staticContentTypes[ext]; !ok {
		return assetRef{}, false
	}
	return ref, true
}

// manifestVersion returns the version in <kind>/<slug>/manifest.json, cached by stat.
func (h *StaticAssetsHandler) manifestVersion(kind, slug string) string {
	name := kind + "/" + slug + "/manifest.json"
	info, err := h.root.Stat(name)
	if err != nil || info.Size() > 256<<10 {
		return ""
	}
	h.mu.Lock()
	if e, ok := h.manifests[name]; ok && e.mod.Equal(info.ModTime()) && e.size == info.Size() {
		h.mu.Unlock()
		return e.version
	}
	h.mu.Unlock()
	f, err := h.root.Open(name)
	if err != nil {
		return ""
	}
	defer f.Close()
	var m struct {
		Version string `json:"version"`
	}
	if json.NewDecoder(io.LimitReader(f, 256<<10)).Decode(&m) != nil {
		return ""
	}
	h.mu.Lock()
	h.manifests[name] = manifestEntry{mod: info.ModTime(), size: info.Size(), version: m.Version}
	h.mu.Unlock()
	return m.Version
}

// ServeThemes handles GET|HEAD /_themes/*.
func (h *StaticAssetsHandler) ServeThemes(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	h.serve(w, r, "themes", false)
}

// ServePlugins handles GET|HEAD|OPTIONS /_plugins/* with non-credentialed CORS.
func (h *StaticAssetsHandler) ServePlugins(w http.ResponseWriter, r *http.Request) {
	hd := w.Header()
	hd.Set("Access-Control-Allow-Origin", "*")
	hd.Set("Cross-Origin-Resource-Policy", "cross-origin")
	switch r.Method {
	case http.MethodOptions:
		hd.Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
		hd.Set("Access-Control-Allow-Headers", "If-None-Match")
		hd.Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodGet, http.MethodHead:
	default:
		hd.Set("Allow", "GET, HEAD, OPTIONS")
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	h.serve(w, r, "plugins", true)
}

func (h *StaticAssetsHandler) serve(w http.ResponseWriter, r *http.Request, kind string, _ bool) {
	ref, ok := parseAssetPath(kind, r)
	if !ok {
		http.NotFound(w, r)
		return
	}
	ext := strings.ToLower(path.Ext(ref.rel))
	ctype := staticContentTypes[ext]
	cache := revalidateCach
	if ref.version != "" && ref.version == h.manifestVersion(kind, ref.slug) {
		cache = immutableCache
	}
	diskPath := kind + "/" + ref.slug + "/" + ref.rel

	lst, err := h.root.Lstat(diskPath)
	if err != nil {
		h.serveRemote(w, r, ref, ctype, cache, ext)
		return
	}
	if !lst.Mode().IsRegular() || lst.Size() > MaxStaticAssetBytes {
		http.NotFound(w, r)
		return
	}
	f, err := h.root.Open(diskPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	fst, err := f.Stat()
	if err != nil || !os.SameFile(lst, fst) {
		http.NotFound(w, r)
		return
	}
	etag := `"` + strconv.FormatInt(fst.Size(), 16) + "-" + strconv.FormatInt(fst.ModTime().UnixNano(), 16) + `"`
	setAssetHeaders(w.Header(), ctype, cache, ext)
	w.Header().Set("ETag", etag)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Length", strconv.FormatInt(fst.Size(), 10))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = io.CopyN(w, f, fst.Size())
}

func setAssetHeaders(h http.Header, ctype, cache, ext string) {
	h.Set("Content-Type", ctype)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", cache)
	if ext == ".svg" {
		h.Set("Content-Security-Policy", svgCSP)
	}
}

func etagMatches(header, etag string) bool {
	for _, t := range strings.Split(header, ",") {
		t = strings.TrimPrefix(strings.TrimSpace(t), "W/")
		if t == etag || t == "*" {
			return true
		}
	}
	return false
}

func (h *StaticAssetsHandler) serveRemote(w http.ResponseWriter, r *http.Request, ref assetRef, ctype, cache, ext string) {
	if h.r2 == nil {
		http.NotFound(w, r)
		return
	}
	if ref.version != "" {
		cache = immutableCache
	}
	target := *h.r2
	target.Path = strings.TrimRight(h.r2.Path, "/") + "/" + ref.kind + "/" + ref.slug + "/" + ref.rel
	method := http.MethodGet
	if r.Method == http.MethodHead {
		method = http.MethodHead
	}
	req, err := http.NewRequestWithContext(r.Context(), method, target.String(), nil)
	if err != nil {
		http.Error(w, "Bad Gateway", http.StatusBadGateway)
		return
	}
	// Never forward the caller's Cookie or Authorization.
	resp, err := h.cfg.HTTPClient.Do(req)
	if err != nil {
		http.Error(w, "Bad Gateway", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		http.NotFound(w, r)
		return
	case resp.StatusCode != http.StatusOK:
		http.Error(w, "Bad Gateway", http.StatusBadGateway)
		return
	}
	if method == http.MethodHead {
		if resp.ContentLength > MaxStaticAssetBytes {
			http.Error(w, "Bad Gateway", http.StatusBadGateway)
			return
		}
		setAssetHeaders(w.Header(), ctype, cache, ext)
		if etag := resp.Header.Get("ETag"); etag != "" {
			w.Header().Set("ETag", etag)
			if etagMatches(r.Header.Get("If-None-Match"), etag) {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
		if resp.ContentLength >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(resp.ContentLength, 10))
		}
		w.WriteHeader(http.StatusOK)
		return
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxStaticAssetBytes+1))
	if err != nil || len(body) > MaxStaticAssetBytes {
		http.Error(w, "Bad Gateway", http.StatusBadGateway)
		return
	}
	digest := sha256.Sum256(body)
	// Prefer R2's own ETag so HEAD and GET agree. Synthesize one from the body only when R2 sends none.
	etag := resp.Header.Get("ETag")
	if etag == "" {
		etag = `"r2-` + hex.EncodeToString(digest[:8]) + `"`
	}
	setAssetHeaders(w.Header(), ctype, cache, ext)
	w.Header().Set("ETag", etag)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}
