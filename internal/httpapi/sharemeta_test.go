package httpapi

import (
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestExtractShareHeadMeta(t *testing.T) {
	cases := []struct {
		name      string
		html      string
		wantTitle string
		wantIcon  string
	}{
		{
			name: "standard title and svg data uri icon",
			html: `<!doctype html><html><head>
				<meta charset="utf-8">
				<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E" />
				<title>Same Price, Better Model (v8) &mdash; 总览</title>
			</head><body><title>Body Title</title></body></html>`,
			wantTitle: "Same Price, Better Model (v8) — 总览",
			wantIcon:  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E",
		},
		{
			name: "skips comments script style and placeholder data icon",
			html: `<!doctype html><head>
				<!-- <title>Commented</title><link rel="icon" href="data:image/png;base64,AAA"> -->
				<script>var x = "<title>Fake</title><link rel='icon' href='./fake.png'>";</script>
				<style>/* <title>CSS</title> */</style>
				<link rel="icon" href="data:,">
				<link rel="shortcut icon" href="./assets/logo.svg?v=2">
				<title>
					  Multi
					  Line   Title  
				</title>
			</head><body><h1>hi</h1></body>`,
			wantTitle: "Multi Line Title",
			wantIcon:  "./assets/logo.svg?v=2",
		},
		{
			name: "stops at body so body tags are never read",
			html: `<!doctype html><body><title>In Body</title><link rel="icon" href="./b.png"></body>`,
		},
		{
			name:      "handles title attributes and bidi stripping",
			html:      `<head><title lang="zh">Hello ` + "\u202e" + `World` + "\x07" + `</title></head>`,
			wantTitle: "Hello World",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotTitle, gotIcon := extractShareHeadMeta([]byte(tc.html))
			if gotTitle != tc.wantTitle {
				t.Errorf("title = %q, want %q", gotTitle, tc.wantTitle)
			}
			if gotIcon != tc.wantIcon {
				t.Errorf("icon = %q, want %q", gotIcon, tc.wantIcon)
			}
		})
	}
}

func TestResolveShellIconHref(t *testing.T) {
	grant := "GrantTokenExample1234567890"
	isPrivate := func(p string) bool { return p == "server.js" || strings.HasPrefix(p, "admin/") }

	allowed := []struct {
		raw  string
		want string
	}{
		{
			raw:  "data:image/svg+xml,%3Csvg/%3E",
			want: "data:image/svg+xml,%3Csvg/%3E",
		},
		{
			raw:  "data:image/webp;base64,UklGRg==",
			want: "data:image/webp;base64,UklGRg==",
		},
		{
			raw:  "./favicon.svg?v=3",
			want: "/share-u/" + grant + "/favicon.svg",
		},
		{
			raw:  "assets/app-icon.png#top",
			want: "/share-u/" + grant + "/assets/app-icon.png",
		},
	}
	for _, tc := range allowed {
		if got := resolveShellIconHref(tc.raw, grant, isPrivate); got != tc.want {
			t.Errorf("resolveShellIconHref(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	rejected := []string{
		"",
		"data:,",
		"data:image/svg+xml,",
		"data:text/html,<script>alert(1)</script>",
		"javascript:alert(1)",
		"https://evil.example/icon.png",
		"http://evil.example/icon.png",
		"//evil.example/icon.png",
		"/icon.svg",
		"../secret.png",
		"assets/app icon.png",
		"admin/icon.png",
		"vibepanel.js",
		"data:image/png;base64,abc\ndef",
		`data:image/svg+xml,"><script>alert(1)</script>`,
		"data:image/svg+xml,<svg/onload=alert(1)>",
	}
	for _, raw := range rejected {
		if got := resolveShellIconHref(raw, grant, isPrivate); got != "" {
			t.Errorf("resolveShellIconHref(%q) = %q, want empty", raw, got)
		}
	}
}

// The shell escapes whatever it is handed, independently of what
// resolveShellIconHref lets through: the shell runs inline script unsandboxed
// on the panel's origin, so an unescaped quote in its <link> or <title> is a
// published page's markup running as the signed-in owner.
func TestTheUnlockShellEscapesItsIconAndTitle(t *testing.T) {
	rec := httptest.NewRecorder()
	writeUnlockShellPage(rec, "GrantTokenExample1234567890", shareShellMeta{
		IconHref: `data:image/svg+xml,"><script>alert(1)</script>`,
		Title:    `</title><script>alert(2)</script>`,
	})
	body := rec.Body.String()
	if strings.Contains(body, "<script>alert(") {
		t.Fatalf("the shell carried a page's markup through unescaped:\n%s", body)
	}
	if !strings.Contains(body, `href="data:image/svg+xml,&#34;&gt;&lt;script&gt;`) {
		t.Fatalf("the icon href was not escaped into the attribute:\n%s", body)
	}
}

// The share favicon is a copy of web/public/icon.svg, and so is the one in
// every page template: a copy with no test is a copy that is stale the day the
// icon changes, which is how share pages kept the blue tile for a whole
// redesign. Compared as drawings -- comments, the accessible label and
// whitespace removed, quotes normalised -- because the copies are written for
// a data: URI and the original for a person.
func TestTheShareFaviconIsThePanelsIcon(t *testing.T) {
	raw, err := os.ReadFile("../../web/public/icon.svg")
	if err != nil {
		t.Fatal(err)
	}
	want := drawingOf(t, string(raw))

	got := drawingOf(t, strings.TrimPrefix(defaultShareFaviconHref, "data:image/svg+xml,"))
	if got != want {
		t.Errorf("defaultShareFaviconHref is not web/public/icon.svg:\n got %s\nwant %s", got, want)
	}

	templates, err := filepath.Glob("../pages/templates/*/index.html")
	if err != nil || len(templates) == 0 {
		t.Fatalf("no templates found: %v", err)
	}
	more, _ := filepath.Glob("../pages/templates/*/*/index.html")
	for _, path := range append(templates, more...) {
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(b), defaultShareFaviconHref) {
			t.Errorf("%s does not carry the panel's icon as its favicon", path)
		}
	}
}

func drawingOf(t *testing.T, s string) string {
	t.Helper()
	if dec, err := url.PathUnescape(s); err == nil {
		s = dec
	}
	s = regexp.MustCompile(`(?s)<!--.*?-->`).ReplaceAllString(s, "")
	s = regexp.MustCompile(`\s+(role|aria-label)="[^"]*"`).ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, `"`, `'`)
	s = regexp.MustCompile(`>\s+<`).ReplaceAllString(s, "><")
	s = regexp.MustCompile(`\s+`).ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}
