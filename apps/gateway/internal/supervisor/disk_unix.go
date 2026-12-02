//go:build !windows

package supervisor

import (
	"math"
	"math/bits"

	"golang.org/x/sys/unix"
)

// osFreeBytes returns Bavail*Bsize, saturating at MaxUint64 instead of overflowing.
func osFreeBytes(dir string) (uint64, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, err
	}
	hi, lo := bits.Mul64(uint64(st.Bavail), uint64(st.Bsize))
	if hi != 0 {
		return math.MaxUint64, nil
	}
	return lo, nil
}
