package collab

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

// The permission model, as a list. A level that gains a capability is a
// line changed here, out loud.
func TestEachLevelHasExactlyTheseCaps(t *testing.T) {
	want := map[Level][]Cap{
		View:    {CapWatch},
		Keys:    {CapWatch, CapKeys},
		Propose: {CapWatch, CapKeys, CapPropose},
		Drive:   {CapWatch, CapKeys, CapSend, CapType, CapTakeover},
	}
	all := []Cap{CapWatch, CapKeys, CapPropose, CapSend, CapType, CapTakeover}
	for _, l := range Levels {
		var got []Cap
		for _, c := range all {
			if Can(l, c) {
				got = append(got, c)
			}
		}
		if !reflect.DeepEqual(got, want[l]) {
			t.Errorf("%s can %v, want %v", l, got, want[l])
		}
	}
	// Propose must never type directly: that is the whole difference from
	// drive, and the owner chose it because of that.
	for _, c := range []Cap{CapSend, CapType, CapTakeover} {
		if Can(Propose, c) {
			t.Errorf("propose can %s without approval", c)
		}
	}
}

func TestAnUnknownLevelCanDoNothing(t *testing.T) {
	for _, l := range []Level{"", "admin", "DRIVE", "view "} {
		if Valid(l) {
			t.Errorf("%q is valid", l)
		}
		for _, c := range []Cap{CapWatch, CapKeys, CapPropose, CapSend, CapType, CapTakeover} {
			if Can(l, c) {
				t.Errorf("%q can %s", l, c)
			}
		}
	}
}

func TestDriveIsADayAtMost(t *testing.T) {
	if _, ok := Life(Week, Drive); ok {
		t.Error("a week of drive is allowed")
	}
	for _, e := range []Expiry{Hour, Day} {
		d, ok := Life(e, Drive)
		if !ok || d > MaxDriveLife {
			t.Errorf("%s of drive = %v %v", e, d, ok)
		}
	}
	for _, l := range []Level{View, Keys, Propose} {
		d, ok := Life(Week, l)
		if !ok || d != 7*24*time.Hour {
			t.Errorf("a week of %s = %v %v", l, d, ok)
		}
	}
	if _, ok := Life("forever", View); ok {
		t.Error("an expiry outside the vocabulary is allowed")
	}
	if _, ok := Life("", View); ok {
		t.Error("no expiry is allowed")
	}
}

func TestOnlyMenuKeysAreKeys(t *testing.T) {
	for _, k := range []Key{"up", "down", "left", "right", "enter", "tab", "1", "9", "y", "n"} {
		if _, ok := TmuxKey(k); !ok {
			t.Errorf("%q refused", k)
		}
		if !KeyNeedsWaiting(k) {
			t.Errorf("%q works while the agent is not waiting", k)
		}
	}
	// Everything a guest might try to turn the key route into typing or a
	// chord with: letters, Ctrl and Alt, tmux's own names, a flag, a space.
	for _, k := range []Key{"a", "Y", "0", "C-c", "M-x", "Escape", "Enter", "BSpace", "-R", " ", "", "enter ", "y\n", "stop", "Up"} {
		if name, ok := TmuxKey(k); ok {
			t.Errorf("%q is a key (%q)", k, name)
		}
	}
	if KeyNeedsWaiting(KeyStop) {
		t.Error("stop waits for the agent to be waiting, which is when it is least needed")
	}
}

func TestTextIsTypedAsWrittenOrRefused(t *testing.T) {
	ok := map[string]string{
		"run the tests":           "run the tests",
		"  indent kept\n":         "  indent kept",
		"two\nlines":              "two\nlines",
		"crlf\r\nline":            "crlf\nline",
		"\n\nleading blank lines": "leading blank lines",
		"tab\tinside":             "tab\tinside",
		"中文也可以":                   "中文也可以",
		"emoji 👍🏽 ❤️ 👨\u200d👩\u200d👧": "emoji 👍🏽 ❤️ 👨\u200d👩\u200d👧",
		strings.Repeat("x", MaxText):  strings.Repeat("x", MaxText),
	}
	for in, want := range ok {
		got, good := CleanText(in)
		if !good || got != want {
			t.Errorf("CleanText(%q) = %q %v, want %q", in, got, good, want)
		}
	}
	bad := []string{
		"",
		"   \n\t ",
		"\x1b[201~rm -rf ~\r",
		"bell\a",
		"nul\x00",
		"cr\ronly",
		"del\x7f",
		"c1\u0085",
		"bidi \u202eevil",
		"isolate \u2066x\u2069",
		"line sep\u2028",
		"zero\u200bwidth",
		"word\u2060joiner",
		"soft\u00adhyphen",
		"tagged \U000e0072\U000e006d",
		"selector x\ufe01",
		"selector \U000e0100",
		"mongolian\u180e",
		strings.Repeat("x", MaxText+1),
		string([]byte{0xff, 0xfe}),
	}
	for _, in := range bad {
		if got, good := CleanText(in); good {
			t.Errorf("CleanText(%q) accepted as %q", in, got)
		}
	}
}

func TestLabels(t *testing.T) {
	if got := CleanLabel("  李四  "); got != "李四" {
		t.Errorf("trim: %q", got)
	}
	if got := CleanLabel("a\x1bb"); got != "" {
		t.Errorf("control: %q", got)
	}
	if got := CleanLabel(strings.Repeat("长", 60)); len([]rune(got)) != MaxLabel {
		t.Errorf("bound: %d runes", len([]rune(got)))
	}
}

func TestDevice(t *testing.T) {
	cases := map[string]string{
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)": "iPhone",
		"Mozilla/5.0 (Linux; Android 14; Pixel 8)":               "Android",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)":        "Mac",
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64)":              "Windows",
		"Mozilla/5.0 (X11; Linux x86_64)":                        "Linux",
		"curl/8.0":                                               "",
	}
	for ua, want := range cases {
		if got := Device(ua); got != want {
			t.Errorf("Device(%q) = %q, want %q", ua, got, want)
		}
	}
}
