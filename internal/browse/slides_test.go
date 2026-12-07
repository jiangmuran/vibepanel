package browse

import (
	"archive/zip"
	"bytes"
	"testing"
)

func deckZip(t *testing.T, names ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, n := range names {
		w, err := z.Create(n)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte("<x/>"))
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// A presentation is told from every other zip by the part it must have, and
// only that: a document, a workbook, a zip that has a folder of that name, a
// damaged zip and a file that is not a zip at all are not one.
func TestIsPresentation(t *testing.T) {
	cases := map[string]struct {
		b    []byte
		want bool
	}{
		"pptx":                  {deckZip(t, "[Content_Types].xml", "ppt/presentation.xml", "ppt/slides/slide1.xml"), true},
		"part listed last":      {deckZip(t, "a.txt", "b.txt", "ppt/presentation.xml"), true},
		"docx":                  {deckZip(t, "[Content_Types].xml", "word/document.xml"), false},
		"xlsx":                  {deckZip(t, "xl/workbook.xml"), false},
		"a folder of that name": {deckZip(t, "ppt/presentation.xml/", "ppt/presentation.xml/x"), false},
		"nested":                {deckZip(t, "deck/ppt/presentation.xml"), false},
		"damaged":               {append([]byte("PK\x03\x04"), bytes.Repeat([]byte{1}, 200)...), false},
		"not a zip":             {[]byte("ppt/presentation.xml"), false},
	}
	for name, c := range cases {
		head := c.b
		if len(head) > 512 {
			head = head[:512]
		}
		if got := IsPresentation(bytes.NewReader(c.b), int64(len(c.b)), head); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}
