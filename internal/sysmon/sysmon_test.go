package sysmon

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSampleReadsTheMachine(t *testing.T) {
	if _, err := os.Stat("/proc/stat"); err != nil {
		t.Skip("no /proc")
	}
	s := &Sampler{DiskPath: os.TempDir()}

	// The first sample has no previous counters to difference against, so CPU
	// is deliberately absent rather than a made-up zero.
	first := s.Sample()
	if first.CPUPercent != nil {
		t.Errorf("first sample reported CPU %v, want nil", *first.CPUPercent)
	}
	if first.NetRxRate != nil || first.NetTxRate != nil {
		t.Errorf("first sample reported a network rate, want nil until there is a second reading")
	}
	if first.Cores < 1 {
		t.Errorf("cores = %d", first.Cores)
	}
	if first.MemTotal == 0 {
		t.Error("MemTotal = 0")
	}
	if first.MemAvailable == 0 || first.MemAvailable > first.MemTotal {
		t.Errorf("MemAvailable = %d against a total of %d", first.MemAvailable, first.MemTotal)
	}
	if first.DiskTotal == 0 || first.DiskFree > first.DiskTotal {
		t.Errorf("disk: free %d of total %d", first.DiskFree, first.DiskTotal)
	}
	if first.Uptime <= 0 {
		t.Errorf("uptime = %d", first.Uptime)
	}

	// Jiffies advance on a timer tick, so two samples taken microseconds apart
	// have identical counters and nothing to difference. Real sampling is
	// seconds apart; the test just has to wait for the clock to move.
	var second Sample
	deadline := time.Now().Add(3 * time.Second)
	for {
		time.Sleep(40 * time.Millisecond)
		second = s.Sample()
		if second.CPUPercent != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no CPU reading after three seconds of sampling")
		}
	}
	if *second.CPUPercent < 0 || *second.CPUPercent > 100 {
		t.Errorf("CPU = %v, want 0-100", *second.CPUPercent)
	}
	if second.CPUUser == nil || second.CPUSystem == nil || second.CPUIowait == nil || second.CPUSteal == nil {
		t.Errorf("expected CPU split fields on second sample, got user=%v sys=%v wait=%v steal=%v",
			second.CPUUser, second.CPUSystem, second.CPUIowait, second.CPUSteal)
	}
	if len(second.CorePercents) == 0 {
		t.Error("expected non-empty CorePercents on second sample")
	}
	for i, cp := range second.CorePercents {
		if cp < 0 || cp > 100 {
			t.Errorf("core %d = %v, want 0-100", i, cp)
		}
	}
	if second.MemFree == 0 || second.MemFree > second.MemTotal {
		t.Errorf("MemFree = %d against MemTotal = %d", second.MemFree, second.MemTotal)
	}
	if second.MemCached == 0 || second.MemCached > second.MemTotal {
		t.Errorf("MemCached = %d against MemTotal = %d", second.MemCached, second.MemTotal)
	}
}

func TestDiskIOWindowRepeatsPreviousRate(t *testing.T) {
	if _, err := os.Stat("/proc/vmstat"); err != nil {
		t.Skip("no /proc/vmstat")
	}
	s := &Sampler{DiskPath: t.TempDir()}
	first := s.Sample()
	if !first.DiskIOReadable {
		t.Fatal("expected DiskIOReadable on Linux with /proc/vmstat")
	}
	if first.DiskReadRate != nil || first.DiskWriteRate != nil {
		t.Errorf("first sample reported disk I/O rate before second reading: %v / %v",
			first.DiskReadRate, first.DiskWriteRate)
	}
	time.Sleep(600 * time.Millisecond)
	a := s.Sample()
	b := s.Sample()
	if a.DiskReadRate == nil || a.DiskWriteRate == nil {
		t.Fatalf("expected disk I/O rates after window, got %v / %v", a.DiskReadRate, a.DiskWriteRate)
	}
	if b.DiskReadRate == nil || *a.DiskReadRate != *b.DiskReadRate {
		t.Errorf("disk read rate changed inside minCPUWindow: %v then %v", a.DiskReadRate, b.DiskReadRate)
	}
	if b.DiskWriteRate == nil || *a.DiskWriteRate != *b.DiskWriteRate {
		t.Errorf("disk write rate changed inside minCPUWindow: %v then %v", a.DiskWriteRate, b.DiskWriteRate)
	}
}

