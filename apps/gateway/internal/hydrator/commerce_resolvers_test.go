package hydrator

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	commercePub  = `{"read":"public","create":"editor","update":"editor","delete":"superadmin"}`
	commercePriv = `{"read":"editor","create":"editor","update":"editor","delete":"superadmin"}`
	commerceFlds = `[{"name":"sku","type":"text","liveSlotPublic":false},{"name":"price","type":"number","liveSlotPublic":true},` +
		`{"name":"stock","type":"number","liveSlotPublic":true},{"name":"cost","type":"number","liveSlotPublic":false},{"name":"catalog_status","type":"text"}]`
)

func mustExec(t *testing.T, w *sql.DB, stmts ...string) {
	t.Helper()
	for _, s := range stmts {
		if _, err := w.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

type commerceFx struct {
	reg   *CustomSlotRegistry
	store LiveSlotReader
	w     *sql.DB
	path  string
}

// commerceFixture builds a temp SQLite DB with the Node parity vectors seeded.
// engine is "table" (ext_products) or "jsonb" (custom_entries.data).
func commerceFixture(t *testing.T, engine string) *commerceFx {
	t.Helper()
	path, w := newSQLiteFixture(t)
	mustExec(t, w, `INSERT INTO custom_schemas VALUES (10,'products','`+engine+`','published','`+commercePub+`','`+commerceFlds+`')`)
	if engine == "table" {
		mustExec(t, w,
			`CREATE TABLE ext_products (id integer PRIMARY KEY, slug text, status text, sku text, price numeric, stock integer, cost numeric, catalog_status text)`,
			`INSERT INTO ext_products VALUES (5,'mug','published','MUG-1',29.99,7,3.5,'active')`,
			`INSERT INTO ext_products VALUES (6,'old-mug','published','MUG-OLD',5,1,1,'archived')`,
			`INSERT INTO ext_products VALUES (7,'draft-mug','draft','MUG-D',9,2,1,'active')`)
	} else {
		mustExec(t, w,
			`INSERT INTO custom_entries VALUES (5,'products','mug','published','{"sku":"MUG-1","price":29.99,"stock":7,"cost":3.5,"catalog_status":"active"}')`,
			`INSERT INTO custom_entries VALUES (6,'products','old-mug','published','{"sku":"MUG-OLD","price":5,"stock":1,"catalog_status":"archived"}')`,
			`INSERT INTO custom_entries VALUES (7,'products','draft-mug','draft','{"sku":"MUG-D","price":9,"stock":2,"catalog_status":"active"}')`)
	}
	store, err := NewSQLiteStore(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return &commerceFx{reg: NewCustomSlotRegistry(store, t.TempDir()), store: store, w: w, path: path}
}

func (f *commerceFx) resolve(t *testing.T, uid string, raw ...string) map[string]any {
	t.Helper()
	return f.reg.ResolveBatch(context.Background(), keysOf(t, raw...), uid)
}

func TestCommerceParityVectorsBothEngines(t *testing.T) {
	for _, engine := range []string{"table", "jsonb"} {
		t.Run(engine, func(t *testing.T) {
			f := commerceFixture(t, engine)
			want := map[string]float64{
				"custom:commerce_price:MUG-1": 29.99, "custom:commerce_price:5": 29.99, "custom:commerce_price:mug": 29.99,
				"custom:commerce_stock:MUG-1": 7, "custom:commerce_stock:mug": 7, "custom:commerce_stock:5": 7,
			}
			absent := []string{
				"custom:commerce_price:MUG-OLD", "custom:commerce_price:old-mug", "custom:commerce_price:6", // archived
				"custom:commerce_stock:MUG-D", "custom:commerce_stock:draft-mug", // draft
				"custom:commerce_price:missing", "custom:commerce_cost:MUG-1", "custom:commerce_price",
			}
			var all []string
			for k := range want {
				all = append(all, k)
			}
			all = append(all, absent...)
			got := f.resolve(t, "", all...)
			for k, w := range want {
				switch v := got[k].(type) {
				case float64:
					if v != w {
						t.Errorf("%s = %v want %v", k, v, w)
					}
				case int64:
					if float64(v) != w {
						t.Errorf("%s = %v want %v", k, v, w)
					}
				default:
					t.Errorf("%s = %v (%T) want %v", k, got[k], got[k], w)
				}
			}
			for _, k := range absent {
				if v, ok := got[k]; ok {
					t.Errorf("%s must be absent, got %v", k, v)
				}
			}
			// Keys the parser rejects never reach a resolver.
			for _, bad := range []string{"custom:commerce_price:a..b", "custom:commerce_price:%2Fx"} {
				if _, err := ParseLiveSlotKey(bad); err == nil {
					t.Errorf("%s must be rejected by the grammar", bad)
				}
			}
			// sku is a filter only and cost is never reachable through commerce keys.
			for k, v := range got {
				if s, ok := v.(string); ok && strings.Contains(s, "MUG") {
					t.Errorf("%s leaked sku %q", k, s)
				}
			}
		})
	}
}

func TestCommerceSchemaGates(t *testing.T) {
	for _, engine := range []string{"table", "jsonb"} {
		for name, upd := range map[string]string{
			"non-public read": `UPDATE custom_schemas SET rbac_rules='` + commercePriv + `' WHERE slug='products'`,
			"draft schema":    `UPDATE custom_schemas SET status='draft' WHERE slug='products'`,
			"field private":   `UPDATE custom_schemas SET fields='[{"name":"price","type":"number","liveSlotPublic":false},{"name":"stock","type":"number"}]' WHERE slug='products'`,
			"no schema":       `DELETE FROM custom_schemas WHERE slug='products'`,
		} {
			t.Run(engine+"/"+name, func(t *testing.T) {
				f := commerceFixture(t, engine)
				mustExec(t, f.w, upd)
				got := f.resolve(t, "", "custom:commerce_price:mug", "custom:commerce_stock:mug")
				if len(got) != 0 {
					t.Fatalf("gate must omit the keys: %v", got)
				}
			})
		}
	}
}

func TestCommerceNoCatalogStatusFieldSkipsStatusFilter(t *testing.T) {
	f := commerceFixture(t, "jsonb")
	mustExec(t, f.w, `UPDATE custom_schemas SET fields='[{"name":"price","type":"number","liveSlotPublic":true}]' WHERE slug='products'`)
	got := f.resolve(t, "", "custom:commerce_price:old-mug")
	if got["custom:commerce_price:old-mug"] == nil {
		t.Fatalf("without a catalog_status field the filter is not applied: %v", got)
	}
}

func TestCommerceLegacySchemaTable(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w,
		`CREATE TABLE _custom_schemas AS SELECT * FROM custom_schemas WHERE slug='products'`,
		`DROP TABLE custom_schemas`)
	if got := f.resolve(t, "", "custom:commerce_price:mug"); got["custom:commerce_price:mug"] != 29.99 {
		t.Fatalf("legacy _custom_schemas lookup: %v", got)
	}
}

func TestCommerceStandardKeysNeverExposeCostOrDrafts(t *testing.T) {
	f := commerceFixture(t, "table")
	got, err := f.store.GetBatch(context.Background(), keysOf(t, "ext_products:price:mug", "ext_products:stock:5", "ext_products:cost:mug", "ext_products:price:draft-mug", "ext_products:price:7"), "")
	if err != nil {
		t.Fatal(err)
	}
	if got["ext_products:price:mug"] != 29.99 {
		t.Fatalf("price: %v", got)
	}
	if v, ok := got["ext_products:stock:5"].(int64); !ok || v != 7 {
		t.Fatalf("stock by id: %v", got)
	}
	for _, k := range []string{"ext_products:cost:mug", "ext_products:price:draft-mug", "ext_products:price:7"} {
		if _, ok := got[k]; ok {
			t.Errorf("%s must be absent", k)
		}
	}
	invFields := `[{"name":"stock","type":"number","liveSlotPublic":true},{"name":"cost","type":"number","liveSlotPublic":false}]`
	mustExec(t, f.w,
		`INSERT INTO custom_schemas VALUES (11,'inventory','jsonb','published','`+commercePub+`','`+invFields+`')`,
		`INSERT INTO custom_schemas VALUES (12,'vault','jsonb','published','`+commercePriv+`','`+commerceFlds+`')`,
		`INSERT INTO custom_entries VALUES (30,'inventory','mug','published','{"stock":12,"cost":2}')`,
		`INSERT INTO custom_entries VALUES (31,'vault','x','published','{"price":1}')`)
	got, err = f.store.GetBatch(context.Background(), keysOf(t, "inventory:stock:mug", "inventory:cost:mug", "vault:price:x"), "")
	if err != nil {
		t.Fatal(err)
	}
	if got["inventory:stock:mug"] != float64(12) || len(got) != 1 {
		t.Fatalf("jsonb inventory: %v", got)
	}
}

func TestCommerceCartBadgeScopedPerUser(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w,
		`CREATE TABLE cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO cart_items (user_id, quantity) VALUES (1,2),(1,3),(2,40)`)
	for uid, want := range map[string]int64{"1": 5, "2": 40, "3": 0} {
		if got := f.resolve(t, uid, "custom:cart_badge"); got["custom:cart_badge"] != want {
			t.Errorf("user %s: %v want %d", uid, got, want)
		}
	}
	if got := f.resolve(t, "", "custom:cart_badge"); len(got) != 0 {
		t.Fatalf("anonymous must omit the key: %v", got)
	}
	// ext_cart_items wins over cart_items, even for a sum of 0.
	mustExec(t, f.w,
		`CREATE TABLE ext_cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO ext_cart_items (user_id, quantity) VALUES (1,11)`)
	if got := f.resolve(t, "1", "custom:cart_badge"); got["custom:cart_badge"] != int64(11) {
		t.Fatalf("ext_cart_items first: %v", got)
	}
	if got := f.resolve(t, "2", "custom:cart_badge"); got["custom:cart_badge"] != int64(0) {
		t.Fatalf("a successful query returns its sum even when 0: %v", got)
	}
}

func TestCommerceCartBadgeMissingTablesIsZeroForAuthenticated(t *testing.T) {
	f := commerceFixture(t, "table")
	if got := f.resolve(t, "1", "custom:cart_badge"); got["custom:cart_badge"] != int64(0) {
		t.Fatalf("authenticated user with no cart tables: %v", got)
	}
	if got := f.resolve(t, "", "custom:cart_badge"); len(got) != 0 {
		t.Fatalf("anonymous: %v", got)
	}
}

func TestCommerceMissingProductsTablesOmitKeys(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w, `DROP TABLE ext_products`)
	if got := f.resolve(t, "", "custom:commerce_price:mug", "custom:commerce_stock:5"); len(got) != 0 {
		t.Fatalf("missing table must omit the keys: %v", got)
	}
}

