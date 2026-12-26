package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestAgentsOffAllTakesBackWhatCanComeBack: the shell's way out when the
// panel will not start. Every switch the panel can take back comes out;
// Claude's tuned keys, which replace values and cannot be put back by the
// panel, are left as they are rather than half-undone.
func TestAgentsOffAllTakesBackWhatCanComeBack(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("VIBEPANEL_DATA_DIR", filepath.Join(t.TempDir(), "data"))
	if err := cmdAgents([]string{"on", "codex/mcp", "claude/state", "claude/tune"}); err != nil {
		t.Fatal(err)
	}
	tuned, _ := os.ReadFile(filepath.Join(home, ".claude", "settings.json"))
	if !strings.Contains(string(tuned), "vibepanel-report.sh") || !strings.Contains(string(tuned), "autoUploadSessions") {
		t.Fatalf("on: %s", tuned)
	}
	if err := cmdAgents([]string{"off", "--all"}); err != nil {
		t.Fatal(err)
	}
	cfg, _ := os.ReadFile(filepath.Join(home, ".codex", "config.toml"))
	after, _ := os.ReadFile(filepath.Join(home, ".claude", "settings.json"))
	if strings.Contains(string(cfg), "mcp_servers") || strings.Contains(string(after), "vibepanel-report.sh") {
		t.Fatalf("off --all left something:\n%s\n%s", cfg, after)
	}
	if !strings.Contains(string(after), "autoUploadSessions") {
		t.Fatalf("the tuned keys were touched by off --all: %s", after)
	}
	if err := cmdAgents([]string{"on", "--all"}); err == nil {
		t.Fatal("on --all wrote everything without anybody reading it")
	}
}
