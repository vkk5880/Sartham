package hydrator

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

const (
	maxQueryBytes = 4096
	maxBodyBytes  = 64 << 10
	apiTimeout    = 3 * time.Second
)

// LiveSlotsAPIConfig wires the soft-navigation endpoint.
type LiveSlotsAPIConfig struct {
	Reader LiveSlotReader
	Custom *CustomSlotRegistry
	// Observe records request duration by mode ("api").
	Observe func(mode string, d time.Duration)
}

// LiveSlotsAPIHandler serves GET and POST /api/live-slots. It never caches and
// never resolves `*:auth` or auth-bound custom keys: the client sends those to
// the CMS /api/live-query.
type LiveSlotsAPIHandler struct{ cfg LiveSlotsAPIConfig }

// NewLiveSlotsAPIHandler builds the handler.
func NewLiveSlotsAPIHandler(cfg LiveSlotsAPIConfig) *LiveSlotsAPIHandler {
	return &LiveSlotsAPIHandler{cfg: cfg}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

type slotObject struct {
	Collection string `json:"collection"`
	Field      string `json:"field"`
	ID         string `json:"id"`
}

type postBody struct {
	Slots []json.RawMessage `json:"slots"`
}

// decodeSlot accepts a key string or a {collection, field, id} object.
func decodeSlot(raw json.RawMessage) (string, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) > 0 && raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return "", false
		}
		return s, true
	}
	var o slotObject
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&o) != nil || o.Collection == "" || o.Field == "" || o.ID == "" {
		return "", false
	}
	return o.Collection + ":" + o.Field + ":" + o.ID, true
}

// ServeHTTP implements the endpoint.
func (h *LiveSlotsAPIHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	var raw []string
	switch r.Method {
	case http.MethodGet:
		if len(r.URL.RawQuery) > maxQueryBytes {
			fail(w, http.StatusBadRequest, "Invalid keys.")
			return
		}
		csv := r.URL.Query().Get("keys")
		if csv == "" {
			fail(w, http.StatusBadRequest, "Invalid keys.")
			return
		}
		raw = splitCSV(csv)
	case http.MethodPost:
		if r.ContentLength > maxBodyBytes {
			fail(w, http.StatusRequestEntityTooLarge, "Body too large.")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
		if err != nil {
			var tooBig *http.MaxBytesError
			if errors.As(err, &tooBig) {
				fail(w, http.StatusRequestEntityTooLarge, "Body too large.")
			} else {
				fail(w, http.StatusBadRequest, "Invalid body.")
			}
			return
		}
		var pb postBody
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&pb); err != nil || dec.More() || pb.Slots == nil {
			fail(w, http.StatusBadRequest, "Invalid JSON.")
			return
		}
		if len(pb.Slots) > MaxLiveSlotKeys {
			fail(w, http.StatusBadRequest, "Invalid slots.")
			return
		}
		for _, s := range pb.Slots {
			key, ok := decodeSlot(s)
			if !ok {
				fail(w, http.StatusBadRequest, "Invalid slots.")
				return
			}
			raw = append(raw, key)
		}
	default:
		w.Header().Set("Allow", "GET, POST")
		fail(w, http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	if len(raw) < 1 {
		fail(w, http.StatusBadRequest, "Invalid keys.")
		return
	}
	// The cap, the size limits and the grammar apply before deduplication.
	keys, err := ValidateLiveSlotBatch(raw)
	if err != nil {
		fail(w, http.StatusBadRequest, "Invalid keys.")
		return
	}
	var std, custom []LiveSlotKey
	for _, k := range keys {
		switch {
		case k.IsAuth():
		case k.Kind == KindCustom:
			if h.cfg.Custom != nil && !h.cfg.Custom.RequiresAuth(k) {
				custom = append(custom, k)
			}
		default:
			std = append(std, k)
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), apiTimeout)
	defer cancel()
	values := map[string]any{}
	if len(std) > 0 && h.cfg.Reader != nil {
		got, err := h.cfg.Reader.GetBatch(ctx, std, "")
		if err != nil {
			fail(w, http.StatusInternalServerError, "Resolution failed.")
			return
		}
		for k, v := range got {
			values[k] = v
		}
	}
	if len(custom) > 0 {
		for k, v := range h.cfg.Custom.ResolveBatch(ctx, custom, "") {
			values[k] = v
		}
	}
	CaptureFrom(r.Context()).record(len(values), keys)
	writeJSON(w, http.StatusOK, map[string]any{"values": values})
	if h.cfg.Observe != nil {
		h.cfg.Observe("api", time.Since(start))
	}
}

func splitCSV(s string) []string {
	var out []string
	last := 0
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == ',' {
			out = append(out, s[last:i])
			last = i + 1
		}
	}
	return out
}
