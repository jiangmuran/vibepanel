package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Typing into another session from inside one: asked, and answered by the
// owner on the panel (internal/httpapi/inputrequests.go). `vibepanel me
// type` is the session's command for it, and `vibepanel session send` run
// from inside a session is the same thing, because that is the command an
// agent reaches for (measured: Codex did, first).

type inputView struct {
	ID        string `json:"id"`
	To        string `json:"to"`
	ToTitle   string `json:"toTitle"`
	Text      string `json:"text"`
	Enter     bool   `json:"enter"`
	ExpiresAt int64  `json:"expiresAt"`
	Status    string `json:"status"`
	Why       string `json:"why"`
}

// askToType is `session send <session> [text…] [--enter]` from inside a
// session, flags already parsed.
func askToType(ctx context.Context, args []string, enter bool) error {
	if len(args) < 1 {
		return errors.New("usage: vibepanel session send <session> [text…] [--enter]   (text from stdin when none is given and no --enter)")
	}
	c, err := openMe()
	if err != nil {
		return err
	}
	text := strings.Join(args[1:], " ")
	// Stdin only when there is nothing else to type: `--enter` alone is a
	// key, and reading a pipe an agent's harness never closes would wait
	// for ever.
	if len(args) == 1 && !enter {
		raw, rerr := io.ReadAll(io.LimitReader(os.Stdin, 64<<10))
		if rerr != nil {
			return rerr
		}
		text = string(raw)
	}
	return c.askToType(ctx, args[0], text, enter, os.Stdout, os.Stderr)
}

// meType is `vibepanel me type <session> [text…] [--enter]`.
func meType(ctx context.Context, c *meClient, args []string) error {
	fs := flag.NewFlagSet("me type", flag.ContinueOnError)
	enter := fs.Bool("enter", false, "press Enter after the text")
	pos, err := parseInterspersed(fs, args)
	if err != nil {
		return err
	}
	if len(pos) < 1 {
		return errors.New(`usage: vibepanel me type <session> ["text"] [--enter]`)
	}
	return c.askToType(ctx, pos[0], strings.Join(pos[1:], " "), *enter, os.Stdout, os.Stderr)
}

func (c *meClient) askToType(ctx context.Context, to, text string, enter bool, out, errOut io.Writer) error {
	var v inputView
	if err := c.do(ctx, http.MethodPost, "/api/me/v1/input", map[string]any{"to": to, "text": text, "enter": enter}, &v); err != nil {
		return err
	}
	if v.Status == "pending" {
		what := fmt.Sprintf("%d byte(s)", len(v.Text))
		if v.Enter {
			what += " and Enter"
		}
		fmt.Fprintf(errOut, "asked the panel's owner to allow typing %s into %q; they see the exact text. Waiting up to %s (Ctrl-C stops waiting; the request stays)...\n",
			what, v.ToTitle, time.Until(time.Unix(v.ExpiresAt, 0)).Round(time.Minute))
	}
	for v.Status == "pending" {
		if err := c.do(ctx, http.MethodGet, "/api/me/v1/input/"+url.PathEscape(v.ID)+"?wait=15", nil, &v); err != nil {
			return err
		}
	}
	return inputOutcome(v, out)
}

func inputOutcome(v inputView, out io.Writer) error {
	switch v.Status {
	case "done":
		fmt.Fprintf(out, "typed into %q\n", v.ToTitle)
		return nil
	case "denied":
		return errors.New("the owner said no; do not ask again for the same thing, write to them with vibepanel me msg send you if it matters")
	case "expired":
		return errors.New("nobody answered in ten minutes; nothing was typed")
	case "failed":
		return fmt.Errorf("allowed, and not typed: %s", v.Why)
	}
	return fmt.Errorf("request %s: %s", v.ID, v.Status)
}
