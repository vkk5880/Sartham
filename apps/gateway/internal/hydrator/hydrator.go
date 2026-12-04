package hydrator

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/html"
)

// Hydrator limits (Requirement 13).
const (
	MaxHTMLBytes   = 10 << 20
	MaxHTMLTokens  = 250_000
	markerAttr     = "data-live-slot-token"
	liveSlotsID    = "__LIVE_SLOTS__"
	liveSlotsOpen  = `<script id="__LIVE_SLOTS__" type="application/json">`
	liveSlotsClose = `</script>`
)

var markerNeedle = []byte(markerAttr)

// HydratorConfig wires an EdgeHydrator.
type HydratorConfig struct {
	Reader LiveSlotReader
	Custom *CustomSlotRegistry
	// Checker verifies sessions for :auth slots. Nil sends :auth to the CMS.
	Checker SessionChecker
	// Secret is PAYLOAD_SECRET, used to derive the payload-token key.
	Secret string
	// Observe records hydration duration by mode ("html").
	Observe func(mode string, d time.Duration)
	Now     func() time.Time
}

// HydrateResult describes one hydration.
type HydrateResult struct {
	Body []byte
	// Hydrated is true when the body was rewritten.
	Hydrated bool
	// Personalized is true when :auth values for a verified user were injected.
	Personalized bool
	// FallbackToCMS is true when :auth slots must be fetched from the CMS.
	FallbackToCMS bool
}

type batchCall struct {
	done   chan struct{}
	values map[string]any
}

// EdgeHydrator rewrites a cached anonymous shell with LiveSlot values. It never
// modifies its input and never caches :auth output.
type EdgeHydrator struct {
	cfg  HydratorConfig
	bufs sync.Pool

	mu    sync.Mutex
	calls map[string]*batchCall
	// recent is the short micro-cache of public (anonymous) batch results.
	// Auth batches never enter it.
	recent map[string]recentBatch
}

// publicBatchMicroTTL bounds how long a public batch result is reused.
const (
	publicBatchMicroTTL = 250 * time.Millisecond
	maxRecentBatches    = 256
)

type recentBatch struct {
	values  map[string]any
	expires time.Time
}

// NewEdgeHydrator builds a hydrator.
func NewEdgeHydrator(cfg HydratorConfig) *EdgeHydrator {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &EdgeHydrator{cfg: cfg, calls: map[string]*batchCall{}, recent: map[string]recentBatch{}, bufs: sync.Pool{New: func() any { return new(bytes.Buffer) }}}
}

type scanResult struct {
	keys      []LiveSlotKey
	spans     [][2]int // existing __LIVE_SLOTS__ scripts to replace, in document order
	bodyClose int      // offset of the last </body>, or -1
	ok        bool
}

func attrValue(z *html.Tokenizer, hasAttr bool) map[string]string {
	attrs := map[string]string{}
	for hasAttr {
		var k, v []byte
		k, v, hasAttr = z.TagAttr()
		attrs[string(k)] = string(v)
	}
	return attrs
}

// scan tokenizes the document once. It reads keys only from inert
// <script type="text/plain" data-live-slot-token> markers.
func scan(body []byte) scanResult {
	res := scanResult{bodyClose: -1, ok: true}
	z := html.NewTokenizer(bytes.NewReader(body))
	z.SetMaxBuf(MaxHTMLBytes)
	pos, tokens := 0, 0
	seen := map[string]struct{}{}
	existingStart := -1
	for {
		tt := z.Next()
		n := len(z.Raw())
		start := pos
		pos += n
		tokens++
		if tokens > MaxHTMLTokens {
			res.ok = false
			return res
		}
		switch tt {
		case html.ErrorToken:
			if z.Err().Error() != "EOF" {
				res.ok = false
			}
			return res
		case html.StartTagToken, html.SelfClosingTagToken:
			name, hasAttr := z.TagName()
			if string(name) != "script" {
				continue
			}
			attrs := attrValue(z, hasAttr)
			if attrs["id"] == liveSlotsID && tt == html.StartTagToken {
				existingStart = start
				continue
			}
			tok, has := attrs[markerAttr]
			if !has || !strings.EqualFold(strings.TrimSpace(attrs["type"]), "text/plain") {
				continue
			}
			if len(res.keys) >= MaxLiveSlotKeys {
				continue
			}
			k, err := ParseLiveSlotKey(tok)
			if err != nil {
				continue
			}
			if _, dup := seen[k.Raw]; dup {
				continue
			}
			seen[k.Raw] = struct{}{}
			res.keys = append(res.keys, k)
		case html.EndTagToken:
			name, _ := z.TagName()
			switch string(name) {
			case "script":
				if existingStart >= 0 {
					res.spans = append(res.spans, [2]int{existingStart, pos})
					existingStart = -1
				}
			case "body":
				res.bodyClose = start
			}
		}
	}
}

// HydrateHTML returns the hydrated document, or body itself (same slice, no
// allocation) when there is nothing to do.
func (h *EdgeHydrator) HydrateHTML(ctx context.Context, r *http.Request, body []byte) []byte {
	return h.HydrateHTMLResult(ctx, r, body).Body
}