func TestCommerceCartIsPersonalizedAndPrivate(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w,
		`CREATE TABLE cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO cart_items (user_id, quantity) VALUES (1,2),(1,3),(2,40)`)
	insertSession(t, f.w, "sess-1", 1, time.Now().Add(time.Hour))
	insertSession(t, f.w, "sess-2", 2, time.Now().Add(time.Hour))
	h := NewEdgeHydrator(HydratorConfig{Reader: f.store, Custom: f.reg, Checker: ReaderSessionChecker{Reader: f.store}, Secret: testSecret})
	doc := []byte(`<html><body><script type="text/plain" data-live-slot-token="custom:cart_badge"></script>` +
		`<script type="text/plain" data-live-slot-token="custom:commerce_price:mug"></script></body></html>`)

	anon := h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	av := extractLiveSlots(t, anon.Body)
	if _, ok := av["custom:cart_badge"]; ok || anon.Personalized || av["custom:commerce_price:mug"] != 29.99 {
		t.Fatalf("anonymous: %v personalized=%v", av, anon.Personalized)
	}
	a := h.HydrateHTMLResult(context.Background(), userReq(t, "1", "sess-1"), doc)
	b := h.HydrateHTMLResult(context.Background(), userReq(t, "2", "sess-2"), doc)
	if extractLiveSlots(t, a.Body)["custom:cart_badge"] != float64(5) || extractLiveSlots(t, b.Body)["custom:cart_badge"] != float64(40) {
		t.Fatalf("per-user counts:\n%s\n%s", a.Body, b.Body)
	}
	if !a.Personalized {
		t.Fatal("a cart response must be personalized")
	}
	hdr := http.Header{"Cache-Control": {"public, max-age=60"}}
	ApplyHydratedHeaders(hdr, a)
	if hdr.Get("Cache-Control") != "private, no-store" || hdr.Get("Vary") != "Cookie" {
		t.Fatalf("headers: %v", hdr)
	}
	// The anonymous __LIVE_SLOTS__ payload never carries a cart count.
	if len(av) != 1 {
		t.Fatalf("anonymous payload must only hold the public price: %v", av)
	}
}

