package supervisor

import (
	"errors"
	"testing"
	"testing/quick"
)

func fakeFiles(m map[string]string) FileReader {
	return func(p string) ([]byte, error) {
		if v, ok := m[p]; ok {
			return []byte(v), nil
		}
		return nil, errors.New("not found")
	}
}

func TestMemoryCgroupV2BeatsHost(t *testing.T) {
	if got := ReadEffectiveMemoryLimitMb(8192, fakeFiles(map[string]string{"/sys/fs/cgroup/memory.max": "536870912\n"})); got != 512 {
		t.Fatalf("cgroup v2 limit: %d", got)
	}
	if got := ReadEffectiveMemoryLimitMb(8192, fakeFiles(map[string]string{"/sys/fs/cgroup/memory/memory.limit_in_bytes": "1073741824"})); got != 1024 {
		t.Fatalf("cgroup v1 limit: %d", got)
	}
}

func TestMemoryCgroupFallbacks(t *testing.T) {
	cases := map[string]FileReader{
		"max":        fakeFiles(map[string]string{"/sys/fs/cgroup/memory.max": "max"}),
		"sentinel":   fakeFiles(map[string]string{"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712"}),
		"above host": fakeFiles(map[string]string{"/sys/fs/cgroup/memory.max": "68719476736"}),
		"unreadable": fakeFiles(nil),
		"garbage":    fakeFiles(map[string]string{"/sys/fs/cgroup/memory.max": "lots"}),
		"zero":       fakeFiles(map[string]string{"/sys/fs/cgroup/memory.max": "0"}),
	}
	for name, r := range cases {
		if got := ReadEffectiveMemoryLimitMb(8192, r); got != 8192 {
			t.Errorf("%s: got %d want host RAM", name, got)
		}
	}
}

func TestMemoryHostReader(t *testing.T) {
	if got := ReadHostMemoryMb(fakeFiles(map[string]string{"/proc/meminfo": "MemTotal:       4194304 kB\nMemFree: 1 kB\n"})); got != 4096 {
		t.Fatalf("meminfo: %d", got)
	}
	if got := ReadHostMemoryMb(fakeFiles(nil)); got != fallbackHostMb {
		t.Fatalf("fallback: %d", got)
	}
}

func TestSizingTinyHostIsOneWorker(t *testing.T) {
	b := CalculateWorkerCount(SizingInput{EffectiveRamMb: 512, CPUCount: 8, CacheMaxMB: 128, DBBudgetMb: 64, OSReserveMb: 128, WorkerHeapLimitMb: 512, Override: 8})
	if b.WorkerCount != 1 || b.RAMCap != 1 {
		t.Fatalf("512 MB host must run exactly 1 worker: %+v", b)
	}
}

func TestCalculateWorkerCount(t *testing.T) {
	base := SizingInput{EffectiveRamMb: 4096, CPUCount: 4, CacheMaxMB: 128, DBBudgetMb: 64, OSReserveMb: 128, WorkerHeapLimitMb: 512, MeasuredRSSMb: 512}
	b := CalculateWorkerCount(base)
	if b.WorkerCount != 4 || b.AvailableForWorkersMb != 4096-128-128-64 {
		t.Fatalf("auto: %+v", b)
	}
	two := base
	two.Override = 2
	if got := CalculateWorkerCount(two).WorkerCount; got != 2 {
		t.Fatalf("override 2 gave %d", got)
	}
	sixteen := base
	sixteen.Override = 16
	if got := CalculateWorkerCount(sixteen); got.WorkerCount != 4 || got.RAMCap != 4 {
		t.Fatalf("override 16 must clamp to the RAM cap: %+v", got)
	}
	// A higher measured RSS lowers the cap in proportion.
	heavy := base
	heavy.MeasuredRSSMb = 1500
	if got := CalculateWorkerCount(heavy); got.RAMCap != 2 || got.WorkerCount != 2 {
		t.Fatalf("heavy RSS: %+v", got)
	}
	// The OS reserve floor applies.
	low := base
	low.OSReserveMb = 0
	if got := CalculateWorkerCount(low); got.OSReserveMb != 128 {
		t.Fatalf("reserve floor: %+v", got)
	}
	// PostgreSQL has no DB budget.
	pg := base
	pg.DBBudgetMb = 0
	if got := CalculateWorkerCount(pg); got.AvailableForWorkersMb != 4096-128-128 {
		t.Fatalf("pg budget: %+v", got)
	}
}

// Feature: v1-m5, Property 8: worker count invariants.
func TestWorkerCountInvariantsProperty(t *testing.T) {
	f := func(ram, cpus, cache, heap, override uint16) bool {
		in := SizingInput{EffectiveRamMb: int(ram), CPUCount: int(cpus % 64), CacheMaxMB: int(cache % 2048), DBBudgetMb: 64,
			OSReserveMb: 128, WorkerHeapLimitMb: int(heap%8192) + 128, Override: int(override % 40)}
		b := CalculateWorkerCount(in)
		wantAvail := in.EffectiveRamMb - 128 - in.CacheMaxMB - 64
		ok := b.WorkerCount >= 1 && b.WorkerCount <= b.RAMCap && b.AvailableForWorkersMb == wantAvail && b.RAMCap >= 1
		if in.Override > 0 {
			want := in.Override
			if b.RAMCap < want {
				want = b.RAMCap
			}
			ok = ok && b.WorkerCount == want
		}
		return ok
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
}
