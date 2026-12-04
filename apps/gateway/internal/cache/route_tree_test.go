package cache

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func routeReq(method, target string, hdr map[string]string) *http.Request {
	return newReq(method, target, hdr)
}

func TestRouteTreeReservedAlwaysBypass(t *testing.T) {
	tree := NewRouteTree()
	if err := tree.ReplaceRules(nil); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"/admin", "/admin/collections", "/api", "/api/paywalls/content", "/api/live-slots", "/api/internal/purge",
		"/setup", "/__preview/home", "/cart", "/checkout", "/login", "/_next/data/x.json", "/_next/static", "/_themes/a/dist/x.css", "/_plugins/a/dist/x.js", "/internal", "/ADMIN", "/foo/../admin"} {
		d := tree.Match(routeReq("GET", p, nil))
		if d.Action != ActionBypass || !d.KeepCredentials {
			t.Errorf("%s must bypass, got %+v", p, d)
		}
	}
	if d := tree.Match(routeReq("GET", "/administrator", nil)); d.Action != ActionServeFromCache {
		t.Errorf("/administrator is not reserved: %+v", d)
	}
}

func TestRouteTreeBypassConditions(t *testing.T) {
	tree := NewRouteTree()
	_ = tree.ReplaceRules(nil)
	for name, r := range map[string]*http.Request{
		"POST":    routeReq("POST", "/blog", nil),
		"HEAD":    routeReq("HEAD", "/blog", nil),
		"Range":   routeReq("GET", "/blog", map[string]string{"Range": "bytes=0-9"}),
		"preview": routeReq("GET", "/blog", map[string]string{"Cookie": "__prerender_bypass=1"}),
	} {
		if d := tree.Match(r); d.Action != ActionBypass {
			t.Errorf("%s must bypass: %+v", name, d)
		}
	}
}

func TestRouteTreePatternsAndPrecedence(t *testing.T) {
	tree := NewRouteTree()
	err := tree.ReplaceRules([]RouteRule{
		{"/products/:slug", RenderPublicCached, 120},
		{"/blog/*", RenderPublicCached, 300},
		{"/blog/featured", RenderCompleteSSR, 0},
		{"/blog/:year/archive", RenderAlwaysBypass, 0},
		{"/about", RenderPublicCached, 3600},
		{"/", RenderPublicCached, 60},
	})
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		path string
		ttl  int
		mode string
	}{
		{"/products/shoes", 120, RenderPublicCached}, {"/blog/post-1", 300, RenderPublicCached}, {"/blog/a/b/c", 300, RenderPublicCached},
		{"/blog/featured", 0, RenderCompleteSSR}, {"/blog/2024/archive", 0, RenderAlwaysBypass}, {"/about/", 3600, RenderPublicCached}, {"/", 60, RenderPublicCached},
		{"/unconfigured", 0, RenderPublicCached},
	}
	for _, c := range cases {
		d := tree.Match(routeReq("GET", c.path, nil))
		if d.CacheMode != c.mode || d.TTLSeconds != c.ttl {
			t.Errorf("%s: got %+v want mode=%s ttl=%d", c.path, d, c.mode, c.ttl)
		}
	}
	if d := tree.Match(routeReq("GET", "/blog/featured", nil)); d.Action != ActionBypass {
		t.Fatal("complete_ssr must bypass")
	}
}

func TestRouteTreeRejectsInvalidAndOverlapping(t *testing.T) {
	bad := [][]RouteRule{
		{{"blog", RenderPublicCached, 1}}, {{"/a//b", RenderPublicCached, 1}}, {{"/a/*/b", RenderPublicCached, 1}}, {{"/a/:", RenderPublicCached, 1}},
		{{"/a/:1x", RenderPublicCached, 1}}, {{"/a/b*", RenderPublicCached, 1}}, {{"/a/../b", RenderPublicCached, 1}}, {{"/a", "nope", 1}},
		{{"/a", RenderPublicCached, -1}}, {{"/admin/x", RenderPublicCached, 1}}, {{"/a", RenderPublicCached, 1}, {"/a/", RenderPublicCached, 2}},
		{{"/p/:a", RenderPublicCached, 1}, {"/p/:b", RenderPublicCached, 2}}, {{"/w/*", RenderPublicCached, 1}, {"/w/*", RenderCompleteSSR, 2}},
	}
	for i, rules := range bad {
		tree := NewRouteTree()
		if err := tree.ReplaceRules(rules); err == nil {
			t.Errorf("case %d must be rejected: %v", i, rules)
		}
		if tree.HasSnapshot() {
			t.Errorf("case %d: a rejected set must not swap the tree", i)
		}
	}
}

