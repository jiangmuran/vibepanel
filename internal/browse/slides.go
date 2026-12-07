package browse

import (
	"bytes"
	"io"
)

// IsPresentation reports whether the zip in r is an Office presentation: a
// package with ppt/presentation.xml in its directory, which is the part every
// .pptx, .pptm, .ppsx and .potx has and nothing else does.
//
// The directory and never an entry: the same bounded read the archive
// listing makes (listZip), so asking costs what listing it would, and a zip
// that lies about its directory is refused there as it is everywhere else.
// The name and not the bytes inside, because the viewer reads the parts
// itself, in the browser, and a file that names the part but holds nonsense
// in it is the viewer's "could not be read", which is the honest answer.
func IsPresentation(r io.ReaderAt, size int64, head []byte) bool {
	if !bytes.HasPrefix(head, []byte("PK\x03\x04")) {
		return false
	}
	l, err := listZip(r, size)
	if err != nil {
		return false
	}
	for _, e := range l.Entries {
		if e.Path == "ppt/presentation.xml" && !e.IsDir {
			return true
		}
	}
	return false
}
