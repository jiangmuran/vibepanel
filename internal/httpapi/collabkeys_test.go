package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestKeyGlyphs(t *testing.T) {
	for _, c := range []struct {
		in   string
		want []string
	}{
		{"a", []string{"a"}},
		{"hi\r", []string{"h", "i", "⏎"}},
		{" ", []string{"␣"}},
		{"\x7f", []string{"⌫"}},
		{"\t", []string{"⇥"}},
		{"\x03", []string{"^C"}},
		{"\x15", []string{"^U"}},
		{"\x1b", []string{"Esc"}},
		{"\x1b\x1b", []string{"Esc", "Esc"}},
		{"\x1b[A\x1b[B\x1bOC\x1b[D", []string{"↑", "↓", "→", "←"}},
		{"\x1bx", []string{"⌥x"}},
		{"中", []string{"中"}},
		// What the terminal reports and nobody pressed is drawn as nothing.
		{"\x1b[<0;10;5M", nil},
		{"\x1b[I", nil},
		{"\x1b[15~", nil},
		{"\x1b[M #!x", []string{"x"}},
		// A paste is one glyph and never its text.
		{"\x1b[200~secret words\x1b[201~", []string{"⧉"}},
		{"a pasted line", []string{"⧉"}},
	} {
		if got := keyGlyphs([]byte(c.in)); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q: %q, want %q", c.in, got, c.want)
		}
	}
}

// The first keys after a pause go at once; what follows within keysEvery is
// gathered into one event, the last keysMax of it.
func TestKeysAreGatheredPerSeat(t *testing.T) {
	var mu sync.Mutex
	var got [][]string
	send := func(_, _ string, g []string) {
		mu.Lock()
		got = append(got, g)
		mu.Unlock()
	}
	var k keyBook
	now := time.Now()
	k.add("s1", "sess", "", []string{"a"}, now, send)
	for i := 0; i < 30; i++ {
		k.add("s1", "sess", "", []string{"b"}, now, send)
	}
	k.add("s2", "sess", "", []string{"z"}, now, send)
	time.Sleep(3 * keysEvery)
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 3 {
		t.Fatalf("%d events, want 3: %q", len(got), got)
	}
	if !reflect.DeepEqual(got[0], []string{"a"}) || !reflect.DeepEqual(got[1], []string{"z"}) {
		t.Errorf("not sent at once: %q", got)
	}
	if len(got[2]) != keysMax {
		t.Errorf("a gathered event carries %d glyphs, want %d", len(got[2]), keysMax)
	}
}

// A seat forgotten while its keys wait says nothing more, and one gone
// quiet without being forgotten does not stay in the book.
func TestAForgottenSeatSaysNothing(t *testing.T) {
	var mu sync.Mutex
	var got [][]string
	send := func(_, _ string, g []string) {
		mu.Lock()
		got = append(got, g)
		mu.Unlock()
	}
	var k keyBook
	now := time.Now()
	k.add("s1", "sess", "", []string{"a"}, now, send)
	k.add("s1", "sess", "", []string{"b"}, now, send)
	k.forget("s1")
	time.Sleep(3 * keysEvery)
	mu.Lock()
	if len(got) != 1 {
		t.Errorf("%d events, want only the first: %q", len(got), got)
	}
	mu.Unlock()

	k.add("old", "sess", "", []string{"a"}, now, send)
	k.add("new", "sess", "", []string{"a"}, now.Add(2*time.Minute), send)
	k.mu.Lock()
	_, kept := k.seat["old"]
	k.mu.Unlock()
	if kept {
		t.Error("a seat quiet for two minutes is still in the book")
	}
}

// What a guest presses reaches the owner's pages as glyphs, from the
// terminal of a drive seat and the Stop of a keys seat, and does not wake
// the session's guests.
func TestAGuestsKeysReachTheOwnersPages(t *testing.T) {
	ts, srv := newTestServer(t)
	sess := collabSession(t, ts)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	owner := ownerOnline(t, ctx, ts, srv)
	defer owner.CloseNow()
	type ev struct{ Kind, SessionID, Label, Text string }
	events := make(chan ev, 64)
	go func() {
		for {
			_, b, err := owner.Read(ctx)
			if err != nil {
				return
			}
			var m struct {
				T, Kind, SessionID, Label, Text string
			}
			if json.Unmarshal(b, &m) == nil && m.T == "collab" && m.Kind == "keys" {
				events <- ev{m.Kind, m.SessionID, m.Label, m.Text}
			}
		}
	}()

	inv := inviteTo(t, ts, sess.ID, `{"level":"drive","expiry":"day","label":"咕咕嘎嘎","onlyOnline":false}`)
	g := newGuest(t, ts)
	if status, b := g.claim(inv, ""); status != http.StatusOK {
		t.Fatalf("claim: %d %s", status, b)
	}
	c, err := g.screen(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	readUntil(t, ctx, c, "status")
	if err := c.Write(ctx, websocket.MessageBinary, []byte("hi\r")); err != nil {
		t.Fatal(err)
	}
	var seen []string
	deadline := time.After(5 * time.Second)
	for strings.Join(seen, "") != "hi⏎" {
		select {
		case e := <-events:
			if e.SessionID != sess.ID || e.Label != "咕咕嘎嘎" {
				t.Fatalf("keys event for %q by %q", e.SessionID, e.Label)
			}
			seen = append(seen, strings.Split(e.Text, "\n")...)
		case <-deadline:
			t.Fatalf("the owner saw %q of the guest's keys", seen)
		}
	}

	k := seated(t, ts, sess.ID, "keys")
	if status, b := k.do(http.MethodPost, k.at("/keys"), `{"key":"stop"}`); status != http.StatusNoContent {
		t.Fatalf("stop: %d %s", status, b)
	}
	select {
	case e := <-events:
		if e.Text != stopGlyph {
			t.Errorf("a keys seat's stop is %q", e.Text)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the owner did not see a keys seat stop the agent")
	}
}
