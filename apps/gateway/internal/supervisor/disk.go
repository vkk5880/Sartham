// Package supervisor owns the gateway's worker lifecycle foundations: the disk
// guard, the SystemSettings reader, RAM-aware sizing and the worker pool.
package supervisor

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// MinFreeBytes is the default headroom required on each target directory (500 MB).
const MinFreeBytes uint64 = 524288000

// Disk guard errors.
var (
	ErrInsufficientDiskSpace = errors.New("supervisor: insufficient free disk space")
	ErrInvalidDirectory      = errors.New("supervisor: invalid directory")
	ErrDirectoryNotWritable  = errors.New("supervisor: directory is not writable")
)

// FreeSpaceProvider returns the bytes available to an unprivileged writer on dir.
type FreeSpaceProvider func(dir string) (uint64, error)

// EnsureDiskHeadroom checks every directory with the OS provider and MinFreeBytes.
func EnsureDiskHeadroom(dirs ...string) error {
	return EnsureDiskHeadroomWith(dirs, MinFreeBytes, osFreeBytes)
}

// EnsureDiskHeadroomWith validates each directory exists, is writable (it creates
// and removes a probe file) and has at least minBytes free. It returns
// ErrInsufficientDiskSpace if and only if free < minBytes.
func EnsureDiskHeadroomWith(dirs []string, minBytes uint64, provider FreeSpaceProvider) error {
	for _, dir := range dirs {
		if dir == "" {
			return fmt.Errorf("%w: empty path", ErrInvalidDirectory)
		}
		info, err := os.Stat(dir)
		if err != nil || !info.IsDir() {
			return fmt.Errorf("%w: %s", ErrInvalidDirectory, filepath.Base(dir))
		}
		f, err := os.CreateTemp(dir, ".gateway-probe-*")
		if err != nil {
			return fmt.Errorf("%w: %s", ErrDirectoryNotWritable, filepath.Base(dir))
		}
		name := f.Name()
		_ = f.Close()
		if err := os.Remove(name); err != nil {
			return fmt.Errorf("%w: %s", ErrDirectoryNotWritable, filepath.Base(dir))
		}
		free, err := provider(dir)
		if err != nil {
			return fmt.Errorf("supervisor: cannot read free space for %s", filepath.Base(dir))
		}
		if free < minBytes {
			return fmt.Errorf("%w: %s has %d MB free, %d MB required", ErrInsufficientDiskSpace,
				filepath.Base(dir), free/(1<<20), minBytes/(1<<20))
		}
	}
	return nil
}
