package cache

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	_ "modernc.org/sqlite" // registers the "sqlite" driver
)

const routeLoadTimeout = 5 * time.Second

const routeQuery = `SELECT route_pattern, COALESCE(cache_mode, 'public_cached'), COALESCE(ttl_seconds, 86400) FROM template_routes`

// RouteSource loads the `template_routes` rows.
type RouteSource interface {
	LoadRules(ctx context.Context) ([]RouteRule, error)
}

// RouteStore reloads a RouteTree from a RouteSource. It is the only SQL toucher.
type RouteStore struct {
	tree   *RouteTree
	source RouteSource
	mu     sync.Mutex // serializes reloads
}

// NewRouteStore binds a tree to a source. It does not load.
func NewRouteStore(tree *RouteTree, source RouteSource) *RouteStore {
	return &RouteStore{tree: tree, source: source}
}

// Tree returns the matcher.
func (s *RouteStore) Tree() *RouteTree { return s.tree }

// Reload reads the table with a 5-second bound, validates the whole new tree and
// swaps it atomically. On any error it keeps the last safe snapshot, or fails
// closed to bypass when none exists, and returns the error.
func (s *RouteStore) Reload(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, routeLoadTimeout)
	defer cancel()
	rules, err := s.source.LoadRules(ctx)
	if err == nil {
		err = s.tree.ReplaceRules(rules)
	}
	if err != nil {
		if !s.tree.HasSnapshot() {
			s.tree.FailClosed()
		}
		return err
	}
	return nil
}

var errRouteSource = errors.New("cache: cannot read template_routes")

type sqliteRouteSource struct{ path string }

// NewSQLiteRouteSource reads cms.db strictly read-only.
func NewSQLiteRouteSource(dbPath string) RouteSource { return &sqliteRouteSource{path: dbPath} }

func (s *sqliteRouteSource) LoadRules(ctx context.Context) ([]RouteRule, error) {
	if _, err := os.Stat(s.path); err != nil {
		return nil, errRouteSource
	}
	if os.Getenv("MODERNC_SQLITE_OFD_LOCK") == "" {
		_ = os.Setenv("MODERNC_SQLITE_OFD_LOCK", "1")
	}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "query_only(1)")
	q.Add("_pragma", "busy_timeout(5000)")
	dsn := (&url.URL{Scheme: "file", Opaque: strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23").Replace(s.path), RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, errRouteSource
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	rows, err := db.QueryContext(ctx, routeQuery)
	if err != nil {
		return nil, errRouteSource
	}
	defer rows.Close()
	return scanRouteRules(rows)
}

func scanRouteRules(rows *sql.Rows) ([]RouteRule, error) {
	var out []RouteRule
	for rows.Next() {
		var p, m sql.NullString
		var ttl sql.NullInt64
		if err := rows.Scan(&p, &m, &ttl); err != nil {
			return nil, errRouteSource
		}
		out = append(out, RouteRule{Pattern: p.String, CacheMode: m.String, TTLSeconds: int(ttl.Int64)})
	}
	if err := rows.Err(); err != nil {
		return nil, errRouteSource
	}
	return out, nil
}

type postgresRouteSource struct{ dsn string }

// NewPostgresRouteSource reads template_routes in a read-only transaction.
func NewPostgresRouteSource(dsn string) RouteSource { return &postgresRouteSource{dsn: dsn} }

func (s *postgresRouteSource) LoadRules(ctx context.Context) ([]RouteRule, error) {
	cfg, err := pgx.ParseConfig(s.dsn)
	if err != nil {
		return nil, errRouteSource
	}
	cfg.ConnectTimeout = routeLoadTimeout
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return nil, errRouteSource
	}
	defer conn.Close(context.Background())
	tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, errRouteSource
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	rows, err := tx.Query(ctx, routeQuery)
	if err != nil {
		return nil, errRouteSource
	}
	defer rows.Close()
	var out []RouteRule
	for rows.Next() {
		var p, m *string
		var ttl *int64
		if err := rows.Scan(&p, &m, &ttl); err != nil {
			return nil, errRouteSource
		}
		r := RouteRule{}
		if p != nil {
			r.Pattern = *p
		}
		if m != nil {
			r.CacheMode = *m
		}
		if ttl != nil {
			r.TTLSeconds = int(*ttl)
		}
		out = append(out, r)
	}
	if rows.Err() != nil {
		return nil, errRouteSource
	}
	return out, nil
}
