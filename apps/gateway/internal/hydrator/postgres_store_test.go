package hydrator

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
)

type recordedQuery struct {
	q    string
	args []any
}

// newRecordingPGStore builds the PostgreSQL dialect over a recording backend.
func newRecordingPGStore(rows func(q string) []rowMap) (*sqlStore, *[]recordedQuery) {
	var mu sync.Mutex
	var log []recordedQuery
	s := newPostgresSQLStore(&pgPool{sem: make(chan struct{}, 1)})
	s.run = func(_ context.Context, q string, _ int, args []any) ([]rowMap, error) {
		mu.Lock()
		log = append(log, recordedQuery{q, args})
		mu.Unlock()
		return rows(q), nil
	}
	return s, &log
}

func TestNewLiveSlotReaderFactoryErrors(t *testing.T) {
	ctx := context.Background()
	for _, c := range []struct{ driver, path, dsn string }{
		{"", "x", "y"}, {"mysql", "x", "y"}, {"sqlite", "", ""}, {"postgres", "", ""},
	} {
		if r, err := NewLiveSlotReader(ctx, c.driver, c.path, c.dsn); err == nil {
			_ = r.Close()
			t.Errorf("%+v must fail", c)
		}
	}
	path, _ := newSQLiteFixture(t)
	r, err := NewLiveSlotReader(ctx, "sqlite", path, "")
	if err != nil || r.Dialect() != "sqlite" {
		t.Fatalf("sqlite factory: %v", err)
	}
	_ = r.Close()
}

func TestPostgresStorePoolBounds(t *testing.T) {
	if pgMaxConns != 24 || pgMinConns != 4 {
		t.Fatalf("pool bounds: %d/%d", pgMaxConns, pgMinConns)
	}
	cfg, err := postgresConnConfig("postgres://u:p@localhost:5432/db")
	if err != nil || cfg.RuntimeParams["default_transaction_read_only"] != "on" {
		t.Fatalf("config: %v %v", cfg, err)
	}
	if _, err := postgresConnConfig("://bad:secretpw@@"); err == nil || strings.Contains(err.Error(), "secretpw") {
		t.Fatalf("parse error must be redacted: %v", err)
	}
	if _, err := NewPostgresStore(context.Background(), "postgres://admin:topsecret@127.0.0.1:1/db?sslmode=disable&connect_timeout=1"); err == nil || strings.Contains(err.Error(), "topsecret") {
		t.Fatalf("connect error must be redacted: %v", err)
	}
}

func TestPostgresStoreQueryBuilder(t *testing.T) {
	s, log := newRecordingPGStore(func(q string) []rowMap {
		switch {
		case strings.Contains(q, `FROM "posts"`):
			return []rowMap{{"id": int64(1), "views": 42.0, "title": "Hello"}}
		case strings.Contains(q, `FROM "users"`):
			return []rowMap{{"id": int64(7), "name": "Alice"}}
		}
		return nil
	})
	got, err := s.GetBatch(context.Background(), keysOf(t, "posts:views:1", "posts:title:1", "users:name:auth",
		"posts:content:1", "posts:slug:1", "users:password:auth", "users:email:auth"), "7")
	if err != nil {
		t.Fatal(err)
	}
	if got["posts:views:1"] != 42.0 || got["posts:title:1"] != "Hello" || got["users:name:auth"] != "Alice" || len(got) != 3 {
		t.Fatalf("values: %v", got)
	}
	for _, q := range *log {
		if strings.Contains(q.q, "?") || !strings.Contains(q.q, "$1") {
			t.Errorf("postgres queries must use $N parameters: %s", q.q)
		}
		for _, banned := range []string{"content", "slug", "password", "email"} {
			if strings.Contains(q.q, `"`+banned+`"`) {
				t.Errorf("disallowed column %s reached SQL: %s", banned, q.q)
			}
		}
		if strings.Contains(q.q, "published") && !strings.Contains(q.q, `"_status" = 'published'`) {
			t.Errorf("published predicate missing: %s", q.q)
		}
	}
	if len(*log) != 2 {
		t.Fatalf("expected one query per table, got %d", len(*log))
	}
}

