package supervisor

import (
	"bufio"
	"bytes"
	"os"
	"strconv"
	"strings"
)

// Sizing constants.
const (
	// MinOSReserveMb is the floor for the OS and gateway reserve.
	MinOSReserveMb = 128
	// DefaultNativeOverheadMb is added to the V8 heap limit to estimate a worker's RSS.
	DefaultNativeOverheadMb = 256
	// DefaultSQLiteDBBudgetMb is the SQLite page cache and mmap budget.
	DefaultSQLiteDBBudgetMb = 64
	// MaxWorkers matches the SystemSettings override ceiling.
	MaxWorkers = 32

	fallbackHostMb = 2048
)

// FileReader reads a file. It is injectable so tests need no real cgroup tree.
type FileReader func(path string) ([]byte, error)

// ReadHostMemoryMb returns MemTotal in MiB from /proc/meminfo, or the
// conservative fallback when it is unreadable (for example on Windows).
func ReadHostMemoryMb(read FileReader) int {
	if read == nil {
		read = os.ReadFile
	}
	data, err := read("/proc/meminfo")
	if err != nil {
		return fallbackHostMb
	}
	sc := bufio.NewScanner(bytes.NewReader(data))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) >= 2 && f[0] == "MemTotal:" {
			if kb, err := strconv.ParseInt(f[1], 10, 64); err == nil && kb > 0 {
				return int(kb / 1024)
			}
		}
	}
	return fallbackHostMb
}

// ReadEffectiveMemoryLimitMb returns min(cgroup limit, host RAM). cgroup v2
// `max`, a v1 sentinel above host RAM and unreadable files all fall back to host RAM.
func ReadEffectiveMemoryLimitMb(hostMb int, read FileReader) int {
	if read == nil {
		read = os.ReadFile
	}
	for _, p := range []string{"/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"} {
		data, err := read(p)
		if err != nil {
			continue
		}
		s := strings.TrimSpace(string(data))
		if s == "" || s == "max" {
			continue
		}
		b, err := strconv.ParseUint(s, 10, 64)
		if err != nil || b == 0 {
			continue
		}
		mb := b >> 20
		if mb > 0 && mb < uint64(hostMb) {
			return int(mb)
		}
	}
	return hostMb
}

// SizingInput is the input of CalculateWorkerCount.
type SizingInput struct {
	EffectiveRamMb int
	CPUCount       int
	CacheMaxMB     int
	// DBBudgetMb is 64 for SQLite and 0 for PostgreSQL.
	DBBudgetMb int
	// OSReserveMb is raised to MinOSReserveMb when lower.
	OSReserveMb int
	// WorkerHeapLimitMb is the V8 heap limit (SystemSettings workerMemoryLimitMb).
	WorkerHeapLimitMb int
	// NativeOverheadMb defaults to DefaultNativeOverheadMb when zero.
	NativeOverheadMb int
	// MeasuredRSSMb, when higher than the estimate, replaces it.
	MeasuredRSSMb int
	// Override is the explicit worker count (CMS_WORKERS or SystemSettings). 0 means auto.
	Override int
}

// MemoryBudget is the sizing result.
type MemoryBudget struct {
	EffectiveRamMb        int
	OSReserveMb           int
	CacheMb               int
	DBMb                  int
	AvailableForWorkersMb int
	WorkerRSSMb           int
	RAMCap                int
	CPUCount              int
	WorkerCount           int
}

// CalculateWorkerCount budgets full worker RSS (heap limit plus native overhead,
// or the measured RSS when higher) against the RAM left after the OS reserve,
// the L1 cache and the DB budget. The count is min(CPUs or override, RAMCap)
// with a floor of 1.
func CalculateWorkerCount(in SizingInput) MemoryBudget {
	reserve := in.OSReserveMb
	if reserve < MinOSReserveMb {
		reserve = MinOSReserveMb
	}
	overhead := in.NativeOverheadMb
	if overhead <= 0 {
		overhead = DefaultNativeOverheadMb
	}
	rss := in.WorkerHeapLimitMb + overhead
	if in.MeasuredRSSMb > rss {
		rss = in.MeasuredRSSMb
	}
	if rss < 1 {
		rss = 1
	}
	cpus := in.CPUCount
	if cpus < 1 {
		cpus = 1
	}
	avail := in.EffectiveRamMb - reserve - in.CacheMaxMB - in.DBBudgetMb
	ramCap := 1
	if avail > 0 {
		if c := avail / rss; c > 1 {
			ramCap = c
		}
	}
	if ramCap > MaxWorkers {
		ramCap = MaxWorkers
	}
	count := cpus
	if in.Override > 0 {
		count = in.Override
	}
	if count > ramCap {
		count = ramCap
	}
	if count < 1 {
		count = 1
	}
	return MemoryBudget{
		EffectiveRamMb: in.EffectiveRamMb, OSReserveMb: reserve, CacheMb: in.CacheMaxMB, DBMb: in.DBBudgetMb,
		AvailableForWorkersMb: avail, WorkerRSSMb: rss, RAMCap: ramCap, CPUCount: cpus, WorkerCount: count,
	}
}
