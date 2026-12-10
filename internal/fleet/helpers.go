package fleet

import (
	"archive/tar"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// These run as the instance's user, never as root (`vibepanel host link`,
// `unlink`, `seed`). Each refuses anything outside $HOME. That refusal is not
// the security boundary -- the user could do all of it with ln and tar -- it
// is what keeps a bug in apply from scattering links outside the home.

func insideHome(dest string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	clean := filepath.Clean(dest)
	if !filepath.IsAbs(clean) || !strings.HasPrefix(clean, filepath.Clean(home)+"/") {
		return "", fmt.Errorf("%s is not inside %s", dest, home)
	}
	return clean, nil
}

// Link makes dest a symlink to target. An existing link to target is
// success; anything else at dest is an error, never overwritten.
func Link(target, dest string) error {
	dest, err := insideHome(dest)
	if err != nil {
		return err
	}
	if have, err := os.Readlink(dest); err == nil {
		if have == target {
			return nil
		}
		return fmt.Errorf("%s is already a link to %s", dest, have)
	}
	if _, err := os.Lstat(dest); err == nil {
		return fmt.Errorf("%s already exists and is not a link", dest)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	return os.Symlink(target, dest)
}

// Unlink removes dest if, and only if, it is a link to target.
func Unlink(target, dest string) error {
	dest, err := insideHome(dest)
	if err != nil {
		return err
	}
	if have, err := os.Readlink(dest); err == nil && have == target {
		return os.Remove(dest)
	}
	return nil
}

// SeedHome unpacks a tar from r into home, creating only what is not there.
func SeedHome(home string, r io.Reader) error {
	home, err := insideHomeOrHome(home)
	if err != nil {
		return err
	}
	tr := tar.NewReader(r)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		name := path.Clean(hdr.Name)
		if name == "." || path.IsAbs(name) || name == ".." || strings.HasPrefix(name, "../") {
			return fmt.Errorf("refusing %q", hdr.Name)
		}
		dest := filepath.Join(home, filepath.FromSlash(name))
		mode := fs.FileMode(hdr.Mode).Perm()
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(dest, mode|0o700); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode|0o600)
			if errors.Is(err, fs.ErrExist) {
				continue // the instance's copy wins, always
			}
			if err != nil {
				return err
			}
			if _, err := io.Copy(f, io.LimitReader(tr, hdr.Size)); err != nil {
				f.Close()
				return err
			}
			if err := f.Close(); err != nil {
				return err
			}
		}
	}
}

func insideHomeOrHome(dir string) (string, error) {
	h, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	if filepath.Clean(dir) != filepath.Clean(h) {
		return "", fmt.Errorf("%s is not this user's home %s", dir, h)
	}
	return filepath.Clean(h), nil
}
