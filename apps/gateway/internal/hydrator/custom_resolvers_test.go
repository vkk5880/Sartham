package hydrator

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const testSecret = "payload-secret-0123456789"

func signToken(t *testing.T, secret string, method jwt.SigningMethod, claims jwt.MapClaims) string {
	t.Helper()
	var key any = DeriveJWTKey(secret)
	if method == jwt.SigningMethodNone {
		key = jwt.UnsafeAllowNoneSignatureType
	}
	s, err := jwt.NewWithClaims(method, claims).SignedString(key)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func goodClaims() jwt.MapClaims {
	return jwt.MapClaims{"id": "10", "collection": "users", "sid": "sess-1", "email": "a@x.test", "exp": time.Now().Add(time.Hour).Unix(), "iat": time.Now().Unix()}
}

func cookieReq(token string) *http.Request {
	r := httptest.NewRequest("GET", "/", nil)
	r.AddCookie(&http.Cookie{Name: "payload-token", Value: token})
	return r
}

func insertSession(t *testing.T, w *sql.DB, sid string, user int, expires time.Time) {
	t.Helper()
	if _, err := w.Exec(`INSERT INTO users_sessions VALUES (0, ?, ?, '2026-01-01T00:00:00.000Z', ?)`, user, sid, expires.UTC().Format("2006-01-02T15:04:05.000Z")); err != nil {
		t.Fatal(err)
	}
}

type errChecker struct{}

func (errChecker) SessionActive(context.Context, string, string, time.Time) (bool, error) {
	return false, errors.New("db down")
}

func TestAuthContextKeyDerivationMatchesPayload(t *testing.T) {
	// sha256("secret") hex truncated to 32 characters, as Payload 3.94.2 derives it.
	if got := string(DeriveJWTKey("secret")); got != "2bb80d537b1da3e38bd30361aa855686" {
		t.Fatalf("key: %s", got)
	}
	if string(DeriveJWTKey("  secret\n")) != string(DeriveJWTKey("secret")) {
		t.Fatal("the secret must be trimmed")
	}
}

func TestAuthContextVerifiesTokenAndSession(t *testing.T) {
	path, w := newSQLiteFixture(t)
	store, _ := NewSQLiteStore(path)
	defer store.Close()
	checker := ReaderSessionChecker{Reader: store}
	insertSession(t, w, "sess-1", 10, time.Now().Add(time.Hour))
	insertSession(t, w, "expired", 10, time.Now().Add(-time.Hour))
	insertSession(t, w, "other-user", 11, time.Now().Add(time.Hour))
	ctx := context.Background()
	now := time.Now()

	if id, unavail := ExtractVerifiedUserID(ctx, cookieReq(signToken(t, testSecret, jwt.SigningMethodHS256, goodClaims())), testSecret, checker, now); id != "10" || unavail {
		t.Fatalf("valid token: %q %v", id, unavail)
	}
	numeric := goodClaims()
	numeric["id"] = 10
	if id, _ := ExtractVerifiedUserID(ctx, cookieReq(signToken(t, testSecret, jwt.SigningMethodHS256, numeric)), testSecret, checker, now); id != "10" {
		t.Fatalf("numeric id claim: %q", id)
	}
	hdr := httptest.NewRequest("GET", "/", nil)
	hdr.Header.Set("Authorization", "JWT "+signToken(t, testSecret, jwt.SigningMethodHS256, goodClaims()))
	if id, _ := ExtractVerifiedUserID(ctx, hdr, testSecret, checker, now); id != "10" {
		t.Fatalf("Authorization header: %q", id)
	}

	bad := map[string]string{}
	expiredSession := goodClaims()
	expiredSession["sid"] = "expired"
	bad["expired session"] = signToken(t, testSecret, jwt.SigningMethodHS256, expiredSession)
	missingSession := goodClaims()
	missingSession["sid"] = "deleted"
	bad["deleted session"] = signToken(t, testSecret, jwt.SigningMethodHS256, missingSession)
	foreignSession := goodClaims()
	foreignSession["sid"] = "other-user"
	bad["session of another user"] = signToken(t, testSecret, jwt.SigningMethodHS256, foreignSession)
	wrongCollection := goodClaims()
	wrongCollection["collection"] = "customers"
	bad["wrong collection"] = signToken(t, testSecret, jwt.SigningMethodHS256, wrongCollection)
	noSID := goodClaims()
	delete(noSID, "sid")
	bad["no sid"] = signToken(t, testSecret, jwt.SigningMethodHS256, noSID)
	expiredToken := goodClaims()
	expiredToken["exp"] = time.Now().Add(-time.Minute).Unix()
	bad["expired token"] = signToken(t, testSecret, jwt.SigningMethodHS256, expiredToken)
	noExp := goodClaims()
	delete(noExp, "exp")
	bad["no exp"] = signToken(t, testSecret, jwt.SigningMethodHS256, noExp)
	badVersion := goodClaims()
	badVersion["authVersion"] = 2
	bad["authVersion"] = signToken(t, testSecret, jwt.SigningMethodHS256, badVersion)
	bad["forged signature"] = signToken(t, "another-secret-0123456789", jwt.SigningMethodHS256, goodClaims())
	bad["alg none"] = signToken(t, testSecret, jwt.SigningMethodNone, goodClaims())
	bad["HS512"] = signToken(t, testSecret, jwt.SigningMethodHS512, goodClaims())
	bad["garbage"] = "not.a.jwt"
	for name, tok := range bad {
		if id, unavail := ExtractVerifiedUserID(ctx, cookieReq(tok), testSecret, checker, now); id != "" || unavail {
			t.Errorf("%s must be rejected: %q %v", name, id, unavail)
		}
	}
	if id, un := ExtractVerifiedUserID(ctx, httptest.NewRequest("GET", "/", nil), testSecret, checker, now); id != "" || un {
		t.Fatal("no token is anonymous")
	}
	if id, un := ExtractVerifiedUserID(ctx, cookieReq(signToken(t, testSecret, jwt.SigningMethodHS256, goodClaims())), testSecret, errChecker{}, now); id != "" || !un {
		t.Fatalf("an unavailable checker must report fallback: %q %v", id, un)
	}
	if _, un := ExtractVerifiedUserID(ctx, cookieReq("x.y.z"), "", checker, now); !un {
		t.Fatal("a token with no configured secret must fall back to the CMS")
	}
}

func TestAuthContextMissingSessionsTableFallsBack(t *testing.T) {
	path, w := newSQLiteFixture(t)
	_, _ = w.Exec(`DROP TABLE users_sessions`)
	store, _ := NewSQLiteStore(path)
	defer store.Close()
	_, un := ExtractVerifiedUserID(context.Background(), cookieReq(signToken(t, testSecret, jwt.SigningMethodHS256, goodClaims())), testSecret, ReaderSessionChecker{Reader: store}, time.Now())
	if !un {
		t.Fatal("an unreadable session table must report fallback")
	}
}

func TestCustomResolversValidateReadOnlySQL(t *testing.T) {
	good := []string{"SELECT 1", "select discount from t where user_id = :auth and tier = ?", "SELECT a FROM b WHERE c = $1"}
	bad := []string{"DROP TABLE users", "SELECT 1; DROP TABLE x", "DELETE FROM t", "SELECT * FROM t -- c", "SELECT /* c */ 1", "ATTACH DATABASE 'x' AS y",
		"INSERT INTO t VALUES (1)", "UPDATE t SET a=1", "PRAGMA writable_schema=1", "SELECT 1 INTO OUTFILE 'x'", "", " WITH x AS (SELECT 1) SELECT 1",
		"SELECT\x00 1", "SELECT '" + strings.Repeat("a", 4200) + "'", "SELECT load_extension('x')"}
	for _, q := range good {
		if err := ValidateReadOnlySQL(q); err != nil {
			t.Errorf("%q must pass: %v", q, err)
		}
	}
	for _, q := range bad {
		if err := ValidateReadOnlySQL(q); err == nil {
			t.Errorf("%q must be rejected", q)
		}
	}
}

type countingReader struct {
	LiveSlotReader
	calls atomic.Int64
}

func (c *countingReader) QueryRows(ctx context.Context, q string, maxRows int, args ...any) ([]map[string]any, error) {
	c.calls.Add(1)
	return c.LiveSlotReader.QueryRows(ctx, q, maxRows, args...)
}

func writeManifest(t *testing.T, dir, slug, body string) {
	t.Helper()
	p := filepath.Join(dir, "themes", slug)
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p, "manifest.json"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func resolverFixture(t *testing.T) (*CustomSlotRegistry, *countingReader, string, *sql.DB) {
	t.Helper()
	path, w := newSQLiteFixture(t)
	for _, s := range []string{
		`CREATE TABLE member_discounts (user_id integer, tier text, discount integer)`,
		`INSERT INTO member_discounts VALUES (10,'VIP Member',15),(20,'VIP Member',25)`,
		`CREATE TABLE promos (id integer, text text, active integer)`,
		`INSERT INTO promos VALUES (1,'Spring sale',1)`,
		`CREATE TABLE numbers (n integer)`,
		`INSERT INTO theme_tokens VALUES (1,'theme-a','1.0.0')`,
	} {
		if _, err := w.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := w.Exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 200) INSERT INTO numbers SELECT x FROM c`); err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	writeManifest(t, dataDir, "theme-a", `{"slug":"theme-a","version":"1.0.0","customSlots":[
		{"name":"member_discount","sqlTemplate":"SELECT discount FROM member_discounts WHERE user_id = :auth AND tier = ?","requiresAuth":true},
		{"name":"promo_banner","sqlTemplate":"SELECT text FROM promos WHERE active = 1 LIMIT 1"},
		{"name":"too_many","sqlTemplate":"SELECT n FROM numbers"},
		{"name":"huge","sqlTemplate":"SELECT hex(zeroblob(40000))"},
		{"name":"slow","sqlTemplate":"SELECT (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 2000000000) SELECT count(*) FROM c)"},
		{"name":"commerce_price","sqlTemplate":"SELECT 'hijack'"}]}`)
	store, err := NewSQLiteStore(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cr := &countingReader{LiveSlotReader: store}
	reg := NewCustomSlotRegistry(cr, dataDir)
	if err := reg.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	return reg, cr, dataDir, w
}

func TestCustomResolversResolvePerUser(t *testing.T) {
	reg, cr, _, _ := resolverFixture(t)
	ctx := context.Background()
	keys := keysOf(t, "custom:member_discount:VIP%20Member", "custom:promo_banner")
	a := reg.ResolveBatch(ctx, keys, "10")
	b := reg.ResolveBatch(ctx, keys, "20")
	if a["custom:member_discount:VIP%20Member"] != int64(15) || b["custom:member_discount:VIP%20Member"] != int64(25) {
		t.Fatalf("per-user values: %v %v", a, b)
	}
	if a["custom:promo_banner"] != "Spring sale" {
		t.Fatalf("public slot: %v", a)
	}
	before := cr.calls.Load()
	anon := reg.ResolveBatch(ctx, keys, "")
	if _, ok := anon["custom:member_discount:VIP%20Member"]; ok || anon["custom:promo_banner"] != "Spring sale" {
		t.Fatalf("anonymous must omit the auth-bound slot: %v", anon)
	}
	if cr.calls.Load()-before != 1 {
		t.Fatalf("auth-bound slot must run zero SQL for anonymous, calls=%d", cr.calls.Load()-before)
	}
	if !reg.RequiresAuth(keysOf(t, "custom:member_discount:x")[0]) || reg.RequiresAuth(keysOf(t, "custom:promo_banner")[0]) {
		t.Fatal("RequiresAuth classification wrong")
	}
	if got := reg.ResolveBatch(ctx, keysOf(t, "custom:member_discount"), "10"); len(got) != 0 {
		t.Fatalf("the 2-segment key has no argument for ?: %v", got)
	}
}

func TestCustomResolversOnlyActiveThemeVersionIsCallable(t *testing.T) {
	reg, _, dataDir, w := resolverFixture(t)
	ctx := context.Background()
	if _, err := w.Exec(`UPDATE theme_tokens SET active_theme_version = '2.0.0'`); err != nil {
		t.Fatal(err)
	}
	if err := reg.Reload(ctx); err != nil {
		t.Fatal(err)
	}
	if got := reg.ResolveBatch(ctx, keysOf(t, "custom:promo_banner"), "10"); len(got) != 0 {
		t.Fatalf("inactive version must not resolve: %v", got)
	}
	writeManifest(t, dataDir, "theme-a", `{"slug":"theme-a","version":"2.0.0","customSlots":[{"name":"promo_banner","sqlTemplate":"SELECT 'v2'"}]}`)
	_ = reg.Reload(ctx)
	if got := reg.ResolveBatch(ctx, keysOf(t, "custom:promo_banner"), ""); got["custom:promo_banner"] != "v2" {
		t.Fatalf("the active version's slot must win: %v", got)
	}
	if reg.ActiveTheme() != "theme-a@2.0.0" {
		t.Fatal(reg.ActiveTheme())
	}
}

func TestCustomResolversCommerceBuiltinsResolveRows(t *testing.T) {
	reg, _, _, w := resolverFixture(t)
	for _, q := range []string{
		`INSERT INTO custom_schemas VALUES (10,'products','table','published','{"read":"public"}','[{"name":"sku","type":"text"},{"name":"price","type":"number","liveSlotPublic":true},{"name":"stock","type":"number","liveSlotPublic":true},{"name":"catalog_status","type":"text"}]')`,
		`CREATE TABLE ext_products (id integer, slug text, status text, title text, price real, stock integer, catalog_status text, sku text)`,
		`INSERT INTO ext_products VALUES (1,'kit','published','Kit',19.5,7,'active','starter-kit'),(2,'old','published','Old',5,0,'draft','old-kit')`,
		// A physical legacy "products" table is no longer read (Door 1 never creates it).
		`CREATE TABLE products (id integer, slug text, price real, stock integer, status text)`,
		`INSERT INTO products VALUES (9,'legacy',3.25,4,'published')`,
	} {
		if _, err := w.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	got := reg.ResolveBatch(context.Background(), keysOf(t, "custom:commerce_price:starter-kit", "custom:commerce_stock:1", "custom:commerce_price:old-kit", "custom:commerce_price:legacy", "custom:commerce_stock:9"), "")
	if len(got) != 2 {
		t.Fatalf("want 2 resolved slots, got %v", got)
	}
	for raw, want := range map[string]any{"custom:commerce_price:starter-kit": 19.5, "custom:commerce_stock:1": int64(7)} {
		if got[raw] != want {
			t.Fatalf("%s = %v (%T), want %v", raw, got[raw], got[raw], want)
		}
	}
	if _, ok := got["custom:commerce_price:old-kit"]; ok {
		t.Fatal("non-active product must not resolve")
	}
}

func TestCustomResolversBuiltinsAndMissingCommerceTables(t *testing.T) {
	reg, _, _, _ := resolverFixture(t)
	ctx := context.Background()
	got := reg.ResolveBatch(ctx, keysOf(t, "custom:commerce_price:sku-1", "custom:commerce_stock:sku-1", "custom:cart_badge"), "10")
	// Product keys are omitted; cart_badge is 0 for an authenticated user, as in the CMS.
	if len(got) != 1 || got["custom:cart_badge"] != int64(0) {
		t.Fatalf("absent commerce tables must omit the product slots: %v", got)
	}
	if !reg.RequiresAuth(keysOf(t, "custom:cart_badge")[0]) || reg.RequiresAuth(keysOf(t, "custom:commerce_price:x")[0]) {
		t.Fatal("cart_badge is auth-bound, commerce_price is not")
	}
	if s, _ := reg.lookup("commerce_price"); strings.Contains(s.SQLTemplate, "hijack") {
		t.Fatal("a theme must not override a built-in slot")
	}
}

func TestCustomResolversRejectsUnsafeManifestsAtLoad(t *testing.T) {
	reg, _, dataDir, _ := resolverFixture(t)
	for i, tpl := range []string{"DROP TABLE users", "DELETE FROM users", "ATTACH DATABASE 'x' AS y", "SELECT 1; SELECT 2", "SELECT 1 -- x", "SELECT /* x */ 1"} {
		slug := "evil-" + string(rune('a'+i))
		writeManifest(t, dataDir, slug, `{"slug":"`+slug+`","version":"1.0.0","customSlots":[{"name":"x","sqlTemplate":"`+tpl+`"}]}`)
	}
	writeManifest(t, dataDir, "mismatch", `{"slug":"other","version":"1.0.0"}`)
	_ = reg.Reload(context.Background())
	if n := len(reg.LoadErrors()); n != 7 {
		t.Fatalf("expected 7 rejected manifests, got %d: %v", n, reg.LoadErrors())
	}
	for _, e := range reg.LoadErrors() {
		if strings.Contains(e, dataDir) {
			t.Errorf("load error leaks a path: %s", e)
		}
	}
}

func TestCustomResolversEnforceCaps(t *testing.T) {
	reg, _, _, _ := resolverFixture(t)
	ctx := context.Background()
	if got := reg.ResolveBatch(ctx, keysOf(t, "custom:too_many"), "10"); len(got) != 0 {
		t.Fatalf("a result with more than 100 rows must be aborted: %v", got)
	}
	if got := reg.ResolveBatch(ctx, keysOf(t, "custom:huge"), "10"); len(got) != 0 {
		t.Fatalf("a result over 64 KiB must be aborted: %d keys", len(got))
	}
	start := time.Now()
	if got := reg.ResolveBatch(ctx, keysOf(t, "custom:slow"), "10"); len(got) != 0 {
		t.Fatalf("a slow query must be aborted: %v", got)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("the 500 ms bound was not enforced: %v", d)
	}
}

func TestCustomResolversBindTemplate(t *testing.T) {
	q, args, err := bindTemplate("SELECT a FROM t WHERE u = :auth AND v = ? AND w = $1 AND x = {{auth}} AND y = :auth_user_id", "postgres", []string{"one"}, "7")
	if err != nil || q != "SELECT a FROM t WHERE u = $1 AND v = $2 AND w = $3 AND x = $4 AND y = $5" || len(args) != 5 || args[0] != int64(7) || args[1] != "one" {
		t.Fatalf("postgres bind: %q %v %v", q, args, err)
	}
	q, args, err = bindTemplate("SELECT 1 WHERE a = ? AND b = :auth", "sqlite", []string{"x"}, "u-1")
	if err != nil || q != "SELECT 1 WHERE a = ? AND b = ?" || args[1] != "u-1" {
		t.Fatalf("sqlite bind: %q %v %v", q, args, err)
	}
	if _, _, err := bindTemplate("SELECT ?", "sqlite", nil, ""); err == nil {
		t.Fatal("a missing argument must fail")
	}
	if _, _, err := bindTemplate("SELECT $2", "sqlite", []string{"a"}, ""); err == nil {
		t.Fatal("an out-of-range $N must fail")
	}
}

func TestIsMissingTableErr(t *testing.T) {
	for msg, want := range map[string]bool{
		`ERROR: relation "ext_products" does not exist (SQLSTATE 42P01)`: true,
		"no such table: ext_products":                                    true,
		"context deadline exceeded":                                      false,
	} {
		if got := isMissingTableErr(errors.New(msg)); got != want {
			t.Errorf("%q: got %v", msg, got)
		}
	}
	if isMissingTableErr(nil) {
		t.Error("nil")
	}
}