func TestRouteTreeAuthMatrix(t *testing.T) {
	tree := NewRouteTree()
	_ = tree.ReplaceRules([]RouteRule{
		{"/pub", RenderPublicCached, 60}, {"/ssr", RenderCompleteSSR, 0}, {"/never", RenderAlwaysBypass, 0},
	})
	authed := map[string]string{"Cookie": "payload-token=t", "Authorization": "Bearer x"}
	// unconfigured: anonymous cached, authenticated bypasses with credentials kept
	if d := tree.Match(routeReq("GET", "/other", nil)); d.Action != ActionServeFromCache {
		t.Fatalf("anonymous unconfigured: %+v", d)
	}
	if d := tree.Match(routeReq("GET", "/other", authed)); d.Action != ActionBypass || !d.KeepCredentials {
		t.Fatalf("authenticated unconfigured: %+v", d)
	}
	// public_cached rule: authenticated is served from cache with the token strip
	if d := tree.Match(routeReq("GET", "/pub", authed)); d.Action != ActionServeFromCache || !d.StripTokens {
		t.Fatalf("authenticated public_cached: %+v", d)
	}
	if d := tree.Match(routeReq("GET", "/pub", nil)); d.Action != ActionServeFromCache || d.StripTokens {
		t.Fatalf("anonymous public_cached: %+v", d)
	}
	for _, h := range []map[string]string{nil, authed} {
		if d := tree.Match(routeReq("GET", "/ssr", h)); d.Action != ActionBypass || !d.KeepCredentials {
			t.Fatalf("complete_ssr: %+v", d)
		}
		if d := tree.Match(routeReq("GET", "/never", h)); d.Action != ActionBypass || !d.KeepCredentials {
			t.Fatalf("always_bypass: %+v", d)
		}
	}
}

func TestShouldCacheUpstreamResponse(t *testing.T) {
	for _, m := range []string{"complete_ssr", "always_bypass", "private", "COMPLETE_SSR"} {
		if ShouldCacheUpstreamResponse(http.Header{"X-Render-Mode": {m}}) {
			t.Errorf("%s must not be cached", m)
		}
	}
	if !ShouldCacheUpstreamResponse(http.Header{"X-Render-Mode": {"public_cached"}}) || !ShouldCacheUpstreamResponse(http.Header{}) {
		t.Fatal("public responses may be cached")
	}
}

func newRoutesDB(t *testing.T, rows ...string) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cms.db")
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE template_routes (id integer PRIMARY KEY, route_pattern text, cache_mode text, ttl_seconds integer)`); err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if _, err := db.Exec(r); err != nil {
			t.Fatal(err)
		}
	}
	return path, db
}

func TestRouteStoreReloadSwapsAtomically(t *testing.T) {
	path, db := newRoutesDB(t, `INSERT INTO template_routes VALUES (1,'/blog/*','public_cached',300)`)
	tree := NewRouteTree()
	store := NewRouteStore(tree, NewSQLiteRouteSource(path))
	if err := store.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.TTLSeconds != 300 {
		t.Fatalf("initial load: %+v", d)
	}
	if _, err := db.Exec(`UPDATE template_routes SET cache_mode='always_bypass', ttl_seconds=0 WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.TTLSeconds != 300 {
		t.Fatal("tree must not change before Reload (no per-request SQL)")
	}
	if err := store.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.Action != ActionBypass {
		t.Fatalf("after reload: %+v", d)
	}
}

func TestRouteStoreKeepsLastSafeSnapshot(t *testing.T) {
	path, db := newRoutesDB(t, `INSERT INTO template_routes VALUES (1,'/blog/*','public_cached',300)`)
	tree := NewRouteTree()
	store := NewRouteStore(tree, NewSQLiteRouteSource(path))
	_ = store.Reload(context.Background())
	// Invalid rule: the old snapshot stays.
	_, _ = db.Exec(`INSERT INTO template_routes VALUES (2,'bad pattern','public_cached',1)`)
	if err := store.Reload(context.Background()); err == nil {
		t.Fatal("invalid rule must fail the reload")
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.Action != ActionServeFromCache || d.TTLSeconds != 300 {
		t.Fatalf("last safe snapshot lost: %+v", d)
	}
	// Database error: the old snapshot also stays.
	_, _ = db.Exec(`DROP TABLE template_routes`)
	if err := store.Reload(context.Background()); err == nil {
		t.Fatal("missing table must fail")
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.TTLSeconds != 300 {
		t.Fatalf("snapshot must survive a DB error: %+v", d)
	}
}

func TestRouteStoreFailsClosedWithoutSnapshot(t *testing.T) {
	tree := NewRouteTree()
	store := NewRouteStore(tree, NewSQLiteRouteSource(filepath.Join(t.TempDir(), "missing.db")))
	if err := store.Reload(context.Background()); err == nil {
		t.Fatal("missing db must fail")
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.Action != ActionBypass {
		t.Fatalf("no snapshot must fail closed to bypass: %+v", d)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir("."), "missing.db")); err == nil {
		t.Fatal("must not create files")
	}
}

// BenchmarkRouteTree is not part of the wave gate.
func BenchmarkRouteTree(b *testing.B) {
	tree := NewRouteTree()
	_ = tree.ReplaceRules([]RouteRule{{"/products/:slug", RenderPublicCached, 60}, {"/blog/*", RenderPublicCached, 60}})
	r := httptest.NewRequest("GET", "/products/shoes", nil)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		tree.Match(r)
	}
}

func TestRouteStoreCoalescesNullColumns(t *testing.T) {
	path, _ := newRoutesDB(t, `INSERT INTO template_routes VALUES (1,'/blog/*',NULL,NULL)`)
	tree := NewRouteTree()
	store := NewRouteStore(tree, NewSQLiteRouteSource(path))
	if err := store.Reload(context.Background()); err != nil {
		t.Fatalf("NULL cache_mode/ttl_seconds must use defaults: %v", err)
	}
	if d := tree.Match(routeReq("GET", "/blog/x", nil)); d.Action != ActionServeFromCache || d.TTLSeconds != 86400 {
		t.Fatalf("defaults not applied: %+v", d)
	}
}
