package hydrator

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const sqliteFixtureSchema = `
CREATE TABLE posts (id integer PRIMARY KEY, title text, slug text, content text, views numeric, _status text);
CREATE TABLE pages (id integer PRIMARY KEY, title text, slug text, _status text);
CREATE TABLE users (id integer PRIMARY KEY, name text, email text, password text, admin_skin text);
CREATE TABLE users_roles ("order" integer, parent_id integer, value text);
CREATE TABLE users_sessions (_order integer, _parent_id integer, id text, created_at text, expires_at text);
CREATE TABLE theme_tokens (id integer PRIMARY KEY, active_theme_slug text, active_theme_version text);
CREATE TABLE custom_schemas (id integer PRIMARY KEY, slug text, storage_engine text, status text, rbac_rules text, fields text);
CREATE TABLE custom_entries (id integer PRIMARY KEY, schema_slug text, slug text, status text, data text);
CREATE TABLE ext_events (id integer PRIMARY KEY, slug text, status text, ticket_price numeric, internal_notes text, sold_out integer);
`

// newSQLiteFixture builds a WAL database like the migrated Payload schema and
// returns the path plus the open writer (kept open so -shm stays alive).
func newSQLiteFixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cms.db")
	w, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(OFF)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = w.Close() })
	w.SetMaxOpenConns(1)
	if _, err := w.Exec(sqliteFixtureSchema); err != nil {
		t.Fatal(err)
	}
	pub := `{"read":"public","create":"editor","update":"editor","delete":"superadmin"}`
	priv := `{"read":"editor","create":"editor","update":"editor","delete":"superadmin"}`
	jobFields := `[{"name":"price","type":"number","liveSlotPublic":true},{"name":"internal_notes","type":"text","liveSlotPublic":false},{"name":"ownerEmail","type":"text"}]`
	evFields := `[{"name":"ticket_price","type":"number","liveSlotPublic":true},{"name":"internal_notes","type":"text"},{"name":"sold_out","type":"boolean","liveSlotPublic":true}]`
	stmts := []string{
		`INSERT INTO posts VALUES (1,'Hello','hello','SECRET',42,'published'),(2,'Draft','draft','x',7,'draft')`,
		`INSERT INTO pages VALUES (2,'About','about','published')`,
		`INSERT INTO users VALUES (1,'Alice','a@x.test','hash1','dark'),(2,'Bob','b@x.test','hash2','light')`,
		`INSERT INTO users_roles VALUES (0,1,'editor'),(1,1,'admin'),(0,2,'viewer')`,
		`INSERT INTO custom_schemas VALUES (1,'properties','jsonb','published','` + pub + `','` + jobFields + `')`,
		`INSERT INTO custom_schemas VALUES (2,'events','table','published','` + pub + `','` + evFields + `')`,
		`INSERT INTO custom_schemas VALUES (3,'secret','jsonb','published','` + priv + `','` + jobFields + `')`,
		`INSERT INTO custom_entries VALUES (1,'properties','austin-villa','published','{"price":450000,"internal_notes":"hush","ownerEmail":"o@x.test"}')`,
		`INSERT INTO custom_entries VALUES (2,'properties','draft-villa','draft','{"price":1}')`,
		`INSERT INTO custom_entries VALUES (3,'secret','s1','published','{"price":9}')`,
		`INSERT INTO ext_events VALUES (1,'launch-conf','published',99.5,'private',1)`,
	}
	for _, s := range stmts {
		if _, err := w.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	return path, w
}

func keysOf(t *testing.T, raw ...string) []LiveSlotKey {
	t.Helper()
	ks, err := ValidateLiveSlotBatch(raw)
	if err != nil {
		t.Fatal(err)
	}
	return ks
}

func TestParseLiveSlotKey(t *testing.T) {
	good := []string{"posts:views:1", "users:name:auth", "custom:member_discount", "custom:member_discount:VIP%20Member",
		"ext_events:ticket_price:launch-conf", "job-listings:jobTitle:senior-eng", "custom:tier:tier~1.0"}
	for _, k := range good {
		if _, err := ParseLiveSlotKey(k); err != nil {
			t.Errorf("%q should parse: %v", k, err)
		}
	}
	bad := []string{"../bad", "custom:bad:../etc", "custom:bad:%2fetc", "custom:bad:%2Fetc", "custom:bad:%2E%2E", "custom:bad:%5C",
		"custom:bad:%zz", "custom:bad:VIP Member", "custom:bad:a,b", "custom:bad:a\nb", "custom:custom:x", "custom:", "",
		"posts:views", "posts:views:1:2", "Posts:views:1", "posts:1views:1", "custom:bad:" + strings.Repeat("a", 129),
		"posts:views:" + strings.Repeat("a", 260)}
	for _, k := range bad {
		if _, err := ParseLiveSlotKey(k); err == nil {
			t.Errorf("%q should be rejected", k)
		}
	}
	k, _ := ParseLiveSlotKey("custom:member_discount:VIP%20Member")
	if k.Kind != KindCustom || k.CustomName != "member_discount" || k.EncodedArgs != "VIP%20Member" {
		t.Fatalf("custom parse: %+v", k)
	}
}

func TestParseLiveSlotKeyGoldenFixture(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "cms", "tests", "fixtures", "liveslot_custom_keys.golden.json"))
	if err != nil {
		t.Skipf("golden fixture unavailable: %v", err)
	}
	var f struct {
		Wire []struct {
			Key   string `json:"key"`
			Valid bool   `json:"valid"`
		} `json:"wire"`
	}
	if err := json.Unmarshal(data, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Wire) == 0 {
		t.Fatal("fixture has no wire vectors")
	}
	for _, v := range f.Wire {
		_, err := ParseLiveSlotKey(v.Key)
		if (err == nil) != v.Valid {
			t.Errorf("%q: valid=%v but parse err=%v", v.Key, v.Valid, err)
		}
	}
}

