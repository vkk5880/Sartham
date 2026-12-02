package hydrator

import (
	"context"
	"database/sql"
	"errors"
	"math/rand/v2"
	"net/url"
	"os"
	"strings"
	"time"

	_ "modernc.org/sqlite" // registers the "sqlite" driver
)

const (
	sqliteMaxOpenConns = 16
	sqliteBusyRetries  = 5
)

// NewSQLiteStore opens cms.db strictly read-only. It never creates the file.
// MODERNC_SQLITE_OFD_LOCK=1 is set when unset so WAL readers use OFD locks and
// do not collide with the CMS writer's POSIX locks.
func NewSQLiteStore(dbPath string) (LiveSlotReader, error) {
	if _, err := os.Stat(dbPath); err != nil {
		return nil, errors.New("hydrator: cms.db is not available")
	}
	if os.Getenv("MODERNC_SQLITE_OFD_LOCK") == "" {
		_ = os.Setenv("MODERNC_SQLITE_OFD_LOCK", "1")
	}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "query_only(1)")
	q.Add("_pragma", "busy_timeout(5000)")
	dsn := (&url.URL{Scheme: "file", Opaque: escapePath(dbPath), RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, errors.New("hydrator: cannot open cms.db")
	}
	db.SetMaxOpenConns(sqliteMaxOpenConns)
	db.SetMaxIdleConns(sqliteMaxOpenConns)
	db.SetConnMaxLifetime(30 * time.Minute)
	s := &sqlStore{dialect: dialect{
		name:         "sqlite",
		placeholder:  func(int) string { return "?" },
		schemaTables: []string{"custom_schemas", "_custom_schemas"},
	}, closeFn: db.Close}
	s.run = func(ctx context.Context, q string, maxRows int, args []any) ([]rowMap, error) {
		rows, err := queryWithBusyRetry(ctx, db, q, args...)
		if err != nil {
			return nil, err
		}
		return scanRows(rows, maxRows)
	}
	return s, nil
}

func escapePath(p string) string {
	return strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23").Replace(p)
}

// queryWithBusyRetry retries SQLITE_BUSY with bounded, jittered backoff.
func queryWithBusyRetry(ctx context.Context, db *sql.DB, q string, args ...any) (*sql.Rows, error) {
	var lastErr error
	for attempt := 0; attempt <= sqliteBusyRetries; attempt++ {
		rows, err := db.QueryContext(ctx, q, args...)
		if err == nil {
			return rows, nil
		}
		lastErr = err
		if !isBusy(err) || ctx.Err() != nil {
			return nil, err
		}
		base := time.Duration(2<<attempt) * time.Millisecond
		d := base/2 + time.Duration(rand.Int64N(int64(base)))
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(d):
		}
	}
	return nil, lastErr
}

func isBusy(err error) bool {
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "sqlite_busy") || strings.Contains(m, "database is locked") || strings.Contains(m, "(5)")
}
