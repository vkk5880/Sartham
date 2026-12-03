package hydrator

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type handlerFixture struct {
	h       http.Handler
	reader  *countingReader
	observe atomic.Int64
}

func newHandlerFixture(t *testing.T) *handlerFixture {
	t.Helper()
	reg, cr, dataDir, w := resolverFixture(t)
	_, _ = w.Exec(`INSERT INTO custom_entries VALUES (7,'properties','x1','published','{"price":1}')`)
	writeManifest(t, dataDir, "theme-a", `{"slug":"theme-a","version":"1.0.0","customSlots":[
		{"name":"member_discount","sqlTemplate":"SELECT discount FROM member_discounts WHERE user_id = :auth AND tier = ?","requiresAuth":true},
		{"name":"promo_banner","sqlTemplate":"SELECT text FROM promos WHERE active = 1 LIMIT 1"}]}`)
	_ = reg.Reload(context.Background())
	f := &handlerFixture{reader: cr}
	f.h = NewLiveSlotsAPIHandler(LiveSlotsAPIConfig{Reader: cr, Custom: reg, Observe: func(string, time.Duration) { f.observe.Add(1) }})
	return f
}

func callAPI(h http.Handler, method, target, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, strings.NewReader(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func values(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out struct {
		Values map[string]any `json:"values"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("body %q: %v", rec.Body, err)
	}
	return out.Values
}

func assertSafeHeaders(t *testing.T, rec *httptest.ResponseRecorder, label string) {
	t.Helper()
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("%s: headers %v", label, rec.Header())
	}
}

func TestLiveSlotsHandlerGet(t *testing.T) {
	f := newHandlerFixture(t)
	keys := "posts:views:1,job-listings:jobTitle:senior-eng,properties:price:x1,custom:promo_banner,posts:title:999"
	rec := callAPI(f.h, "GET", "/api/live-slots?keys="+url.QueryEscape(keys), "")
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	assertSafeHeaders(t, rec, "GET")
	v := values(t, rec)
	if v["posts:views:1"] != float64(42) || v["custom:promo_banner"] != "Spring sale" || v["properties:price:x1"] != float64(1) {
		t.Fatalf("values: %v", v)
	}
	if _, ok := v["posts:title:999"]; ok {
		t.Fatal("a missing key must be omitted")
	}
	if !strings.Contains(rec.Body.String(), `"posts:views:1":42`) {
		t.Fatalf("the number must stay a number: %s", rec.Body)
	}
	raw := callAPI(f.h, "GET", "/api/live-slots?keys=posts:views:1", "")
	enc := callAPI(f.h, "GET", "/api/live-slots?keys=posts%3Aviews%3A1", "")
	if values(t, raw)["posts:views:1"] != float64(42) || values(t, enc)["posts:views:1"] != float64(42) {
		t.Fatal("raw and percent-encoded keys must both work")
	}
	if f.observe.Load() == 0 {
		t.Fatal("ObserveDuration must be called")
	}
}

func TestLiveSlotsHandlerPost(t *testing.T) {
	f := newHandlerFixture(t)
	rec := callAPI(f.h, "POST", "/api/live-slots", `{"slots":[{"collection":"posts","field":"views","id":"1"},"posts:title:1"]}`)
	if rec.Code != 200 || values(t, rec)["posts:views:1"] != float64(42) || values(t, rec)["posts:title:1"] != "Hello" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	assertSafeHeaders(t, rec, "POST")
	big := `{"slots":["` + strings.Repeat("a", 70*1024) + `"]}`
	if rec := callAPI(f.h, "POST", "/api/live-slots", big); rec.Code != 413 {
		t.Fatalf("oversize body: %d", rec.Code)
	} else {
		assertSafeHeaders(t, rec, "413")
	}
	r := httptest.NewRequest("POST", "/api/live-slots", strings.NewReader(big))
	r.ContentLength = -1
	rec = httptest.NewRecorder()
	f.h.ServeHTTP(rec, r)
	if rec.Code != 413 {
		t.Fatalf("streamed oversize body: %d", rec.Code)
	}
}

func TestLiveSlotsHandlerBadRequests(t *testing.T) {
	f := newHandlerFixture(t)
	base := f.reader.calls.Load()
	dup := strings.TrimSuffix(strings.Repeat("posts:views:1,", 51), ",")
	cases := map[string]*httptest.ResponseRecorder{
		"51 duplicates":    callAPI(f.h, "GET", "/api/live-slots?keys="+dup, ""),
		"no keys":          callAPI(f.h, "GET", "/api/live-slots", ""),
		"empty key":        callAPI(f.h, "GET", "/api/live-slots?keys=posts:views:1,,", ""),
		"long key":         callAPI(f.h, "GET", "/api/live-slots?keys=posts:views:"+strings.Repeat("a", 260), ""),
		"traversal":        callAPI(f.h, "GET", "/api/live-slots?keys=../bad", ""),
		"query too big":    callAPI(f.h, "GET", "/api/live-slots?keys="+strings.Repeat("a", 4100), ""),
		"bad json":         callAPI(f.h, "POST", "/api/live-slots", `{"slots":`),
		"unknown field":    callAPI(f.h, "POST", "/api/live-slots", `{"slots":["posts:views:1"],"evil":1}`),
		"unknown in slot":  callAPI(f.h, "POST", "/api/live-slots", `{"slots":[{"collection":"posts","field":"views","id":"1","x":1}]}`),
		"missing slots":    callAPI(f.h, "POST", "/api/live-slots", `{}`),
		"empty slots":      callAPI(f.h, "POST", "/api/live-slots", `{"slots":[]}`),
		"non-string field": callAPI(f.h, "POST", "/api/live-slots", `{"slots":[{"collection":"posts","field":1,"id":"1"}]}`),
		"trailing json":    callAPI(f.h, "POST", "/api/live-slots", `{"slots":["posts:views:1"]}{}`),
	}
	for name, rec := range cases {
		if rec.Code != 400 {
			t.Errorf("%s: got %d %s", name, rec.Code, rec.Body)
		}
		assertSafeHeaders(t, rec, name)
	}
	for _, m := range []string{"PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"} {
		rec := callAPI(f.h, m, "/api/live-slots?keys=posts:views:1", "")
		if rec.Code != 405 {
			t.Errorf("%s: %d", m, rec.Code)
		}
		assertSafeHeaders(t, rec, m)
	}
	if f.reader.calls.Load() != base {
		t.Fatalf("rejected requests must not reach the database, calls=%d", f.reader.calls.Load()-base)
	}
}

func TestLiveSlotsHandlerNeverResolvesAuthKeys(t *testing.T) {
	f := newHandlerFixture(t)
	before := f.reader.calls.Load()
	rec := callAPI(f.h, "GET", "/api/live-slots?keys="+url.QueryEscape("users:name:auth,users:roles:auth,custom:member_discount:VIP"), "")
	if rec.Code != 200 || len(values(t, rec)) != 0 {
		t.Fatalf("auth keys must be omitted: %d %s", rec.Code, rec.Body)
	}
	if f.reader.calls.Load() != before {
		t.Fatal("auth keys must cause zero DB or resolver calls")
	}
	assertSafeHeaders(t, rec, "auth only")
	rec = callAPI(f.h, "GET", "/api/live-slots?keys="+url.QueryEscape("users:name:auth,posts:views:1"), "")
	v := values(t, rec)
	if len(v) != 1 || v["posts:views:1"] != float64(42) {
		t.Fatalf("mixed batch: %v", v)
	}
}

func TestLiveSlotsHandlerGoldenFixture(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "cms", "tests", "fixtures", "liveslot_custom_keys.golden.json"))
	if err != nil {
		t.Skipf("golden fixture unavailable: %v", err)
	}
	var fx struct {
		Wire []struct {
			Key   string `json:"key"`
			Valid bool   `json:"valid"`
		} `json:"wire"`
	}
	if err := json.Unmarshal(data, &fx); err != nil {
		t.Fatal(err)
	}
	f := newHandlerFixture(t)
	for _, v := range fx.Wire {
		rec := httptest.NewRecorder()
		r := httptest.NewRequest("POST", "/api/live-slots", strings.NewReader(mustJSON(t, map[string]any{"slots": []string{v.Key}})))
		f.h.ServeHTTP(rec, r)
		want := 400
		if v.Valid {
			want = 200
		}
		if rec.Code != want {
			t.Errorf("%q: got %d want %d", v.Key, rec.Code, want)
		}
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestLiveSlotsHandlerBackendErrorIs500(t *testing.T) {
	f := newHandlerFixture(t)
	cr := f.reader
	_ = cr.Close()
	rec := callAPI(f.h, "GET", "/api/live-slots?keys=posts:views:1", "")
	if rec.Code != 500 || strings.Contains(rec.Body.String(), "sql") {
		t.Fatalf("backend failure: %d %s", rec.Code, rec.Body)
	}
	assertSafeHeaders(t, rec, "500")
}