func TestValidateLiveSlotBatchCaps(t *testing.T) {
	raw := make([]string, 51)
	for i := range raw {
		raw[i] = "posts:views:1"
	}
	if _, err := ValidateLiveSlotBatch(raw); err != ErrBatchTooLarge {
		t.Fatalf("51 duplicates must be rejected before dedup: %v", err)
	}
	ks, err := ValidateLiveSlotBatch(raw[:50])
	if err != nil || len(ks) != 1 {
		t.Fatalf("dedup failed: %v %v", ks, err)
	}
}

func TestSQLiteStoreGetBatch(t *testing.T) {
	path, _ := newSQLiteFixture(t)
	st, err := NewSQLiteStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	got, err := st.GetBatch(ctx, keysOf(t,
		"posts:views:1", "posts:title:1", "pages:title:2", "properties:price:austin-villa", "properties:price:1",
		"ext_events:ticket_price:launch-conf", "ext_events:sold_out:launch-conf",
		"users:name:auth", "users:roles:auth", "users:adminSkin:auth",
	), "1")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"posts:views:1": int64(42), "posts:title:1": "Hello", "pages:title:2": "About",
		"properties:price:austin-villa": float64(450000), "properties:price:1": float64(450000),
		"ext_events:ticket_price:launch-conf": 99.5, "ext_events:sold_out:launch-conf": true,
		"users:name:auth": "Alice", "users:adminSkin:auth": "dark"}
	for k, v := range want {
		gv, ok := got[k]
		if !ok || fmt.Sprint(gv) != fmt.Sprint(v) {
			t.Errorf("%s: got %v (%v) want %v", k, gv, ok, v)
		}
	}
	roles, _ := got["users:roles:auth"].([]any)
	if len(roles) != 2 || roles[0] != "editor" || roles[1] != "admin" {
		t.Errorf("roles: %v", got["users:roles:auth"])
	}
}

func TestSQLiteStoreOmitsDisallowedAndScopesAuth(t *testing.T) {
	path, _ := newSQLiteFixture(t)
	st, _ := NewSQLiteStore(path)
	defer st.Close()
	ctx := context.Background()
	omitted := keysOf(t, "posts:views:2", "posts:content:1", "posts:slug:1", "users:password:auth", "users:email:auth",
		"properties:internal_notes:austin-villa", "properties:ownerEmail:austin-villa", "properties:price:draft-villa",
		"secret:price:s1", "ext_events:internal_notes:launch-conf", "posts:views:999", "users:name:2",
		"ext_posts:title:1", "custom_entries:data:1", "posts:views:abc")
	got, err := st.GetBatch(ctx, omitted, "1")
	if err != nil || len(got) != 0 {
		t.Fatalf("expected empty result, got %v %v", got, err)
	}
	a, _ := st.GetBatch(ctx, keysOf(t, "users:name:auth"), "1")
	b, _ := st.GetBatch(ctx, keysOf(t, "users:name:auth"), "2")
	if a["users:name:auth"] != "Alice" || b["users:name:auth"] != "Bob" {
		t.Fatalf("auth scoping broken: %v %v", a, b)
	}
	anon, _ := st.GetBatch(ctx, keysOf(t, "users:name:auth", "posts:views:1"), "")
	if _, ok := anon["users:name:auth"]; ok || anon["posts:views:1"] == nil {
		t.Fatalf("anonymous must omit :auth keys only: %v", anon)
	}
	if _, err := st.GetBatch(ctx, make([]LiveSlotKey, 51), ""); err != ErrBatchTooLarge {
		t.Fatalf("oversized batch must fail: %v", err)
	}
}

func TestSQLiteStoreLegacySchemaTableFallback(t *testing.T) {
	path, w := newSQLiteFixture(t)
	if _, err := w.Exec(`ALTER TABLE custom_schemas RENAME TO _custom_schemas`); err != nil {
		t.Fatal(err)
	}
	st, _ := NewSQLiteStore(path)
	defer st.Close()
	got, err := st.GetBatch(context.Background(), keysOf(t, "properties:price:austin-villa"), "")
	if err != nil || got["properties:price:austin-villa"] == nil {
		t.Fatalf("legacy table fallback failed: %v %v", got, err)
	}
}

func TestSQLiteStoreNeverCreatesFile(t *testing.T) {
	dir := t.TempDir()
	if _, err := NewSQLiteStore(filepath.Join(dir, "missing.db")); err == nil {
		t.Fatal("a missing database must fail")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("store created files: %v", entries)
	}
}

func TestSQLiteStoreConcurrentReadsDuringWrites(t *testing.T) {
	path, w := newSQLiteFixture(t)
	st, _ := NewSQLiteStore(path)
	defer st.Close()
	var wg sync.WaitGroup
	var failures atomic.Int64
	stop := make(chan struct{})
	for i := 0; i < 500; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ks := []LiveSlotKey{{Raw: "posts:views:1", Kind: KindStandard, Table: "posts", Field: "views", ID: "1"}}
			for {
				select {
				case <-stop:
					return
				default:
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				if _, err := st.GetBatch(ctx, ks, ""); err != nil {
					failures.Add(1)
				}
				cancel()
				time.Sleep(time.Millisecond)
			}
		}()
	}
	for i := 0; i < 5000; i++ {
		if _, err := w.Exec(`UPDATE posts SET views = views + 1 WHERE id = 1`); err != nil {
			t.Fatal(err)
		}
	}
	close(stop)
	wg.Wait()
	if n := failures.Load(); n != 0 {
		t.Fatalf("%d reader errors", n)
	}
}
