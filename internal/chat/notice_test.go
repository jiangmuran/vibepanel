package chat

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jiangmuran/vibepanel/internal/session"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// A notice reaches the phone whatever the session's state, with the
// choices as buttons, and a pressed choice is typed into the session.
func TestANoticeReachesThePhoneWhateverTheState(t *testing.T) {
	r := newRig(t, Capabilities{Proactive: true, Buttons: true})
	r.peer("me", store.PeerPaired, store.ModeNormal)
	row := r.session("s1", "agent", "claude", session.StateWorking)
	n := r.b.Notify(r.ctx, row, Notice{Text: "drop the old table?", Choices: []string{"drop", "keep", "a choice far too long to fit"}})
	if n != 1 {
		t.Fatalf("sent to %d contacts, want 1", n)
	}
	last := r.ad.sent[len(r.ad.sent)-1]
	if last.Card == nil || !strings.Contains(last.Card.Body, "drop the old table?") || len(last.Buttons) != 3 {
		t.Fatalf("the notice as sent: %+v", last)
	}
	if last.Buttons[2].Label != "a choice far" || !strings.HasPrefix(last.Buttons[0].Value, "reply:"+row.ID+":0:drop") {
		t.Errorf("buttons: %+v", last.Buttons)
	}
	// The press: the words typed into the session, Enter after them.
	r.press(last.Buttons[0].Value, "")
	if got := strings.Join(r.term.pasted(row.TmuxName), "\n"); !strings.Contains(got, "drop") {
		t.Errorf("the choice was not typed: %q", got)
	}
	// Bounded: an empty notice sends nothing; the level vocabulary holds.
	if r.b.Notify(r.ctx, row, Notice{Text: "   "}) != 0 {
		t.Error("an empty notice was sent")
	}
	if c := CleanNotice(Notice{Level: "loud", Text: "x"}); c.Level != "info" {
		t.Errorf("level: %q", c.Level)
	}
}

// A channel with a callback budget gets its buttons' values trimmed to it,
// whole runes only. Telegram caps callback_data at 64 bytes; twelve runes of
// emoji are 48 bytes, and with the "reply:<session>:0:" frame that was a
// notice Telegram refused to deliver at all.
func TestANoticesButtonsFitTheChannelsCallbackBudget(t *testing.T) {
	r := newRig(t, Capabilities{Proactive: true, Buttons: true, CallbackBytes: 64})
	r.peer("me", store.PeerPaired, store.ModeNormal)
	row := r.session("s1", "agent", "claude", session.StateWorking)
	choice := strings.Repeat("👎", 12) // 12 runes, 48 bytes; value 76 bytes before trimming
	n := r.b.Notify(r.ctx, row, Notice{Text: "ready?", Choices: []string{choice}})
	if n != 1 {
		t.Fatalf("sent to %d contacts, want 1", n)
	}
	last := r.ad.sent[len(r.ad.sent)-1]
	if len(last.Buttons) != 1 {
		t.Fatalf("buttons: %+v", last.Buttons)
	}
	b := last.Buttons[0]
	if len(b.Value) > 64 {
		t.Errorf("button value is %d bytes, want at most 64: %q", len(b.Value), b.Value)
	}
	// The trimmed tail is what gets typed: it must still be whole runes, so
	// the pressed button does not type mojibake.
	if got := strings.TrimPrefix(b.Value, "reply:"+row.ID+":0:"); got != "" && !utf8.ValidString(got) {
		t.Errorf("the trimmed value cut a rune in half: %q", b.Value)
	}
	if !strings.Contains(b.Value, "reply:"+row.ID+":0:") {
		t.Errorf("the trim ate the framing: %q", b.Value)
	}
}

// An image reaches the phone as a photo; another file as a card with the
// link the owner opens signed in.
func TestAnAttachmentReachesThePhone(t *testing.T) {
	r := newRig(t, Capabilities{Proactive: true, Images: true})
	r.peer("me", store.PeerPaired, store.ModeNormal)
	row := r.session("s1", "agent", "claude", session.StateWorking)
	before := r.ad.images
	if n := r.b.SendAttachment(r.ctx, row, "chart.png", []byte("png bytes"), "image/png", "coverage", "https://panel.test/api/sessions/s1/attachments/chart.png"); n != 1 {
		t.Fatalf("image sent to %d", n)
	}
	if r.ad.images != before+1 {
		t.Errorf("the image was not sent as a photo: %d → %d", before, r.ad.images)
	}
	if n := r.b.SendAttachment(r.ctx, row, "report.pdf", []byte("%PDF"), "application/pdf", "", "https://panel.test/api/sessions/s1/attachments/report.pdf"); n != 1 {
		t.Fatalf("file sent to %d", n)
	}
	last := r.ad.sent[len(r.ad.sent)-1]
	if last.Card == nil || !strings.Contains(last.Card.Body, "report.pdf") || !strings.Contains(last.Card.Body, "attachments/report.pdf") {
		t.Errorf("the file card: %+v", last.Card)
	}
}

func TestSilenceRuleAndToolMatchApplyToNoticesAndAttachments(t *testing.T) {
	r := newRig(t, Capabilities{Proactive: true, Buttons: true, Images: true})
	r.peer("me", store.PeerPaired, store.ModeNormal)
	r.peer("other", store.PeerPaired, store.ModeNormal)

	claudeRow := r.session("s-claude", "claude-job", "claude", session.StateWorking)
	codexRow := r.session("s-codex", "codex-job", "codex", session.StateWorking)

	// Rule 1 silences tool=claude (To: []); Rule 2 routes tool=codex only to
	// r.ad.kind+":me". Previously Tool was omitted on Notify/SendAttachment and
	// To: [] set Send=false without Silenced=true, causing silenced notices and
	// attachments to broadcast to every paired peer.
	raw, err := json.Marshal(Routes{
		Rules: []Rule{
			{ID: "r1", Name: "silence claude", Enabled: true, Match: Match{Tools: []string{"claude"}}, To: []string{}},
			{ID: "r2", Name: "codex to me", Enabled: true, Match: Match{Tools: []string{"codex"}}, To: []string{r.ad.kind + ":me"}},
		},
		Default: DefaultRoutes().Default,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := r.db.SetSetting(r.ctx, RoutesKey, string(raw)); err != nil {
		t.Fatal(err)
	}

	if got := r.b.Notify(r.ctx, claudeRow, Notice{Text: "should be silenced"}); got != 0 {
		t.Fatalf("silenced claude Notify delivered to %d peers, want 0", got)
	}
	if got := r.b.SendAttachment(r.ctx, claudeRow, "a.png", []byte("png"), "image/png", "", ""); got != 0 {
		t.Fatalf("silenced claude SendAttachment delivered to %d peers, want 0", got)
	}

	if got := r.b.Notify(r.ctx, codexRow, Notice{Text: "only for me"}); got != 1 {
		t.Fatalf("tool-matched codex Notify delivered to %d peers, want 1", got)
	}
	if got := r.b.SendAttachment(r.ctx, codexRow, "b.png", []byte("png"), "image/png", "", ""); got != 1 {
		t.Fatalf("tool-matched codex SendAttachment delivered to %d peers, want 1", got)
	}
}
