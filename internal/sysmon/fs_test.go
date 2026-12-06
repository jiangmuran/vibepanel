package sysmon

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const mountinfo = `22 1 252:0 / / rw,relatime shared:1 - ext4 /dev/mapper/vg-root rw
25 22 8:2 / /boot rw,relatime shared:2 - ext4 /dev/sda2 rw
40 22 8:17 / /mnt/big\040disk rw,relatime shared:9 master:3 - xfs /dev/sdb1 rw
41 40 0:52 / /mnt/big\040disk/nested rw - tmpfs tmpfs rw
`

func TestTheMountTableNamesTheDiskAPathIsOn(t *testing.T) {
	mounts := parseMountinfo(strings.NewReader(mountinfo))
	if len(mounts) != 4 {
		t.Fatalf("parsed %d mounts, want 4", len(mounts))
	}
	for path, want := range map[string]string{
		"/home/me/project":         "/",
		"/boot/grub":               "/boot",
		"/bootstrap":               "/", // a prefix of the string, not of the path
		"/mnt/big disk/work":       "/mnt/big disk",
		"/mnt/big disk/nested/x":   "/mnt/big disk/nested",
		"/mnt/big disk":            "/mnt/big disk",
		"/mnt/big disk-other/file": "/",
	} {
		m, ok := mountFor(mounts, path)
		if !ok || m.mount != want {
			t.Errorf("%s is on %q, want %q", path, m.mount, want)
		}
	}
	m, _ := mountFor(mounts, "/mnt/big disk/work")
	if m.source != "/dev/sdb1" || m.devID != "8:17" || m.fsType != "xfs" {
		t.Errorf("entry = %+v", m)
	}
}

func TestAPathThatDoesNotExistYetIsOnItsParentsDisk(t *testing.T) {
	dir := t.TempDir()
	fs, ok := filesystemOf(nil, dir+"/not/yet/made")
	if !ok || fs.Total == 0 {
		t.Fatalf("filesystemOf = %+v, %v", fs, ok)
	}
	if _, ok := filesystemOf(nil, "relative/path"); ok {
		t.Error("a relative path was resolved")
	}
}

// Places are grouped by the filesystem they are on: one entry per disk, the
// data directory's first, roles in a fixed order, projects counted.
func TestPlacesAreGroupedByDisk(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	// The mount table is made up; statfs is real. b is "mounted" on its own,
	// the way a second disk would be.
	mounts := []mountEntry{
		{devID: "252:0", mount: "/", fsType: "ext4", source: "/dev/mapper/root"},
		{devID: "8:17", mount: b, fsType: "xfs", source: "/dev/sdb1"},
	}
	disks := collectDisks(mounts, []Place{
		{Path: filepath.Join(b, "p1"), Role: "project"},
		{Path: filepath.Join(a, "data"), Role: "data"},
		{Path: filepath.Join(b, "temp"), Role: "temp"},
		{Path: filepath.Join(a, "pasted"), Role: "pasted"},
		{Path: filepath.Join(b, "p2"), Role: "project"},
		{Path: filepath.Join(a, "p3"), Role: "project"},
		{Path: "relative", Role: "project"},
	})
	if len(disks) != 2 {
		t.Fatalf("disks = %+v", disks)
	}
	root, second := disks[0], disks[1]
	if root.Mount != "/" || root.DevID != "252:0" || strings.Join(root.Roles, ",") != "data,pasted" || root.Projects != 1 {
		t.Errorf("first disk = %+v", root)
	}
	if second.Mount != b || second.Device != "/dev/sdb1" || strings.Join(second.Roles, ",") != "temp" || second.Projects != 2 {
		t.Errorf("second disk = %+v", second)
	}
	if root.Total == 0 || second.Total == 0 {
		t.Error("a disk has no size")
	}
}

func TestDiskstatsAreReadPerDevice(t *testing.T) {
	in := `   8       0 sda 100 0 2048 0 50 0 4096 0 0 0 0
 252       0 dm-0 10 0 8 0 5 0 16 0 0 0 0
`
	got := parseDiskstats(strings.NewReader(in))
	if got["8:0"] != [2]uint64{2048 * 512, 4096 * 512} || got["252:0"] != [2]uint64{8 * 512, 16 * 512} {
		t.Fatalf("diskstats = %v", got)
	}
}

// The second refresh has rates; a device diskstats does not list has none.
func TestEachDiskHasItsOwnRates(t *testing.T) {
	s := &Sampler{DiskPath: t.TempDir()}
	s.RefreshDisks()
	time.Sleep(20 * time.Millisecond)
	s.RefreshDisks()
	s.disk.mu.Lock()
	disks := s.disk.disks
	s.disk.mu.Unlock()
	if len(disks) != 1 || strings.Join(disks[0].Roles, ",") != "data" {
		t.Fatalf("disks = %+v", disks)
	}
	if _, listed := readDiskstats()[disks[0].DevID]; listed && disks[0].ReadRate == nil {
		t.Error("a listed device has no rate on the second refresh")
	}
}