func TestPostgresStoreRejectsBeforeAnyCall(t *testing.T) {
	s, log := newRecordingPGStore(func(string) []rowMap { return nil })
	if _, err := s.GetBatch(context.Background(), make([]LiveSlotKey, 51), ""); err != ErrBatchTooLarge {
		t.Fatalf("expected ErrBatchTooLarge, got %v", err)
	}
	got, err := s.GetBatch(context.Background(), keysOf(t, "users:name:auth", "posts:content:1", "users:password:auth", "posts:slug:1"), "")
	if err != nil || len(got) != 0 || len(*log) != 0 {
		t.Fatalf("disallowed keys must not reach the database: %v %v %d", got, err, len(*log))
	}
}

func TestPostgresStoreCustomEntryDollarPlaceholders(t *testing.T) {
	s, log := newRecordingPGStore(func(q string) []rowMap {
		switch {
		case strings.Contains(q, `custom_schemas`):
			return []rowMap{{"slug": "properties", "storage_engine": "jsonb",
				"rbac_rules": map[string]any{"read": "public"},
				"fields":     []any{map[string]any{"name": "price", "type": "number", "liveSlotPublic": true}}}}
		case strings.Contains(q, `custom_entries`):
			return []rowMap{{"id": int64(3), "slug": "austin-villa", "data": map[string]any{"price": 450000.0}}}
		}
		return nil
	})
	got, err := s.GetBatch(context.Background(), keysOf(t, "properties:price:austin-villa"), "")
	if err != nil || got["properties:price:austin-villa"] != 450000.0 {
		t.Fatalf("custom entry: %v %v", got, err)
	}
	for _, q := range *log {
		if strings.Contains(q.q, "?") {
			t.Errorf("question-mark placeholder in postgres query: %s", q.q)
		}
	}
}

// TestPostgresStoreIntegration needs a real PostgreSQL: set TEST_DATABASE_URL.
func TestPostgresStoreIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	schema := fmt.Sprintf("gw_test_%d", os.Getpid())
	setup, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer setup.Close(ctx)
	ddl := []string{
		`DROP SCHEMA IF EXISTS ` + schema + ` CASCADE`, `CREATE SCHEMA ` + schema, `SET search_path TO ` + schema,
		`CREATE TABLE posts (id serial PRIMARY KEY, title text, slug text, content text, views numeric, _status text)`,
		`CREATE TABLE users (id serial PRIMARY KEY, name text, email text, password text, admin_skin text)`,
		`CREATE TABLE users_roles ("order" int, parent_id int, value text)`,
		`INSERT INTO posts (title, slug, content, views, _status) VALUES ('Hello','hello','SECRET',42,'published'),('Draft','d','x',7,'draft')`,
		`INSERT INTO users (name, email, password) VALUES ('Alice','a@x','h1'),('Bob','b@x','h2')`,
		`INSERT INTO users_roles VALUES (0,1,'editor')`,
	}
	for _, s := range ddl {
		if _, err := setup.Exec(ctx, s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	defer setup.Exec(ctx, `DROP SCHEMA `+schema+` CASCADE`)
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	st, err := NewPostgresStore(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	got, err := st.GetBatch(ctx, keysOf(t, "posts:views:1", "posts:title:2", "users:name:auth", "users:roles:auth", "posts:content:1"), "1")
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(got["posts:views:1"]) != "42" || got["users:name:auth"] != "Alice" {
		t.Fatalf("values: %v", got)
	}
	if _, ok := got["posts:title:2"]; ok {
		t.Fatal("drafts must be omitted")
	}
	if _, ok := got["posts:content:1"]; ok {
		t.Fatal("disallowed field must be omitted")
	}
	anon, _ := st.GetBatch(ctx, keysOf(t, "users:name:auth"), "")
	if len(anon) != 0 {
		t.Fatal("anonymous must omit :auth keys")
	}
}
