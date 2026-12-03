package hydrator

import (
	"context"
	"errors"
)

// NewLiveSlotReader selects the store for DB_DRIVER. An empty or unknown driver
// or a missing path or DSN fails closed.
func NewLiveSlotReader(ctx context.Context, driver, sqlitePath, databaseURL string) (LiveSlotReader, error) {
	switch driver {
	case "sqlite":
		if sqlitePath == "" {
			return nil, errors.New("hydrator: cms.db path is required for sqlite")
		}
		return NewSQLiteStore(sqlitePath)
	case "postgres":
		if databaseURL == "" {
			return nil, errors.New("hydrator: DATABASE_URL is required for postgres")
		}
		return NewPostgresStore(ctx, databaseURL)
	default:
		return nil, errors.New("hydrator: unknown DB_DRIVER")
	}
}