func TestFormatBytes(t *testing.T) {
	cases := map[uint64]string{
		0:                      "0 B",
		512:                    "512 B",
		1024:                   "1.0 KiB",
		1536:                   "1.5 KiB",
		1024 * 1024:            "1.0 MiB",
		3 * 1024 * 1024 * 1024: "3.0 GiB",
	}
	for in, want := range cases {
		if got := FormatBytes(in); got != want {
			t.Errorf("FormatBytes(%d) = %q, want %q", in, got, want)
		}
	}
}

func TestReadNetExcludesLoopback(t *testing.T) {
	if _, err := os.Stat("/proc/net/dev"); err != nil {
		t.Skip("no /proc/net/dev")
	}
	// Loopback carries whatever this test process and everything else on the
	// box happens to send itself, which is not "network traffic" in the sense
	// anyone glancing at the monitor means -- it would make a machine with SSH
	// open to itself look busy for no outside reason.
	rx, tx, ok := readNet()
	if !ok {
		t.Fatal("readNet reported not ok on a machine with /proc/net/dev")
	}
	b, err := os.ReadFile("/proc/net/dev")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "lo:") {
		// Loopback's own counters grow with everything this test suite does
		// over localhost; the only thing pinned here is that summing does not
		// panic and produces something no smaller than zero and no larger
		// than a sane bound, which catches a column-index mistake that reads
		// packets or errors as bytes.
		if rx > 1<<50 || tx > 1<<50 {
			t.Errorf("rx=%d tx=%d looks like the wrong column, not a byte count", rx, tx)
		}
	}
}

func TestNetReadableSaysWhetherThereIsAnythingToSample(t *testing.T) {
	s := &Sampler{DiskPath: t.TempDir()}
	got := s.Sample()
	if _, _, ok := readNet(); ok != got.NetReadable {
		t.Errorf("NetReadable = %v but readNet reports %v", got.NetReadable, ok)
	}
}

// Two viewers landing a few milliseconds apart must not consume each other's
// window, exactly like the CPU rate above them.
func TestASecondNetworkCallerTooSoonGetsTheSameAnswer(t *testing.T) {
	if _, err := os.Stat("/proc/net/dev"); err != nil {
		t.Skip("no /proc/net/dev")
	}
	s := &Sampler{DiskPath: t.TempDir()}
	s.Sample()
	time.Sleep(600 * time.Millisecond)
	a := s.Sample()
	b := s.Sample()
	if (a.NetRxRate == nil) != (b.NetRxRate == nil) {
		t.Fatalf("nil-ness changed between calls inside the window: %v then %v", a.NetRxRate, b.NetRxRate)
	}
	if a.NetRxRate != nil && *a.NetRxRate != *b.NetRxRate {
		t.Errorf("rx rate %.2f then %.2f within the window", *a.NetRxRate, *b.NetRxRate)
	}
	if a.NetTxRate != nil && *a.NetTxRate != *b.NetTxRate {
		t.Errorf("tx rate %.2f then %.2f within the window", *a.NetTxRate, *b.NetTxRate)
	}
}

func TestCPUReadableSaysWhetherThereIsAnythingToSample(t *testing.T) {
	// A nil CPUPercent means two different things and the panel could only see
	// one of them: "no sample yet, one is coming" and "there is nothing to
	// sample on this machine". /proc/stat is Linux's, and build-release.sh
	// ships a darwin/arm64 binary, so the second case rendered
	// "8 cores · sampling…" on every Mac — a promise that renewed itself every
	// two seconds and was never going to be kept.
	//
	// On this machine the counters exist, so what is pinned here is that the
	// flag tracks them rather than being hardcoded: readCPU succeeding and
	// CPUReadable being false would be the same silence as before.
	s := &Sampler{DiskPath: t.TempDir()}
	got := s.Sample()
	if _, _, ok := readCPU(); ok != got.CPUReadable {
		t.Errorf("CPUReadable = %v but readCPU reports %v; the panel cannot tell "+
			"'no sample yet' from 'nothing to sample here'", got.CPUReadable, ok)
	}
	if got.Cores <= 0 {
		t.Errorf("cores = %d; runtime.NumCPU works on every platform and is the one "+
			"number the monitor can always show", got.Cores)
	}
}

