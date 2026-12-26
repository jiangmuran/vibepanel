package chat

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jiangmuran/vibepanel/internal/store"
)

// A session asking to press keys in another session's terminal
// (docs/messages.md, "Typing into another session"), put in front of the
// owner on their phone as well as on every open page. Answered with the
// card's buttons only: a typed "ok" goes to whatever the chat's focus is,
// and a request to type into a terminal is not something to answer by
// accident. An IM without buttons is not sent one, because it could only
// say "go to the panel", which the panel's own notification already says.

// TypingRequest is what a card shows: the exact text, and whether Enter
// follows it.
type TypingRequest struct {
	ID, From, FromTitle, FromProject string
	To, ToTitle, ToProject           string
	Text                             string
	Enter                            bool
	ExpiresAt                        int64
}

// Answers AnswerTyping reports other than a status.
var (
	ErrTypingAnswered = errors.New("chat: answered already")
	ErrTypingGone     = errors.New("chat: no such request")
)

// typingMaxShown bounds the text on a card. A request carries up to 8000
// characters; a card that cut them would show something other than what a
// yes types, so a longer one says so and is answered on the panel.
const typingMaxShown = 1500

// AskToType sends the request to every paired contact on an IM with
// buttons and returns how many got it.
func (b *Bridge) AskToType(ctx context.Context, q TypingRequest) int {
	if b.d.AnswerTyping == nil {
		return 0
	}
	peers, err := b.d.DB.PairedChatPeers(ctx)
	if err != nil {
		return 0
	}
	lang := b.language()
	long := len([]rune(q.Text)) > typingMaxShown
	body := q.Text
	if long {
		body = string([]rune(q.Text)[:typingMaxShown]) + "\n…"
	}
	if q.Enter {
		if body != "" {
			body += "\n"
		}
		body += pick(lang, "↵ 然后按回车", "↵ then presses Enter")
	}
	where := q.ToProject
	if q.FromProject != "" && q.FromProject != q.ToProject {
		where = q.FromProject + " → " + q.ToProject
	}
	card := &Card{
		Title:     fmt.Sprintf(pick(lang, "%s 想往 %s 里打字", "%s wants to type into %s"), q.FromTitle, q.ToTitle),
		Project:   where,
		Glyph:     "⌨️",
		StateText: pick(lang, "在问你", "asks you"),
		Body:      body,
	}
	if long {
		card.Footer = pick(lang, "太长了，没有全部显示，请在面板上回答", "Too long to show here in full; answer on the panel")
	}
	sent := 0
	now := b.d.Now().Unix()
	for _, p := range peers {
		ch, ok := b.channel(p.Channel)
		if !ok || !ch.caps.Buttons {
			continue
		}
		// A mute of the asking session is a mute of what it asks.
		if until, _ := b.d.DB.ChatMutedUntil(ctx, p.Channel, p.PeerID, q.From, now); until > 0 {
			continue
		}
		if !ch.caps.Proactive && p.ContextToken == "" {
			continue
		}
		out := Outbound{Card: card}
		if !long {
			out.Buttons = []Button{
				{Label: pick(lang, "允许一次", "Allow once"), Value: "typing:" + q.ID + ":0:allow"},
				{Label: pick(lang, "30 分钟内都允许", "Allow 30 min"), Value: "typing:" + q.ID + ":0:allow-pair"},
				{Label: pick(lang, "拒绝", "Refuse"), Value: "typing:" + q.ID + ":0:deny", Danger: true},
			}
		}
		ref, err := b.send(ctx, ch, p, out)
		if err != nil {
			continue
		}
		// Recorded against the request's id, so a press is checked against
		// the card it was on (action, MessageRef) like any other.
		_ = b.d.DB.RecordChatOutbound(ctx, store.ChatOutbound{Channel: p.Channel, PeerID: p.PeerID, Ref: ref, SessionID: q.ID, Kind: store.OutboundRequest})
		sent++
	}
	if sent > 0 {
		b.d.Audit(ctx, "chat.typing_asked", fmt.Sprintf("%s into %s → %d contact(s)", q.From, q.To, sent))
	}
	return sent
}

// answerTyping is a pressed button on a typing card.
func (b *Bridge) answerTyping(ctx context.Context, p store.ChatPeer, reqID, answer, lang string) said {
	switch answer {
	case "allow", "allow-pair", "deny":
	default:
		return said{}
	}
	if b.d.AnswerTyping == nil {
		return said{}
	}
	who := strings.TrimSpace(p.Display)
	if who == "" {
		who = p.PeerID
	}
	status, err := b.d.AnswerTyping(ctx, reqID, answer, "chat "+p.Channel+" "+who)
	switch {
	case errors.Is(err, ErrTypingGone):
		return plain(pick(lang, "这个申请已经过期了。", "That request has run out."))
	case errors.Is(err, ErrTypingAnswered):
		return plain(fmt.Sprintf(pick(lang, "这个申请已经处理过了：%s", "That request was already answered: %s"), typingWord(lang, status)))
	case err != nil:
		return plain(pick(lang, "没能处理：", "Could not answer: ") + err.Error())
	}
	return plain("→ " + typingWord(lang, status))
}

func typingWord(lang, status string) string {
	switch status {
	case "done":
		return pick(lang, "已允许，已打进去", "allowed, and typed")
	case "denied":
		return pick(lang, "已拒绝", "refused")
	case "expired":
		return pick(lang, "已过期", "ran out")
	case "failed":
		return pick(lang, "已允许，但没打进去", "allowed, and not typed")
	}
	return status
}
