package chat

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/jiangmuran/vibepanel/internal/store"
)

// TestATypingRequestIsAnsweredFromThePhone: the card shows the exact text
// and the Enter, its three buttons answer that request and no other, a
// press on an answered one says so, and an IM without buttons is sent
// nothing.
func TestATypingRequestIsAnsweredFromThePhone(t *testing.T) {
	r := newRig(t, Capabilities{Proactive: true, Buttons: true, CallbackBytes: 64})
	r.peer("me", store.PeerPaired, store.ModeNormal)
	var mu sync.Mutex
	answered := map[string]string{}
	r.b.d.AnswerTyping = func(_ context.Context, id, answer, by string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if _, ok := answered[id]; ok {
			return "done", ErrTypingAnswered
		}
		if id == "gone" {
			return "", ErrTypingGone
		}
		answered[id] = answer + " by " + by
		if answer == "deny" {
			return "denied", nil
		}
		return "done", nil
	}
	q := TypingRequest{ID: "0123456789abcdef", From: "s1", FromTitle: "api half", FromProject: "alpha",
		To: "s2", ToTitle: "web half", ToProject: "beta", Text: "KEYS-ONE", Enter: true}
	if n := r.b.AskToType(r.ctx, q); n != 1 {
		t.Fatalf("sent to %d contacts", n)
	}
	last := r.ad.sent[len(r.ad.sent)-1]
	if last.Card == nil || !strings.Contains(last.Card.Body, "KEYS-ONE") || !strings.Contains(last.Card.Body, "回车") ||
		!strings.Contains(last.Card.Title, "api half") || !strings.Contains(last.Card.Project, "alpha → beta") {
		t.Fatalf("the card: %+v", last.Card)
	}
	if len(last.Buttons) != 3 {
		t.Fatalf("buttons: %+v", last.Buttons)
	}
	for _, b := range last.Buttons {
		if len(b.Value) > 64 {
			t.Errorf("%q is past Telegram's 64 bytes", b.Value)
		}
	}
	r.press(last.Buttons[1].Value, "")
	mu.Lock()
	got := answered[q.ID]
	mu.Unlock()
	if !strings.HasPrefix(got, "allow-pair by chat ") {
		t.Fatalf("the press answered %q", got)
	}
	// Pressed again: answered already, nothing answered twice.
	r.press(last.Buttons[0].Value, "")
	if a := r.ad.acks[len(r.ad.acks)-1]; !strings.Contains(a, "已经处理过了") {
		t.Errorf("a second press was acknowledged as %q", a)
	}
	r.press("typing:gone:0:allow", "")
	if a := r.ad.acks[len(r.ad.acks)-1]; !strings.Contains(a, "过期") {
		t.Errorf("a press on a request that ran out: %q", a)
	}
	// A value that is not one of the three answers nothing.
	before := len(answered)
	r.press("typing:"+q.ID+"x:0:type-anything", "")
	if len(answered) != before {
		t.Error("an unknown answer was taken")
	}

	// Too long to show whole: shown cut, with no buttons.
	long := q
	long.ID = "fedcba9876543210"
	long.Text = strings.Repeat("x", typingMaxShown+10)
	r.b.AskToType(r.ctx, long)
	if last := r.ad.sent[len(r.ad.sent)-1]; len(last.Buttons) != 0 || last.Card.Footer == "" {
		t.Errorf("a request too long to show was sent with buttons: %+v", last)
	}

	w := newRig(t, Capabilities{Proactive: true})
	w.peer("me", store.PeerPaired, store.ModeNormal)
	w.b.d.AnswerTyping = r.b.d.AnswerTyping
	if n := w.b.AskToType(w.ctx, q); n != 0 || len(w.ad.sent) != 0 {
		t.Errorf("an IM without buttons was sent %d", n)
	}
}
