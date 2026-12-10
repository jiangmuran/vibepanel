package fleet

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// TestMain moves the tests' temporary directories out of /tmp.
//
// host.toml refuses a home_base, a state directory or a key file under a
// tree every user can write (scratchTrees), and the tests make theirs with
// t.TempDir, which is under /tmp on most machines. Lifting the refusal for
// tests would leave it untested; moving the tests is what a real host does.
func TestMain(m *testing.M) {
	tmp := os.TempDir()
	for _, t := range scratchTrees {
		if tmp == t || strings.HasPrefix(tmp, t+"/") {
			base, err := os.UserCacheDir()
			if err != nil {
				fmt.Fprintln(os.Stderr, "fleet tests need a temporary directory outside", t, "and there is no cache directory:", err)
				os.Exit(1)
			}
			if err := os.MkdirAll(base, 0o700); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			dir, err := os.MkdirTemp(base, "vibepanel-fleet-test-")
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			os.Setenv("TMPDIR", dir)
			code := m.Run()
			os.RemoveAll(dir)
			os.Exit(code)
		}
	}
	os.Exit(m.Run())
}