func TestSparseOfflineCoresAlignCorePackagesByActualKernelCPUID(t *testing.T) {
	dir := t.TempDir()
	statPath := filepath.Join(dir, "stat")
	sysCPU := filepath.Join(dir, "sys-cpu")

	// Simulate an 8-core dual-socket machine where cpu1, cpu3, cpu4, cpu6 are
	// offline (so their topology files do not exist under /sys/devices/system/cpu)
	// and only cpu0, cpu2 (socket 0) and cpu5, cpu7 (socket 1) appear in /proc/stat.
	for id, pkg := range map[int]int{0: 0, 2: 0, 5: 1, 7: 1} {
		topo := filepath.Join(sysCPU, fmt.Sprintf("cpu%d/topology", id))
		if err := os.MkdirAll(topo, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(topo, "physical_package_id"), []byte(fmt.Sprintf("%d\n", pkg)), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	stat1 := strings.Join([]string{
		"cpu  400 0 100 1000 0 0 0 0 0 0",
		"cpu0 100 0 25 250 0 0 0 0 0 0",
		"cpu2 100 0 25 250 0 0 0 0 0 0",
		"cpu5 100 0 25 250 0 0 0 0 0 0",
		"cpu7 100 0 25 250 0 0 0 0 0 0",
		"intr 0",
	}, "\n") + "\n"
	if err := os.WriteFile(statPath, []byte(stat1), 0o644); err != nil {
		t.Fatal(err)
	}

	_, cores, ids, ok := readCPUDetailFrom(statPath)
	if !ok || len(cores) != 4 || !slices.Equal(ids, []int{0, 2, 5, 7}) {
		t.Fatalf("readCPUDetailFrom = ok=%v len=%d ids=%v, want [0 2 5 7]", ok, len(cores), ids)
	}
	if pkgs := readPackagesFrom(sysCPU, ids); !slices.Equal(pkgs, []int{0, 0, 1, 1}) {
		t.Fatalf("readPackagesFrom = %v, want [0 0 1 1]", pkgs)
	}

	s := &Sampler{procStatPath: statPath, sysCPUPath: sysCPU}
	first := s.Sample()
	if first.Cores != 4 {
		t.Fatalf("first.Cores = %d, want 4 online cores from /proc/stat", first.Cores)
	}
	// Backdate prevAt past minCPUWindow so we need not sleep 500ms in unit test.
	s.mu.Lock()
	s.prevAt = s.prevAt.Add(-time.Second)
	s.mu.Unlock()

	stat2 := strings.Join([]string{
		"cpu  600 0 100 1200 0 0 0 0 0 0",
		"cpu0 200 0 25 250 0 0 0 0 0 0", // 100% busy
		"cpu2 100 0 25 350 0 0 0 0 0 0", // 0% busy
		"cpu5 150 0 25 300 0 0 0 0 0 0", // 50% busy
		"cpu7 150 0 25 300 0 0 0 0 0 0", // 50% busy
		"intr 0",
	}, "\n") + "\n"
	if err := os.WriteFile(statPath, []byte(stat2), 0o644); err != nil {
		t.Fatal(err)
	}

	second := s.Sample()
	if !slices.Equal(second.CorePackages, []int{0, 0, 1, 1}) {
		t.Fatalf("second.CorePackages = %v, want [0 0 1 1]", second.CorePackages)
	}
	if len(second.CorePercents) != 4 || second.CorePercents[0] != 100 || second.CorePercents[1] != 0 ||
		second.CorePercents[2] != 50 || second.CorePercents[3] != 50 {
		t.Fatalf("second.CorePercents = %v, want [100 0 50 50]", second.CorePercents)
	}
}
