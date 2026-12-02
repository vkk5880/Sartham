package cache

import (
	"path/filepath"
	"strings"
)

// L2Config selects and sizes the L2 store.
type L2Config struct {
	// ValkeyURL selects Mode A. Empty selects the Mode B disk store.
	ValkeyURL string
	// DataDir is $CMS_DATA_DIR. The disk store lives under <DataDir>/cache/l2.
	DataDir    string
	DiskMaxMB  int
	MaxEntryMB int
}

// NewL2Store returns the Valkey store when ValkeyURL is set and the disk store
// otherwise. A malformed or unreachable VALKEY_URL fails closed: it never falls
// back to disk and the error never contains the URL.
func NewL2Store(cfg L2Config) (L2CacheStore, error) {
	maxEntry := cfg.MaxEntryMB << 20
	if maxEntry <= 0 {
		maxEntry = DefaultMaxEntryBytes
	}
	if strings.TrimSpace(cfg.ValkeyURL) != "" {
		return NewValkeyL2Store(strings.TrimSpace(cfg.ValkeyURL), ValkeyL2Options{MaxEntryBytes: maxEntry})
	}
	disk := int64(cfg.DiskMaxMB) << 20
	if disk <= 0 {
		disk = 1 << 30
	}
	return NewDiskL2Store(filepath.Join(cfg.DataDir, "cache", "l2"), DiskL2Options{MaxDiskBytes: disk, MaxEntryBytes: maxEntry})
}
