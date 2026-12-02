package supervisor

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/quick"

	"github.com/jackc/pgx/v5/pgconn"
)

func fixed(n uint64) FreeSpaceProvider { return func(string) (uint64, error) { return n, nil } }

func TestDiskHeadroom(t *testing.T) {
	dir := t.TempDir()
	if err := EnsureDiskHeadroomWith([]string{dir}, MinFreeBytes, fixed(200<<20)); !errors.Is(err, ErrInsufficientDiskSpace) {
		t.Fatalf("200 MB must fail: %v", err)
	}
	if err := EnsureDiskHeadroomWith([]string{dir}, MinFreeBytes, fixed(2<<30)); err != nil {
		t.Fatalf("2 GB must pass: %v", err)
	}
	if err := EnsureDiskHeadroomWith([]string{filepath.Join(dir, "missing")}, 1, fixed(1<<40)); !errors.Is(err, ErrInvalidDirectory) {
		t.Fatalf("missing dir: %v", err)
	}
	f := filepath.Join(dir, "file")
	_ = os.WriteFile(f, nil, 0o600)
	if err := EnsureDiskHeadroomWith([]string{f}, 1, fixed(1<<40)); !errors.Is(err, ErrInvalidDirectory) {
		t.Fatalf("file as dir: %v", err)
	}
	if err := EnsureDiskHeadroomWith([]string{""}, 1, fixed(1<<40)); !errors.Is(err, ErrInvalidDirectory) {
		t.Fatalf("empty dir: %v", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("probe file left behind: %v", entries)
	}
}

func TestDiskHeadroomUnwritable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory permissions")
	}
	dir := t.TempDir()
	_ = os.Chmod(dir, 0o500)
	defer os.Chmod(dir, 0o700)
	if err := EnsureDiskHeadroomWith([]string{dir}, 1, fixed(1<<40)); !errors.Is(err, ErrDirectoryNotWritable) {
		t.Fatalf("read-only dir: %v", err)
	}
}

func TestDiskHeadroomOSProvider(t *testing.T) {
	if err := EnsureDiskHeadroomWith([]string{t.TempDir()}, 1, osFreeBytes); err != nil {
		t.Fatalf("real provider: %v", err)
	}
	if err := EnsureDiskHeadroomWith([]string{t.TempDir()}, math.MaxUint64, osFreeBytes); !errors.Is(err, ErrInsufficientDiskSpace) {
		t.Fatalf("max threshold must fail without overflow: %v", err)
	}
}

// Feature: v1-m5, Property 6: the decision is a pure threshold.
func TestDiskHeadroomThresholdProperty(t *testing.T) {
	dir := t.TempDir()
	f := func(free, min uint64) bool {
		err := EnsureDiskHeadroomWith([]string{dir}, min, fixed(free))
		return errors.Is(err, ErrInsufficientDiskSpace) == (free < min)
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
}

// Feature: v1-m5, Property 7: clamping.
func TestSettingsClampProperty(t *testing.T) {
	f := func(a, b, c int) bool {
		s := ClampSystemSettings(a, b, c)
		return s.WorkerMemoryLimitMb >= 128 && s.WorkerMemoryLimitMb <= 8192 &&
			s.MaxWorkerCountOverride >= 0 && s.MaxWorkerCountOverride <= 32 &&
			s.HealthProbeIntervalMs >= 1000 && s.HealthProbeIntervalMs <= 60000
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
	if s := ClampSystemSettings(384, 2, 3000); s != (SystemSettings{384, 2, 3000}) {
		t.Fatalf("in-range values must be unchanged: %+v", s)
	}
	if s := ClampSystemSettings(1, 99, 999999); s != (SystemSettings{128, 32, 60000}) {
		t.Fatalf("clamp: %+v", s)
	}
}

func writeSettingsDB(t *testing.T, path, schema string, stmts ...string) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, s := range append([]string{schema}, stmts...) {
		if s == "" {
			continue
		}
		if _, err := db.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
}

const settingsDDL = `CREATE TABLE system_settings (id integer PRIMARY KEY, worker_memory_limit_mb numeric, max_worker_count_override numeric, health_probe_interval_ms numeric)`

func TestSettingsSQLite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "cms.db")
	writeSettingsDB(t, path, settingsDDL, `INSERT INTO system_settings VALUES (1, 384, 2, 3000)`)
	before, _ := os.ReadDir(dir)
	s, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: path})
	if err != nil || s != (SystemSettings{384, 2, 3000}) {
		t.Fatalf("settings: %+v %v", s, err)
	}
	after, _ := os.ReadDir(dir)
	if len(before) != len(after) {
		t.Fatalf("side effects: %v -> %v", before, after)
	}
}

