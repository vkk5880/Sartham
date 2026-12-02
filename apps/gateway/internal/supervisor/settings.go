package supervisor

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	_ "modernc.org/sqlite" // registers the "sqlite" driver
)

// SystemSettings mirrors the CMS `system_settings` global.
type SystemSettings struct {
	WorkerMemoryLimitMb    int
	MaxWorkerCountOverride int
	HealthProbeIntervalMs  int
}

// Bounds from SystemSettings.ts.
const (
	minWorkerMemoryMb, maxWorkerMemoryMb = 128, 8192
	minWorkerOverride, maxWorkerOverride = 0, 32
	minProbeIntervalMs, maxProbeInterval = 1000, 60000
	settingsTimeout                      = 5 * time.Second
)

// DefaultSystemSettings applies on a confirmed first boot.
func DefaultSystemSettings() SystemSettings {
	return SystemSettings{WorkerMemoryLimitMb: 512, MaxWorkerCountOverride: 0, HealthProbeIntervalMs: 5000}
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// ClampSystemSettings forces every value into its documented range.
func ClampSystemSettings(memoryMb, override, probeMs int) SystemSettings {
	return SystemSettings{
		WorkerMemoryLimitMb:    clamp(memoryMb, minWorkerMemoryMb, maxWorkerMemoryMb),
		MaxWorkerCountOverride: clamp(override, minWorkerOverride, maxWorkerOverride),
		HealthProbeIntervalMs:  clamp(probeMs, minProbeIntervalMs, maxProbeInterval),
	}
}

// SettingsSource selects the database to read.
type SettingsSource struct {
	Driver      string // "sqlite" or "postgres"
	SQLitePath  string
	PostgresDSN string
}

// ErrSettingsUnavailable wraps every fail-closed error. It never carries credentials.
var ErrSettingsUnavailable = errors.New("supervisor: system settings are unavailable")

const settingsQuery = `SELECT worker_memory_limit_mb, max_worker_count_override, health_probe_interval_ms FROM system_settings LIMIT 1`

// LoadSystemSettings reads the settings read-only. It falls back to defaults
// only for a confirmed first boot (missing cms.db, table or row). Corruption,
// permission, authentication, connection and timeout errors fail closed.
func LoadSystemSettings(ctx context.Context, src SettingsSource) (SystemSettings, error) {
	ctx, cancel := context.WithTimeout(ctx, settingsTimeout)
	defer cancel()
	switch src.Driver {
	case "sqlite":
		return loadSQLiteSettings(ctx, src.SQLitePath)
	case "postgres":
		return loadPostgresSettings(ctx, src.PostgresDSN)
	default:
		return SystemSettings{}, errors.New("supervisor: unknown database driver")
	}
}

func scanSettings(row interface{ Scan(...any) error }) (SystemSettings, error) {
	var mem, over, probe sql.NullInt64
	if err := row.Scan(&mem, &over, &probe); err != nil {
		return SystemSettings{}, err
	}
	d := DefaultSystemSettings()
	if mem.Valid {
		d.WorkerMemoryLimitMb = int(mem.Int64)
	}
	if over.Valid {
		d.MaxWorkerCountOverride = int(over.Int64)
	}
	if probe.Valid {
		d.HealthProbeIntervalMs = int(probe.Int64)
	}
	return ClampSystemSettings(d.WorkerMemoryLimitMb, d.MaxWorkerCountOverride, d.HealthProbeIntervalMs), nil
}

func loadSQLiteSettings(ctx context.Context, path string) (SystemSettings, error) {
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return DefaultSystemSettings(), nil
		}
		return SystemSettings{}, ErrSettingsUnavailable
	}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "query_only(1)")
	q.Add("_pragma", "busy_timeout(5000)")
	dsn := (&url.URL{Scheme: "file", Opaque: strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23").Replace(path), RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return SystemSettings{}, ErrSettingsUnavailable
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	s, err := scanSettings(db.QueryRowContext(ctx, settingsQuery))
	switch {
	case err == nil:
		return s, nil
	case isFirstBootError(err):
		return DefaultSystemSettings(), nil
	default:
		return SystemSettings{}, ErrSettingsUnavailable
	}
}

func loadPostgresSettings(ctx context.Context, dsn string) (SystemSettings, error) {
	if dsn == "" {
		return SystemSettings{}, ErrSettingsUnavailable
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return SystemSettings{}, ErrSettingsUnavailable
	}
	cfg.ConnectTimeout = settingsTimeout
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return SystemSettings{}, ErrSettingsUnavailable
	}
	defer conn.Close(context.Background())
	tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return SystemSettings{}, ErrSettingsUnavailable
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, "SET LOCAL statement_timeout = 5000"); err != nil {
		return SystemSettings{}, ErrSettingsUnavailable
	}
	s, err := scanSettings(tx.QueryRow(ctx, settingsQuery))
	if err == nil {
		return s, nil
	}
	if isFirstBootError(err) {
		return DefaultSystemSettings(), nil
	}
	return SystemSettings{}, ErrSettingsUnavailable
}

// isFirstBootError is true only for a confirmed missing table or row.
func isFirstBootError(err error) bool {
	var pgErr *pgconn.PgError
	switch {
	case errors.Is(err, sql.ErrNoRows), errors.Is(err, pgx.ErrNoRows), errors.Is(err, os.ErrNotExist):
		return true
	case errors.As(err, &pgErr):
		return pgErr.Code == "42P01"
	}
	return strings.Contains(strings.ToLower(err.Error()), "no such table")
}