func TestCommerceRegistrationIsIdempotent(t *testing.T) {
	f := commerceFixture(t, "table")
	for i := 0; i < 2; i++ {
		if err := RegisterBuiltinCommerceResolvers(f.reg, f.store); err != nil {
			t.Fatal(err)
		}
	}
	f.reg.mu.RLock()
	n := len(f.reg.builtins)
	f.reg.mu.RUnlock()
	if n != 3 {
		t.Fatalf("want exactly 3 built-ins, got %d", n)
	}
	if got := f.resolve(t, "", "custom:commerce_price:mug"); got["custom:commerce_price:mug"] != 29.99 {
		t.Fatalf("still resolves: %v", got)
	}
	if err := RegisterBuiltinCommerceResolvers(nil, f.store); err == nil {
		t.Fatal("a nil registry must be an error")
	}
	// A theme cannot override a built-in.
	if s, ok := f.reg.lookup("commerce_price"); !ok || s.SQLTemplate != "" || s.resolve == nil {
		t.Fatalf("lookup: %+v", s)
	}
}

type spyReader struct {
	LiveSlotReader
	mu      sync.Mutex
	queries []string
	maxRows []int
	block   bool
}

func (s *spyReader) QueryRows(ctx context.Context, q string, maxRows int, args ...any) ([]map[string]any, error) {
	s.mu.Lock()
	s.queries = append(s.queries, q)
	s.maxRows = append(s.maxRows, maxRows)
	block := s.block
	s.mu.Unlock()
	if block {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return s.LiveSlotReader.QueryRows(ctx, q, maxRows, args...)
}

func TestCommerceCapsAndReadOnlyStaticSQL(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w, `CREATE TABLE cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`)
	spy := &spyReader{LiveSlotReader: f.store}
	reg := NewCustomSlotRegistry(spy, t.TempDir())
	reg.ResolveBatch(context.Background(), keysOf(t, "custom:commerce_price:mug", "custom:commerce_stock:5", "custom:cart_badge"), "1")
	if len(spy.queries) == 0 {
		t.Fatal("no queries recorded")
	}
	for i, q := range spy.queries {
		if !strings.HasPrefix(strings.TrimSpace(q), "SELECT") || ValidateReadOnlySQL(q) != nil {
			t.Errorf("query is not a read-only SELECT: %s", q)
		}
		if strings.Contains(q, "mug") || strings.Contains(q, "MUG") {
			t.Errorf("a value was spliced into SQL: %s", q)
		}
		if spy.maxRows[i] <= 0 || spy.maxRows[i] > customSlotMaxRows {
			t.Errorf("row cap missing (%d): %s", spy.maxRows[i], q)
		}
	}
}

