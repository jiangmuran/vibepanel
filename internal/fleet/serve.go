package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// UsageFile and RefusedFile are what `host usage` reads.
func (p Paths) UsageFile() string   { return filepath.Join(p.UsageDir(), "accounts.json") }
func (p Paths) RefusedFile() string { return filepath.Join(p.UsageDir(), "refused.json") }

// Serve runs the host daemon until ctx ends: the key proxy and the egress
// proxy, both on loopback, both rebuilt from the files on SIGHUP.
func Serve(ctx context.Context, p Paths, log *slog.Logger) error {
	h, err := LoadHost(p)
	if err != nil {
		return err
	}
	pol, err := LoadPolicy(p)
	if err != nil {
		return err
	}
	usage := NewUsage(p.UsageFile())
	broker := &Broker{Usage: usage}
	broker.SetPolicy(pol)
	egress := &Egress{}
	egress.SetPolicy(pol)

	// Loopback only, and named as 127.0.0.1 rather than localhost: an
	// instance's sessions are handed these exact URLs, and a "localhost" that
	// resolves to ::1 first would be a proxy nobody is listening on.
	servers := []*http.Server{
		{Addr: "127.0.0.1:" + strconv.Itoa(h.BrokerPort), Handler: broker, ReadHeaderTimeout: 10 * time.Second},
		{Addr: "127.0.0.1:" + strconv.Itoa(h.ProxyPort), Handler: egress, ReadHeaderTimeout: 10 * time.Second},
	}
	errs := make(chan error, len(servers))
	for _, s := range servers {
		ln, err := net.Listen("tcp", s.Addr)
		if err != nil {
			return err
		}
		go func(s *http.Server, ln net.Listener) { errs <- s.Serve(ln) }(s, ln)
	}
	log.Info("vibepanel host serving", "broker", servers[0].Addr, "egress", servers[1].Addr, "instances", len(pol.byToken))
	for _, sk := range pol.Skipped {
		log.Error("profile skipped; that instance's token is refused until it is fixed", "err", sk)
	}
	for _, ke := range pol.KeyErrors {
		log.Error("key unreadable; that account answers 503 until it can be read", "err", ke)
	}

	hup := make(chan os.Signal, 1)
	signal.Notify(hup, syscall.SIGHUP)
	defer signal.Stop(hup)
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	save := func() {
		if err := usage.Save(p.UsageFile()); err != nil {
			log.Warn("saving usage", "err", err)
		}
		egress.refusedMu.Lock()
		raw, _ := json.MarshalIndent(egress.Refused, "", "  ")
		egress.refusedMu.Unlock()
		_ = WriteAtomic(p.RefusedFile(), raw, 0o644)
	}
	for {
		select {
		case <-ctx.Done():
			save()
			sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			for _, s := range servers {
				_ = s.Shutdown(sctx)
			}
			cancel()
			return nil
		case err := <-errs:
			if !errors.Is(err, http.ErrServerClosed) {
				return err
			}
		case <-hup:
			// A reload that fails keeps the policy that was working: a
			// broken host.toml does not cut every instance off its AI.
			np, err := LoadPolicy(p)
			if err != nil {
				log.Error("reload refused; keeping the previous policy", "err", err)
				continue
			}
			for _, sk := range np.Skipped {
				log.Error("profile skipped; that instance's token is refused until it is fixed", "err", sk)
			}
			for _, ke := range np.KeyErrors {
				log.Error("key unreadable; that account answers 503 until it can be read", "err", ke)
			}
			broker.SetPolicy(np)
			egress.SetPolicy(np)
			log.Info("reloaded", "instances", len(np.byToken))
		case <-tick.C:
			save()
		}
	}
}

// LoadFirewall loads the applied ruleset and the routing rules for exits.
// Root only; it is the host unit's ExecStartPre and ExecReload, so a reboot
// restores the rules before any instance starts.
func LoadFirewall(ctx context.Context, sys System, p Paths) error {
	raw, err := sys.ReadFile(p.RulesetFile())
	if errors.Is(err, os.ErrNotExist) {
		return nil // nothing applied yet
	}
	if err != nil {
		return err
	}
	if _, err := sys.Run(ctx, raw, "nft", "-f", "-"); err != nil {
		return err
	}
	h, err := LoadHost(p)
	if err != nil {
		return err
	}
	for _, name := range sortedKeys(h.Exits) {
		e := h.Exits[name]
		for _, fam := range []string{"-4", "-6"} {
			have, _ := sys.Run(ctx, nil, "ip", fam, "rule", "show")
			want := fmt.Sprintf("fwmark 0x%x lookup %d", e.Mark, e.Table)
			if strings.Contains(have, want) {
				continue
			}
			if _, err := sys.Run(ctx, nil, "ip", fam, "rule", "add", "fwmark", fmt.Sprintf("0x%x", e.Mark),
				"lookup", strconv.Itoa(e.Table), "priority", "1000"); err != nil && fam == "-4" {
				return fmt.Errorf("exit %s: %w", name, err)
			}
		}
	}
	return nil
}
