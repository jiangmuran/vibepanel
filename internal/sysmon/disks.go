package sysmon

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Place is a path the panel cares about and why: "data", "temp", "pasted",
// "pages", or "project" for a project's directory.
type Place struct {
	Path string
	Role string
}

// Disk is one filesystem something the panel cares about is on.
//
// The monitor reported one disk, the data directory's, and its read and
// write rates were the whole machine's. A project on a second disk could
// fill it with nothing on screen, and an agent hammering that disk showed as
// activity on the first. Each disk now carries its own size and its own
// rates, and what of the panel's is on it.
type Disk struct {
	Filesystem
	// ReadRate and WriteRate are bytes per second for this device since the
	// previous refresh, from /proc/diskstats. Nil before there are two
	// readings, and always for a filesystem with no block device of its own
	// (btrfs subvolumes, zfs, network mounts), which diskstats does not list.
	ReadRate  *float64 `json:"readRate"`
	WriteRate *float64 `json:"writeRate"`
	// Roles are the panel's own places on this disk, in a fixed order.
	Roles []string `json:"roles"`
	// Projects is how many project directories are on it. A count, not
	// names: the sample goes wherever the monitor's numbers go.
	Projects int `json:"projects"`
}

// diskRefresh is how often the disks are re-read. Off the request path,
// because statfs on a network mount whose server has gone away blocks, and a
// monitor that blocks is the panel not answering. A blocked refresh leaves
// the last answer in place.
const diskRefresh = 5 * time.Second

// diskState is the Sampler's disk half, kept apart from the CPU counters.
type diskState struct {
	once   sync.Once
	mu     sync.Mutex
	disks  []Disk
	prevIO map[string][2]uint64
	prevAt time.Time
}

// Disks is the latest list, oldest at most diskRefresh plus however long one
// refresh takes. Empty until the first refresh has finished.
func (s *Sampler) Disks() []Disk {
	s.disk.once.Do(func() {
		go func() {
			for {
				s.RefreshDisks()
				time.Sleep(diskRefresh)
			}
		}()
	})
	s.disk.mu.Lock()
	defer s.disk.mu.Unlock()
	out := make([]Disk, len(s.disk.disks))
	copy(out, s.disk.disks)
	return out
}

// RefreshDisks re-reads every place's disk, now. Exported for tests and for
// the one caller that wants a fresh answer; the background loop is the usual
// one.
func (s *Sampler) RefreshDisks() {
	var places []Place
	if s.Places != nil {
		places = s.Places()
	}
	if len(places) == 0 && s.DiskPath != "" {
		places = []Place{{Path: s.DiskPath, Role: "data"}}
	}
	disks := collectDisks(readMounts(), places)

	io := readDiskstats()
	now := time.Now()
	s.disk.mu.Lock()
	defer s.disk.mu.Unlock()
	if io != nil {
		secs := now.Sub(s.disk.prevAt).Seconds()
		for i := range disks {
			cur, ok := io[disks[i].DevID]
			if !ok {
				continue
			}
			if prev, had := s.disk.prevIO[disks[i].DevID]; had && secs > 0 && cur[0] >= prev[0] && cur[1] >= prev[1] {
				r := float64(cur[0]-prev[0]) / secs
				w := float64(cur[1]-prev[1]) / secs
				disks[i].ReadRate, disks[i].WriteRate = &r, &w
			}
		}
		s.disk.prevIO, s.disk.prevAt = io, now
	}
	s.disk.disks = disks
}

// roleOrder is the order roles are listed in, and the data directory's disk
// is listed first: it is the one whose filling up stops the panel.
var roleOrder = []string{"data", "temp", "pasted", "pages"}

// collectDisks groups places by the filesystem they are on. One statfs per
// filesystem, not per place: a panel with forty projects on two disks asks
// twice.
func collectDisks(mounts []mountEntry, places []Place) []Disk {
	byKey := map[string]*Disk{}
	var keys []string
	for _, p := range places {
		if !filepath.IsAbs(p.Path) {
			continue
		}
		real, err := existing(p.Path)
		if err != nil {
			continue
		}
		m, ok := mountFor(mounts, real)
		key := m.mount
		if !ok {
			key = real
		}
		d, seen := byKey[key]
		if !seen {
			var st syscall.Statfs_t
			if err := syscall.Statfs(real, &st); err != nil {
				continue
			}
			d = &Disk{Filesystem: Filesystem{
				Total: st.Blocks * uint64(st.Bsize),
				Free:  st.Bavail * uint64(st.Bsize),
			}}
			if ok {
				d.Mount, d.Device, d.FSType, d.DevID = m.mount, m.source, m.fsType, m.devID
			} else {
				d.Mount = real
			}
			byKey[key] = d
			keys = append(keys, key)
		}
		if p.Role == "project" {
			d.Projects++
		} else if !contains(d.Roles, p.Role) {
			d.Roles = append(d.Roles, p.Role)
		}
	}
	out := make([]Disk, 0, len(keys))
	for _, k := range keys {
		d := byKey[k]
		sort.SliceStable(d.Roles, func(i, j int) bool { return rank(d.Roles[i]) < rank(d.Roles[j]) })
		if d.Roles == nil {
			d.Roles = []string{}
		}
		out = append(out, *d)
	}
	sort.SliceStable(out, func(i, j int) bool {
		di, dj := contains(out[i].Roles, "data"), contains(out[j].Roles, "data")
		if di != dj {
			return di
		}
		return out[i].Mount < out[j].Mount
	})
	return out
}

func rank(role string) int {
	for i, r := range roleOrder {
		if r == role {
			return i
		}
	}
	return len(roleOrder)
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// readDiskstats reads sectors read and written per device, keyed by
// "major:minor" -- the key the mount table gives each mount. Sectors here are
// always 512 bytes, whatever the device's own sector size. Nil off Linux.
func readDiskstats() map[string][2]uint64 {
	f, err := os.Open("/proc/diskstats")
	if err != nil {
		return nil
	}
	defer f.Close()
	return parseDiskstats(f)
}

func parseDiskstats(r io.Reader) map[string][2]uint64 {
	out := map[string][2]uint64{}
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 10 {
			continue
		}
		rd, err1 := strconv.ParseUint(f[5], 10, 64)
		wr, err2 := strconv.ParseUint(f[9], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		out[f[0]+":"+f[1]] = [2]uint64{rd * 512, wr * 512}
	}
	return out
}

// readPackages says which physical CPU package each core is on, for the exact
// kernel CPU IDs /proc/stat listed. Nil when there is one package or the
// topology cannot be read: a single-socket machine has nothing to group, and
// offline middle cores or CPUAffinity must neither fail the lookup nor shift
// later cores onto the wrong socket.
func readPackages(cpuIDs []int) []int {
	return readPackagesFrom("/sys/devices/system/cpu", cpuIDs)
}

func readPackagesFrom(sysCPU string, cpuIDs []int) []int {
	if len(cpuIDs) == 0 {
		return nil
	}
	out := make([]int, len(cpuIDs))
	seen := map[int]bool{}
	for i, id := range cpuIDs {
		b, err := os.ReadFile(filepath.Join(sysCPU, fmt.Sprintf("cpu%d/topology/physical_package_id", id)))
		if err != nil {
			return nil
		}
		v, err := strconv.Atoi(strings.TrimSpace(string(b)))
		if err != nil {
			return nil
		}
		out[i] = v
		seen[v] = true
	}
	if len(seen) < 2 {
		return nil
	}
	return out
}