func TestCommerceTimeoutIsEnforced(t *testing.T) {
	f := commerceFixture(t, "table")
	spy := &spyReader{LiveSlotReader: f.store, block: true}
	reg := NewCustomSlotRegistry(spy, t.TempDir())
	start := time.Now()
	got := reg.ResolveBatch(context.Background(), keysOf(t, "custom:commerce_price:mug", "custom:cart_badge"), "1")
	if len(got) != 0 {
		t.Fatalf("a timed out read must omit the keys: %v", got)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("500 ms bound not enforced: %v", d)
	}
}

func TestCommerceResultOverCapIsOmitted(t *testing.T) {
	f := commerceFixture(t, "jsonb")
	big := strings.Repeat("x", customSlotMaxResult+10)
	mustExec(t, f.w, `INSERT INTO custom_entries VALUES (20,'products','big','published','{"price":"`+big+`","catalog_status":"active"}')`)
	if got := f.resolve(t, "", "custom:commerce_price:big", "custom:commerce_price:mug"); got["custom:commerce_price:big"] != nil || got["custom:commerce_price:mug"] != 29.99 {
		t.Fatalf("result cap: %d keys", len(got))
	}
}

func TestCommerceCartUserIDBoundNotSpliced(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w,
		`CREATE TABLE cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO cart_items (user_id, quantity) VALUES (1,2)`)
	got := f.resolve(t, "1 OR 1=1", "custom:cart_badge")
	if v, ok := got["custom:cart_badge"]; ok && v != int64(0) {
		t.Fatalf("injection-like user id must not widen the sum: %v", got)
	}
}

