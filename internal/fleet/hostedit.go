package fleet

import (
	"fmt"
	"regexp"
	"strings"
)

// Edits to host.toml as text, for `vibepanel host setup`.
//
// As text and not by decoding and encoding the file again, because the file
// is a person's: `host init` writes it with a comment on every line, people
// add their own, and a round trip through a TOML encoder keeps the values and
// drops every word around them. Each edit returns the new text and changes
// nothing on disk; the caller checks the result with ParseHost before writing
// it, so an edit that would make the file mean something else is refused
// rather than written.

var (
	tableRe  = regexp.MustCompile(`(?m)^[ \t]*\[`)
	domainLn = regexp.MustCompile(`(?m)^[ \t]*domain[ \t]*=.*$`)
	homeHead = regexp.MustCompile(`(?m)^[ \t]*\[home\][ \t]*(#.*)?$`)
)

// TOMLString quotes s as a TOML basic string. strconv.Quote is close and is
// not it: Go writes \x41 and \a, which TOML does not have.
func TOMLString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"' || r == '\\':
			b.WriteByte('\\')
			b.WriteRune(r)
		case r < 0x20 || r == 0x7f:
			fmt.Fprintf(&b, `\u%04X`, r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// SetDomain sets the top-level domain key, replacing the line that has one or
// adding one above the first table, where a top-level key has to be.
func SetDomain(raw []byte, domain string) []byte {
	line := "domain = " + TOMLString(domain)
	s := string(raw)
	if loc := domainLn.FindStringIndex(s); loc != nil && !insideTable(s, loc[0]) {
		return []byte(s[:loc[0]] + line + s[loc[1]:])
	}
	if loc := tableRe.FindStringIndex(s); loc != nil {
		return []byte(s[:loc[0]] + line + "\n\n" + s[loc[0]:])
	}
	return []byte(withNewline(s) + line + "\n")
}

// insideTable reports whether offset is below a table header, where a
// "domain =" line is some table's key and not the host's.
func insideTable(s string, offset int) bool {
	loc := tableRe.FindStringIndex(s)
	return loc != nil && loc[0] < offset
}

// AddTable appends [kind.name] with its keys, in the order given. kind is
// "volumes" or "accounts"; empty values are left out.
func AddTable(raw []byte, kind, name string, kv [][2]string) []byte {
	var b strings.Builder
	b.WriteString(withNewline(string(raw)))
	fmt.Fprintf(&b, "\n[%s.%s]\n", kind, name)
	for _, p := range kv {
		if p[1] != "" {
			fmt.Fprintf(&b, "%s = %s\n", p[0], TOMLString(p[1]))
		}
	}
	return []byte(b.String())
}

// AddHome adds a line to [home]: under the table's header when there is one
// (a second [home] would be a duplicate table, which TOML refuses), or a new
// table at the end.
func AddHome(raw []byte, rel string, m Mode) []byte {
	line := TOMLString(rel) + " = " + TOMLString(string(m))
	s := string(raw)
	if loc := homeHead.FindStringIndex(s); loc != nil {
		return []byte(s[:loc[1]] + "\n" + line + s[loc[1]:])
	}
	return []byte(withNewline(s) + "\n[home]\n" + line + "\n")
}

func withNewline(s string) string {
	if s != "" && !strings.HasSuffix(s, "\n") {
		return s + "\n"
	}
	return s
}