func TestSettingsSQLiteFirstBootFallbacks(t *testing.T) {
	dir := t.TempDir()
	want := SystemSettings{512, 0, 5000}
	missing := filepath.Join(dir, "none.db")
	s, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: missing})
	if err != nil || s != want {
		t.Fatalf("missing db: %+v %v", s, err)
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatal("gateway must never create cms.db")
	}
	noTable := filepath.Join(dir, "notable.db")
	writeSettingsDB(t, noTable, `CREATE TABLE other (id integer)`)
	if s, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: noTable}); err != nil || s != want {
		t.Fatalf("missing table: %+v %v", s, err)
	}
	noRow := filepath.Join(dir, "norow.db")
	writeSettingsDB(t, noRow, settingsDDL)
	if s, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: noRow}); err != nil || s != want {
		t.Fatalf("missing row: %+v %v", s, err)
	}
	nulls := filepath.Join(dir, "nulls.db")
	writeSettingsDB(t, nulls, settingsDDL, `INSERT INTO system_settings (id) VALUES (1)`)
	if s, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: nulls}); err != nil || s != want {
		t.Fatalf("null columns: %+v %v", s, err)
	}
}

func TestSettingsSQLiteClampsAndFailsClosed(t *testing.T) {
	dir := t.TempDir()
	hi := filepath.Join(dir, "hi.db")
	writeSettingsDB(t, hi, settingsDDL, `INSERT INTO system_settings VALUES (1, 99999, 500, 10)`)
	if s, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: hi}); err != nil || s != (SystemSettings{8192, 32, 1000}) {
		t.Fatalf("clamp: %+v %v", s, err)
	}
	corrupt := filepath.Join(dir, "corrupt.db")
	_ = os.WriteFile(corrupt, []byte(strings.Repeat("this is not a sqlite database ", 50)), 0o600)
	if _, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: corrupt}); !errors.Is(err, ErrSettingsUnavailable) {
		t.Fatalf("corrupt must fail closed: %v", err)
	}
	if os.Geteuid() != 0 {
		locked := filepath.Join(dir, "locked.db")
		writeSettingsDB(t, locked, settingsDDL, `INSERT INTO system_settings VALUES (1, 256, 1, 2000)`)
		_ = os.Chmod(locked, 0)
		defer os.Chmod(locked, 0o600)
		if _, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "sqlite", SQLitePath: locked}); !errors.Is(err, ErrSettingsUnavailable) {
			t.Fatalf("unreadable must fail closed: %v", err)
		}
	}
	if _, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "mysql"}); err == nil {
		t.Fatal("unknown driver must fail")
	}
}

func TestSettingsPostgresRedactsCredentials(t *testing.T) {
	dsn := "postgres://admin:s3cr3tpw@127.0.0.1:1/cms?sslmode=disable&connect_timeout=1"
	_, err := LoadSystemSettings(context.Background(), SettingsSource{Driver: "postgres", PostgresDSN: dsn})
	if !errors.Is(err, ErrSettingsUnavailable) || strings.Contains(err.Error(), "s3cr3tpw") || strings.Contains(err.Error(), "admin") {
		t.Fatalf("unexpected error: %v", err)
	}
	_, err = LoadSystemSettings(context.Background(), SettingsSource{Driver: "postgres", PostgresDSN: "://bad:pw@@"})
	if err == nil || strings.Contains(err.Error(), "pw") {
		t.Fatalf("parse error must be redacted: %v", err)
	}
}

func TestSettingsFirstBootClassification(t *testing.T) {
	yes := []error{sql.ErrNoRows, &pgconn.PgError{Code: "42P01"}, errors.New("SQL logic error: no such table: system_settings"), os.ErrNotExist}
	no := []error{&pgconn.PgError{Code: "28P01"}, &pgconn.PgError{Code: "57014"}, errors.New("file is not a database"), errors.New("permission denied"), context.DeadlineExceeded}
	for _, e := range yes {
		if !isFirstBootError(e) {
			t.Errorf("%v must map to the fallback", e)
		}
	}
	for _, e := range no {
		if isFirstBootError(e) {
			t.Errorf("%v must fail closed", e)
		}
	}
}