func TestCommerceCartBadgeAuthStandardKey(t *testing.T) {
	const key = "cart:badge:auth"
	f := commerceFixture(t, "table")
	get := func(uid string, raw ...string) map[string]any {
		t.Helper()
		got, err := f.store.GetBatch(context.Background(), keysOf(t, raw...), uid)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	// Both tables missing: 0 for an authenticated user, omitted for anonymous.
	if got := get("1", key); got[key] != int64(0) {
		t.Fatalf("no cart tables: %v", got)
	}
	mustExec(t, f.w,
		`CREATE TABLE cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO cart_items (user_id, quantity) VALUES (1,2),(1,3),(2,40)`)
	if got := get("", key); len(got) != 0 {
		t.Fatalf("anonymous must omit the key: %v", got)
	}
	for uid, want := range map[string]int64{"1": 5, "2": 40, "3": 0} {
		got := get(uid, key)
		if got[key] != want {
			t.Errorf("user %s: %v want %d", uid, got, want)
		}
		if c := f.resolve(t, uid, "custom:cart_badge")["custom:cart_badge"]; c != got[key] {
			t.Errorf("user %s: custom %v differs from standard %v", uid, c, got[key])
		}
	}
	// Other standard :auth keys keep the users allowlist and ride along unharmed.
	mustExec(t, f.w, `UPDATE users SET name='Ann' WHERE id=1`)
	got := get("1", key, "users:name:auth", "cart:other:auth", "orders:total:auth")
	if got[key] != int64(5) || got["users:name:auth"] != "Ann" || len(got) != 2 {
		t.Fatalf("mixed batch: %v", got)
	}
	if got := get("1", "cart:other:auth"); len(got) != 0 {
		t.Fatalf("only cart:badge:auth is aliased: %v", got)
	}
	// ext_cart_items wins.
	mustExec(t, f.w,
		`CREATE TABLE ext_cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO ext_cart_items (user_id, quantity) VALUES (1,11)`)
	if got := get("1", key); got[key] != int64(11) {
		t.Fatalf("ext_cart_items first: %v", got)
	}
}

func TestCommerceCartBadgeAuthKeyHydratedPersonalized(t *testing.T) {
	f := commerceFixture(t, "table")
	mustExec(t, f.w,
		`CREATE TABLE cart_items (id integer PRIMARY KEY, user_id integer, quantity integer)`,
		`INSERT INTO cart_items (user_id, quantity) VALUES (1,2),(1,3),(2,40)`)
	insertSession(t, f.w, "sess-1", 1, time.Now().Add(time.Hour))
	h := NewEdgeHydrator(HydratorConfig{Reader: f.store, Custom: f.reg, Checker: ReaderSessionChecker{Reader: f.store}, Secret: testSecret})
	doc := []byte(`<html><body><script type="text/plain" data-live-slot-token="cart:badge:auth"></script></body></html>`)
	anon := h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	if _, ok := extractLiveSlots(t, anon.Body)["cart:badge:auth"]; ok || anon.Personalized {
		t.Fatalf("anonymous: %s", anon.Body)
	}
	res := h.HydrateHTMLResult(context.Background(), userReq(t, "1", "sess-1"), doc)
	if extractLiveSlots(t, res.Body)["cart:badge:auth"] != float64(5) || !res.Personalized {
		t.Fatalf("hydrated: %s", res.Body)
	}
	hdr := http.Header{"Cache-Control": {"public, max-age=60"}}
	ApplyHydratedHeaders(hdr, res)
	if hdr.Get("Cache-Control") != "private, no-store" || hdr.Get("Vary") != "Cookie" {
		t.Fatalf("headers: %v", hdr)
	}
}