// HydrateHTMLResult is HydrateHTML with the personalization flags.
func (h *EdgeHydrator) HydrateHTMLResult(ctx context.Context, r *http.Request, body []byte) HydrateResult {
	if len(body) == 0 || len(body) > MaxHTMLBytes || !bytes.Contains(body, markerNeedle) {
		return HydrateResult{Body: body}
	}
	start := time.Now()
	sc := scan(body)
	if !sc.ok || (len(sc.keys) == 0 && len(sc.spans) == 0) {
		return HydrateResult{Body: body}
	}
	res := HydrateResult{}
	var public, auth []LiveSlotKey
	for _, k := range sc.keys {
		if k.IsAuth() || (h.cfg.Custom != nil && h.cfg.Custom.RequiresAuth(k)) {
			auth = append(auth, k)
		} else {
			public = append(public, k)
		}
	}
	values := map[string]any{}
	for k, v := range h.resolvePublic(ctx, public) {
		values[k] = v
	}
	if len(auth) > 0 {
		uid, unavailable := ExtractVerifiedUserID(ctx, r, h.cfg.Secret, h.cfg.Checker, h.cfg.Now())
		switch {
		case unavailable:
			res.FallbackToCMS = true
		case uid != "":
			for k, v := range h.resolveAuth(ctx, auth, uid) {
				values[k] = v
			}
			res.Personalized = true
		}
	}
	payload, err := json.Marshal(values)
	if err != nil {
		return HydrateResult{Body: body, FallbackToCMS: res.FallbackToCMS}
	}
	res.Body = h.assemble(body, sc, payload)
	res.Hydrated = true
	CaptureFrom(ctx).record(len(values), sc.keys)
	if h.cfg.Observe != nil {
		h.cfg.Observe("html", time.Since(start))
	}
	return res
}

func (h *EdgeHydrator) assemble(body []byte, sc scanResult, payload []byte) []byte {
	buf := h.bufs.Get().(*bytes.Buffer)
	buf.Reset()
	defer h.bufs.Put(buf)
	buf.Grow(len(body) + len(payload) + len(liveSlotsOpen) + len(liveSlotsClose))
	writeScript := func() {
		buf.WriteString(liveSlotsOpen)
		buf.Write(payload)
		buf.WriteString(liveSlotsClose)
	}
	prev := 0
	if len(sc.spans) > 0 {
		for i, sp := range sc.spans {
			buf.Write(body[prev:sp[0]])
			if i == 0 {
				writeScript()
			}
			prev = sp[1]
		}
		buf.Write(body[prev:])
	} else if sc.bodyClose >= 0 {
		buf.Write(body[:sc.bodyClose])
		writeScript()
		buf.Write(body[sc.bodyClose:])
	} else {
		buf.Write(body)
		writeScript()
	}
	return append([]byte(nil), buf.Bytes()...)
}

// resolvePublic resolves anonymous keys, coalescing identical concurrent batches.
func (h *EdgeHydrator) resolvePublic(ctx context.Context, keys []LiveSlotKey) map[string]any {
	if len(keys) == 0 || h.cfg.Reader == nil {
		return nil
	}
	raws := make([]string, len(keys))
	for i, k := range keys {
		raws[i] = k.Raw
	}
	sort.Strings(raws)
	id := strings.Join(raws, ",")
	h.mu.Lock()
	if r, ok := h.recent[id]; ok {
		if h.cfg.Now().Before(r.expires) {
			h.mu.Unlock()
			return r.values
		}
		delete(h.recent, id)
	}
	if c, ok := h.calls[id]; ok {
		h.mu.Unlock()
		select {
		case <-c.done:
			return c.values
		case <-ctx.Done():
			return nil
		}
	}
	c := &batchCall{done: make(chan struct{})}
	h.calls[id] = c
	h.mu.Unlock()
	// The leader runs detached so one caller leaving does not fail the others.
	lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	c.values = h.resolve(lctx, keys, "")
	cancel()
	h.mu.Lock()
	delete(h.calls, id)
	if len(c.values) > 0 {
		now := h.cfg.Now()
		if len(h.recent) >= maxRecentBatches {
			for k, r := range h.recent {
				if !now.Before(r.expires) {
					delete(h.recent, k)
				}
			}
		}
		if len(h.recent) < maxRecentBatches {
			h.recent[id] = recentBatch{values: c.values, expires: now.Add(publicBatchMicroTTL)}
		}
	}
	h.mu.Unlock()
	close(c.done)
	return c.values
}

func (h *EdgeHydrator) resolveAuth(ctx context.Context, keys []LiveSlotKey, uid string) map[string]any {
	return h.resolve(ctx, keys, uid)
}

func (h *EdgeHydrator) resolve(ctx context.Context, keys []LiveSlotKey, uid string) map[string]any {
	out := map[string]any{}
	if h.cfg.Reader != nil {
		var std []LiveSlotKey
		for _, k := range keys {
			if k.Kind == KindStandard {
				std = append(std, k)
			}
		}
		if len(std) > 0 {
			if vals, err := h.cfg.Reader.GetBatch(ctx, std, uid); err == nil {
				for k, v := range vals {
					out[k] = v
				}
			}
		}
	}
	if h.cfg.Custom != nil {
		for k, v := range h.cfg.Custom.ResolveBatch(ctx, keys, uid) {
			out[k] = v
		}
	}
	return out
}

// ApplyHydratedHeaders fixes the response headers after a body transform. It
// always clears ETag, Content-Encoding and Transfer-Encoding and sets the exact
// Content-Length. A personalized response is also private and Vary: Cookie.
func ApplyHydratedHeaders(h http.Header, res HydrateResult) {
	if !res.Hydrated && !res.Personalized {
		return
	}
	h.Del("ETag")
	h.Del("Content-Encoding")
	h.Del("Transfer-Encoding")
	h.Set("Content-Length", strconv.Itoa(len(res.Body)))
	if res.Personalized {
		h.Set("Cache-Control", "private, no-store")
		h.Set("Vary", "Cookie")
	}
}
