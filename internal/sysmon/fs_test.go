package sysmon

import (
	"strings"
	"testing"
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
