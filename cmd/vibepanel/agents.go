package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"

	"github.com/jiangmuran/vibepanel/internal/agentkit"
	"github.com/jiangmuran/vibepanel/internal/config"
	"github.com/jiangmuran/vibepanel/internal/hooks"
	"github.com/jiangmuran/vibepanel/internal/store"
)

// cmdAgents is the Agents page from a shell: the same list
// (internal/agentkit), the same switches.
//
// Local, like `hook remove`, not a client of the running panel: the time
// somebody needs it is when the panel will not start or a browser is not
// at hand, and `agents off --all` is the way to take every file the panel
// wrote into an agent's home back out from SSH alone. It opens the
// database only for the one record an integration keeps there (which of
// Claude's tools the panel denied), never tmux.
func cmdAgents(args []string) error {
	verb := "ls"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		verb, args = args[0], args[1:]
	}
	var target []string
	for len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		target, args = append(target, args[0]), args[1:]
	}
	all := false
	rest := args[:0:0]
	for _, a := range args {
		if a == "--all" {
			all = true
			continue
		}
		rest = append(rest, a)
	}
	cfg, err := config.Load(rest, os.Stderr)
	if err != nil {
		return err
	}
	ctx := context.Background()
	env, closeEnv, err := cliAgentEnv(ctx, cfg)
	if err != nil {
		return err
	}
	defer closeEnv()

	switch verb {
	case "ls", "list":
		return agentsList(ctx, env)
	case "on", "off":
		on := verb == "on"
		var picked []agentkit.Integration
		switch {
		case all && !on:
			for _, i := range agentkit.All() {
				if i.Apply != nil && !i.OneWay {
					picked = append(picked, i)
				}
			}
		case all:
			return errors.New("agents on --all is not offered; turn on what you read first")
		case len(target) == 0:
			return errors.New("usage: vibepanel agents on|off <agent>/<kind> ... (off --all takes every one out)")
		default:
			for _, t := range target {
				a, k, _ := strings.Cut(t, "/")
				i, ok := agentkit.Find(a, agentkit.Kind(k))
				if !ok {
					return fmt.Errorf("no integration %q; `vibepanel agents` lists them", t)
				}
				picked = append(picked, i)
			}
		}
		failed := 0
		for _, i := range picked {
			if all && i.Inspect(ctx, env).State == agentkit.Off {
				continue
			}
			st, err := agentkit.Set(ctx, i, env, on)
			if err != nil {
				fmt.Printf("[FAIL] %-16s %v\n", i.ID(), err)
				failed++
				continue
			}
			fmt.Printf("[ok  ] %-16s %s\n", i.ID(), st.State)
		}
		if failed > 0 {
			return fmt.Errorf("%d did not change", failed)
		}
		return nil
	}
	return fmt.Errorf("unknown agents command %q; want ls, on or off", verb)
}

func cliAgentEnv(ctx context.Context, cfg config.Config) (agentkit.Env, func(), error) {
	if err := cfg.EnsureDirs(); err != nil {
		return agentkit.Env{}, nil, err
	}
	script, err := hooks.InstallScript(filepath.Join(cfg.DataDir, "hooks"))
	if err != nil {
		return agentkit.Env{}, nil, err
	}
	db, err := store.Open(ctx, cfg.DBPath())
	if err != nil {
		return agentkit.Env{}, nil, err
	}
	bin, _ := os.Executable()
	bin = strings.TrimSuffix(bin, " (deleted)")
	return agentkit.Env{Script: script, Binary: bin, Store: cliStore{db}}, func() { db.Close() }, nil
}

type cliStore struct{ db *store.DB }

func (s cliStore) Get(ctx context.Context, k string) (string, error) {
	return s.db.GetSetting(ctx, k, "")
}
func (s cliStore) Set(ctx context.Context, k, v string) error { return s.db.SetSetting(ctx, k, v) }

func agentsList(ctx context.Context, env agentkit.Env) error {
	w := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(w, "INTEGRATION\tSTATE\tFILE\tNOTE")
	for _, a := range agentkit.Agents {
		if !a.Detected() {
			continue
		}
		for _, i := range agentkit.For(a.ID) {
			st := i.Inspect(ctx, env)
			file := strings.Join(st.Files, ", ")
			if home, err := os.UserHomeDir(); err == nil {
				file = strings.ReplaceAll(file, home+"/", "~/")
			}
			note := st.Note
			if st.Error != "" {
				note = st.Error
			}
			fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", i.ID(), st.State, file, note)
		}
	}
	return w.Flush()
}
