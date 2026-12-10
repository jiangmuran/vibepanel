package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/jiangmuran/vibepanel/internal/fleet"
)

// `vibepanel host setup` asks what `host init`, host.toml and `host add`
// otherwise make a person look up: what this machine has to share, and who
// gets a panel. It writes nothing until the last question, which shows what
// it is about to do; then it does exactly what those commands would, through
// them, so there is one way a machine gets set up and setup is a way of
// filling it in.
//
// Every answer is checked as it is given, with the same checks the files get
// (ParseHost, Resolve), so a typo is asked again on the spot rather than
// reported by apply after the rest has been typed.
//
// It is for a person at a terminal. Scripts, cloud-init and `fleet push` use
// the files and `host add`, which say the same things without asking.

var errSetupEOF = errors.New("no more answers (input ended); nothing was written")

type asker struct {
	in   *bufio.Reader
	out  io.Writer
	l    string
	term bool
}

func (a *asker) say(en, zh string, v ...any) {
	fmt.Fprintf(a.out, pick(a.l, en, zh)+"\n", v...)
}

func (a *asker) line(prompt string) (string, error) {
	fmt.Fprint(a.out, prompt)
	s, err := a.in.ReadString('\n')
	if err != nil && (s == "" || !errors.Is(err, io.EOF)) {
		fmt.Fprintln(a.out)
		return "", errSetupEOF
	}
	if !a.term {
		// Piped answers are not echoed by a terminal; show them, so a
		// transcript reads as the conversation it was.
		fmt.Fprintln(a.out, strings.TrimRight(s, "\r\n"))
	}
	return strings.TrimSpace(s), nil
}

// text asks until check accepts the answer. An empty answer is def.
func (a *asker) text(en, zh, def string, check func(string) error) (string, error) {
	q := pick(a.l, en, zh)
	if def != "" {
		q += " [" + def + "]"
	}
	for {
		s, err := a.line(q + " ")
		if err != nil {
			return "", err
		}
		if s == "" {
			s = def
		}
		if check == nil {
			return s, nil
		}
		if err := check(s); err != nil {
			a.say("  %v", "  %v", err)
			continue
		}
		return s, nil
	}
}

func (a *asker) yes(en, zh string, def bool) (bool, error) {
	d := "Y/n"
	if !def {
		d = "y/N"
	}
	for {
		s, err := a.line(pick(a.l, en, zh) + " [" + d + "] ")
		if err != nil {
			return false, err
		}
		switch strings.ToLower(s) {
		case "":
			return def, nil
		case "y", "yes", "是", "好":
			return true, nil
		case "n", "no", "否", "不":
			return false, nil
		}
		a.say("  answer y or n", "  请回答 y 或 n")
	}
}

// choice is one numbered option. key is what is written to a file, and is
// shown beside its words so the files read familiar later; meta marks an
// option that is not a value ("done", "skip"), which shows only its words.
type choice struct {
	key, en, zh string
	meta        bool
}

// choose shows a numbered list and takes a number or a key.
func (a *asker) choose(en, zh string, opts []choice, def string) (string, error) {
	fmt.Fprintln(a.out, pick(a.l, en, zh))
	defN := ""
	for i, o := range opts {
		if o.meta {
			fmt.Fprintf(a.out, "  %d) %s\n", i+1, pick(a.l, o.en, o.zh))
		} else {
			fmt.Fprintf(a.out, "  %d) %-11s %s\n", i+1, o.key, pick(a.l, o.en, o.zh))
		}
		if o.key == def {
			defN = fmt.Sprint(i + 1)
		}
	}
	for {
		s, err := a.line(fmt.Sprintf("> [%s] ", defN))
		if err != nil {
			return "", err
		}
		if s == "" {
			s = defN
		}
		for i, o := range opts {
			if s == fmt.Sprint(i+1) || s == o.key {
				return o.key, nil
			}
		}
		a.say("  a number from 1 to %d", "  请输入 1 到 %d 之间的数字", len(opts))
	}
}

// secret reads a line with the terminal's echo off. Through stty, as
// promptPassword does, and from the same reader as every other answer: a
// second reader on stdin would miss what this one has buffered.
func (a *asker) secret(en, zh string) (string, error) {
	if a.term {
		off := exec.Command("stty", "-echo")
		off.Stdin = os.Stdin
		if off.Run() == nil {
			defer func() {
				on := exec.Command("stty", "echo")
				on.Stdin = os.Stdin
				_ = on.Run()
				fmt.Fprintln(a.out)
			}()
		} else {
			a.say("(could not turn off echo; what you type will be visible)", "（没法关闭回显，输入的内容会显示出来）")
		}
	}
	fmt.Fprint(a.out, pick(a.l, en, zh)+" ")
	s, err := a.in.ReadString('\n')
	if err != nil && s == "" {
		return "", errSetupEOF
	}
	if !a.term {
		fmt.Fprintln(a.out, "(hidden)")
	}
	return strings.TrimSpace(s), nil
}

// mkdir is a directory setup makes for a volume. In the home of whoever ran
// sudo it is theirs, and every directory made on the way: made by root, the
// person who asked for their own project directory could not open it.
type mkdir struct {
	path     string
	uid, gid int // -1: root's
}

// sudoUser is the account that ran `sudo vibepanel host setup`.
func sudoUser() (*user.User, bool) {
	name := os.Getenv("SUDO_USER")
	if name == "" || name == "root" {
		return nil, false
	}
	u, err := user.Lookup(name)
	return u, err == nil
}

// setupPlan is everything setup was told, done only after the last question.
type setupPlan struct {
	raw      []byte // host.toml as it will be
	changed  bool   // whether raw differs from the file
	secrets  map[string]string
	mkdirs   []mkdir
	copies   [][2]string // from, to
	profiles map[string]string
	order    []string // profile names, in the order they were asked
	summary  []string
}

func hostSetup(args []string) error {
	fs := flag.NewFlagSet("vibepanel host setup", flag.ContinueOnError)
	lang := fs.String("lang", "", "en or zh")
	if err := fs.Parse(args); err != nil {
		return err
	}
	a := &asker{in: bufio.NewReader(os.Stdin), out: os.Stdout, l: hostLang(*lang), term: isTerminal(os.Stdin)}
	p := fleet.DefaultPaths()

	a.say("This sets up several panels on this machine, each with its own user, sessions and agent settings.\n"+
		"Nothing is shared between them unless you say so below. Nothing is written until the last question.\n",
		"这会在这台机器上建几个面板，每个都有自己的用户、会话和 agent 配置。\n"+
			"除非你在下面说要共享，它们之间什么都不共享。最后一个问题之前不会写任何东西。\n")

	if err := setupPrerequisites(a); err != nil {
		return err
	}

	raw, err := os.ReadFile(p.HostFile())
	existed := err == nil
	if errors.Is(err, os.ErrNotExist) {
		raw = []byte(hostTemplate)
	} else if err != nil {
		return err
	}
	h, err := fleet.ParseHost(raw)
	if err != nil {
		return fmt.Errorf("%s: %w; fix it first, then run setup again", p.HostFile(), err)
	}
	have, _ := fleet.ListProfiles(p)
	if existed {
		setupDescribe(a, h, have)
	}
	// A machine without host.toml gets init's commented one, with the
	// answers in it.
	sp := &setupPlan{raw: raw, changed: !existed, secrets: map[string]string{}, profiles: map[string]string{}}
	// edit applies a change to host.toml if the result still parses, and
	// says why not otherwise. In place, so every step's h sees the steps
	// before it: a second account called "anthropic" is refused as taken.
	edit := func(next []byte) error {
		nh, err := fleet.ParseHost(next)
		if err != nil {
			return err
		}
		sp.raw, sp.changed, *h = next, true, *nh
		return nil
	}

	if err := setupDomain(a, h, edit, sp); err != nil {
		return err
	}
	if err := setupAccounts(a, p, h, edit, sp); err != nil {
		return err
	}
	if err := setupVolumes(a, h, edit, sp); err != nil {
		return err
	}
	if err := setupHome(a, h, edit, sp); err != nil {
		return err
	}
	if err := setupInstances(a, p, h, have, sp); err != nil {
		return err
	}

	if !sp.changed && len(sp.profiles) == 0 && existed {
		a.say("\nNothing to change.", "\n没有要改的。")
		return nil
	}
	// What every panel will have, said before it is done: a home file or an
	// account added for the team reaches the panels already here too, and
	// setup used to change them without a word.
	if orig, err := fleet.ParseHost(raw); err == nil {
		sp.summary = append(sp.summary, panelChanges(a.l, p, orig, h, have, sp)...)
	}
	a.say("\nAbout to:", "\n接下来会：")
	if !existed {
		a.say("  · prepare this machine (vibepanel host init): directories, units, the host daemon",
			"  · 准备这台机器（vibepanel host init）：目录、单元、主机守护进程")
	}
	for _, s := range sp.summary {
		fmt.Fprintln(a.out, "  · "+s)
	}
	ok, err := a.yes("Go ahead?", "开始？", true)
	if err != nil {
		return err
	}
	if !ok {
		a.say("Nothing was written.", "什么都没写。")
		return nil
	}
	if err := setupWrite(p, sp); err != nil {
		return err
	}
	fmt.Fprintln(a.out)
	if err := hostApply([]string{"--lang=" + a.l}, false); err != nil {
		return err
	}
	if len(sp.order) > 0 {
		printSignIn(a.l, sp.order, a.term)
	}
	a.say("\nTo change anything later: run setup again, or edit %s and %s, then `vibepanel host plan` and `vibepanel host apply`.",
		"\n以后要改：再运行一次 setup，或者编辑 %s 和 %s，然后 `vibepanel host plan`、`vibepanel host apply`。",
		p.HostFile(), p.InstancesDir()+"/<name>.toml")
	return nil
}

// setupPrerequisites finds the programs instances need and offers to install
// the missing ones with the machine's package manager.
func setupPrerequisites(a *asker) error {
	need := []struct{ bin, pkg string }{
		{"systemctl", ""}, {"tmux", "tmux"}, {"setfacl", "acl"}, {"nft", "nftables"}, {"git", "git"}, {"useradd", ""},
	}
	var missing, pkgs []string
	for _, n := range need {
		if _, err := exec.LookPath(n.bin); err != nil {
			missing = append(missing, n.bin)
			if n.pkg != "" {
				pkgs = append(pkgs, n.pkg)
			}
		}
	}
	if len(missing) == 0 {
		return nil
	}
	a.say("Missing here: %s.", "这台机器缺少：%s。", strings.Join(missing, ", "))
	if len(pkgs) < len(missing) {
		return errors.New(pick(a.l, "systemd and useradd cannot be installed from here: instances are system units and Unix users",
			"systemd 和 useradd 没法在这里装：每个实例都是一个系统单元和一个 Unix 用户"))
	}
	install := packageInstall(pkgs)
	if install == nil {
		return fmt.Errorf(pick(a.l, "install %s with this machine's package manager, then run setup again",
			"用这台机器的包管理器装上 %s，然后再运行 setup"), strings.Join(pkgs, " "))
	}
	ok, err := a.yes("Install them now ("+strings.Join(install, " ")+")?", "现在安装吗（"+strings.Join(install, " ")+"）？", true)
	if err != nil || !ok {
		if err == nil {
			err = errors.New(pick(a.l, "they are needed; nothing was written", "这些是必需的；什么都没写"))
		}
		return err
	}
	cmd := exec.Command(install[0], install[1:]...)
	// Never a question from the package manager in the middle of this one's:
	// it would read the answers meant for setup.
	cmd.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive")
	cmd.Stdout, cmd.Stderr = a.out, os.Stderr
	return cmd.Run()
}

func packageInstall(pkgs []string) []string {
	for _, pm := range [][]string{
		{"apt-get", "install", "-y", "-q"}, {"dnf", "install", "-y", "-q"}, {"yum", "install", "-y", "-q"},
		{"zypper", "--non-interactive", "install"}, {"pacman", "-S", "--noconfirm"}, {"apk", "add"},
	} {
		if _, err := exec.LookPath(pm[0]); err == nil {
			return append(pm, pkgs...)
		}
	}
	return nil
}

func setupDescribe(a *asker, h *fleet.Host, have []string) {
	a.say("This machine already has:", "这台机器已经有：")
	list := func(en, zh string, names []string) {
		if len(names) > 0 {
			a.say("  %s: %s", "  %s：%s", pick(a.l, en, zh), strings.Join(names, ", "))
		}
	}
	list("AI accounts", "AI 账号", sortedKeys(h.Accounts))
	list("shared directories", "共享目录", sortedKeys(h.Volumes))
	list("shared home files", "共享的家目录文件", sortedKeys(h.Home))
	list("panels", "面板", have)
	if h.Domain != "" {
		a.say("  domain: %s", "  域名：%s", h.Domain)
	}
	fmt.Fprintln(a.out)
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func setupDomain(a *asker, h *fleet.Host, edit func([]byte) error, sp *setupPlan) error {
	if h.Domain != "" {
		return nil
	}
	d, err := a.text("Will people reach the panels by a domain name, as <name>.<domain>? It sets their addresses, and `vibepanel host ingress` writes the reverse proxy for them. Leave empty to reach them over SSH or a VPN:",
		"大家会用域名访问面板吗（<名字>.<域名>）？它决定面板的地址，`vibepanel host ingress` 会据此生成反向代理配置。留空则通过 SSH 或 VPN 访问：", "", func(s string) error {
			if s == "" {
				return nil
			}
			if strings.Contains(s, "/") || strings.Contains(s, ":") {
				return errors.New(pick(a.l, "the name only, like panel.example.com: no https:// and no port",
					"只填域名，比如 panel.example.com：不要 https://，也不要端口"))
			}
			_, err := fleet.ParseHost(fleet.SetDomain(sp.raw, strings.ToLower(s)))
			return err
		})
	if err != nil || d == "" {
		return err
	}
	d = strings.ToLower(d)
	sp.summary = append(sp.summary, pick(a.l, "publish panels at <name>."+d, "面板发布在 <名字>."+d))
	return edit(fleet.SetDomain(sp.raw, d))
}

func setupAccounts(a *asker, p fleet.Paths, h *fleet.Host, edit func([]byte) error, sp *setupPlan) error {
	for {
		kind, err := a.choose("\nShare an AI account? The key stays on this machine; panels are given a proxy that adds it, never the key.",
			"\n要共享 AI 账号吗？密钥留在这台机器上；面板拿到的是一个代填密钥的代理，拿不到密钥本身。",
			[]choice{
				{"anthropic", "Claude Code and anything else that speaks Anthropic's API", "Claude Code 和其他走 Anthropic API 的工具", false},
				{"openai", "Codex and anything else that speaks OpenAI's API", "Codex 和其他走 OpenAI API 的工具", false},
				{"done", "no more accounts", "不再添加", true},
			}, "done")
		if err != nil {
			return err
		}
		if kind == "done" {
			return nil
		}
		def := kind
		for i := 2; h.Accounts[def].Kind != ""; i++ {
			def = fmt.Sprintf("%s-%d", kind, i)
		}
		name, err := a.text("Its name (how profiles refer to it):", "给它起个名字（实例声明里用这个名字引用它）：", def, func(s string) error {
			if !fleet.ValidName(s) {
				return errors.New(pick(a.l, "a-z, 0-9 and -, starting with a letter", "只能用 a-z、0-9 和 -，以字母开头"))
			}
			if _, ok := h.Accounts[s]; ok {
				return errors.New(pick(a.l, "there is one with that name already", "已经有同名的账号"))
			}
			return nil
		})
		if err != nil {
			return err
		}
		keyFile := filepath.Join(p.Etc, "secrets", name+".key")
		key, err := a.secret("The API key (typing is hidden; leave empty to use a key file already on this machine):",
			"API 密钥（输入不显示；留空则使用这台机器上已有的密钥文件）：")
		if err != nil {
			return err
		}
		if key == "" {
			keyFile, err = a.text("Path of a file holding the key (empty to skip this account):", "存有密钥的文件路径（留空则跳过这个账号）：", "", func(s string) error {
				if s == "" {
					return nil
				}
				fi, err := os.Stat(s)
				if err != nil {
					return err
				}
				if !fi.Mode().IsRegular() || fi.Size() == 0 {
					return errors.New(pick(a.l, "not a file with a key in it", "这不是一个存着密钥的文件"))
				}
				return nil
			})
			if err != nil {
				return err
			}
			if keyFile == "" {
				continue
			}
		}
		base, err := a.text("A relay or gateway URL instead of the provider's own (empty for the provider's):",
			"如果要走中转或网关，填它的地址（留空则直连官方）：", "", nil)
		if err != nil {
			return err
		}
		next := fleet.AddTable(sp.raw, "accounts", name, [][2]string{{"kind", kind}, {"key_file", keyFile}, {"base_url", base}})
		if err := edit(next); err != nil {
			a.say("  not added: %v", "  没有添加：%v", err)
			continue
		}
		if key != "" {
			sp.secrets[keyFile] = key
			sp.summary = append(sp.summary, pick(a.l, "share the "+kind+" account "+name+" (key written to "+keyFile+": root and the key proxy read it, no panel does)",
				"共享 "+kind+" 账号 "+name+"（密钥写到 "+keyFile+"：只有 root 和密钥代理能读，面板读不到）"))
		} else {
			sp.summary = append(sp.summary, pick(a.l, "share the "+kind+" account "+name+" (key in "+keyFile+", which the key proxy is given read access to)",
				"共享 "+kind+" 账号 "+name+"（密钥在 "+keyFile+"，会让密钥代理能读它）"))
		}
	}
}

var unsafeName = regexp.MustCompile(`[^a-z0-9-]+`)

func setupVolumes(a *asker, h *fleet.Host, edit func([]byte) error, sp *setupPlan) error {
	for {
		path, err := a.text("\nShare a directory between panels (a repository, datasets)? Its full path, or empty for none:",
			"\n要在面板之间共享目录吗（代码仓库、数据集）？填完整路径，留空则不共享：", "", func(s string) error {
				if s == "" {
					return nil
				}
				if !filepath.IsAbs(s) {
					return errors.New(pick(a.l, "a full path, starting with /", "要完整路径，以 / 开头"))
				}
				// The same check host.toml gets, now rather than after
				// its name and mode have been asked.
				if _, err := fleet.ParseHost(fleet.AddTable(sp.raw, "volumes", "x", [][2]string{{"path", filepath.Clean(s)}})); err != nil {
					return errors.New(strings.TrimPrefix(err.Error(), "volume x: "))
				}
				return nil
			})
		if err != nil || path == "" {
			return err
		}
		path = filepath.Clean(path)
		mk := false
		if fi, err := os.Stat(path); err != nil {
			mk, err = a.yes(path+" does not exist. Create it?", path+" 不存在。要创建吗？", true)
			if err != nil {
				return err
			}
			if !mk {
				continue
			}
		} else if !fi.IsDir() {
			a.say("  %s is not a directory; a single file is shared as a home file, below.", "  %s 不是目录；单个文件请在下面作为家目录文件共享。", path)
			continue
		}
		a.say("  Note: other users of this machine lose access to %s (chmod o-rwx); the panels you give it to, and its owner, keep theirs.",
			"  注意：这台机器上的其他用户将无法再访问 %s（chmod o-rwx）；你分给它的面板和它的所有者仍可访问。", path)
		def := strings.Trim(unsafeName.ReplaceAllString(strings.ToLower(filepath.Base(path)), "-"), "-")
		if def == "" || !fleet.ValidName(def) {
			def = "shared"
		}
		name, err := a.text("Its name (panels see it at ~/volumes/<name>):", "给它起个名字（面板里在 ~/volumes/<名字>）：", def, func(s string) error {
			if !fleet.ValidName(s) {
				return errors.New(pick(a.l, "a-z, 0-9 and -, starting with a letter", "只能用 a-z、0-9 和 -，以字母开头"))
			}
			if _, ok := h.Volumes[s]; ok {
				return errors.New(pick(a.l, "there is one with that name already", "已经有同名的目录"))
			}
			return nil
		})
		if err != nil {
			return err
		}
		team, err := a.choose("What may panels with the team preset do there?", "用 team 预设的面板在这里能做什么？", []choice{
			{"read", "read it", "只读", false},
			{"write", "read and change it: code put there runs as whoever uses it, so only between people who trust each other", "读写：放进去的代码会以使用者的身份运行，只适合互相信任的人", false},
		}, "read")
		if err != nil {
			return err
		}
		if err := edit(fleet.AddTable(sp.raw, "volumes", name, [][2]string{{"path", path}, {"team", team}})); err != nil {
			a.say("  not added: %v", "  没有添加：%v", err)
			continue
		}
		if mk {
			m := mkdir{path: path, uid: -1, gid: -1}
			if u, ok := sudoUser(); ok && strings.HasPrefix(path, u.HomeDir+"/") {
				m.uid, _ = strconv.Atoi(u.Uid)
				m.gid, _ = strconv.Atoi(u.Gid)
			}
			sp.mkdirs = append(sp.mkdirs, m)
		}
		sp.summary = append(sp.summary, pick(a.l,
			"share "+path+" as "+name+" ("+team+" for the team preset); other users of this machine lose access to it (chmod o-rwx)",
			"把 "+path+" 作为 "+name+" 共享（team 预设："+team+"）；这台机器上的其他用户将无法访问它（chmod o-rwx）"))
	}
}

// homeCandidates are the files people share most, looked for in the home of
// whoever ran sudo.
var homeCandidates = []struct{ rel, en, zh string }{
	{".gitconfig", "your git name and settings", "git 的名字和设置"},
	{".claude/CLAUDE.md", "Claude Code's instructions for every project", "Claude Code 对所有项目的说明"},
	{".claude/skills", "Claude Code skills", "Claude Code 的 skills"},
	{".codex/AGENTS.md", "Codex's instructions for every project", "Codex 对所有项目的说明"},
	{".ssh/config", "SSH host aliases (not keys)", "SSH 主机别名（不含密钥）"},
}

func setupHome(a *asker, h *fleet.Host, edit func([]byte) error, sp *setupPlan) error {
	u, ok := sudoUser()
	if !ok {
		a.say("\n(Run as `sudo vibepanel host setup` from your own account to be offered your .gitconfig, CLAUDE.md and skills to share.)",
			"\n（从你自己的账号用 `sudo vibepanel host setup` 运行，才会问你要不要共享你的 .gitconfig、CLAUDE.md 和 skills。）")
		return nil
	}
	src := u.HomeDir
	first := true
	for _, c := range homeCandidates {
		from := filepath.Join(src, c.rel)
		if _, err := os.Stat(from); err != nil {
			continue
		}
		if _, ok := h.Home[c.rel]; ok {
			continue
		}
		if first {
			a.say("\nFiles from %s that panels could share. A copy is kept in %s; your own file is not touched.",
				"\n%s 里可以给面板共享的文件。会复制一份到 %s；你自己的文件不会被改动。", src, h.HomeBase)
			first = false
		}
		m, err := a.choose(fmt.Sprintf("~/%s (%s)", c.rel, pick(a.l, c.en, c.zh)), fmt.Sprintf("~/%s（%s）", c.rel, pick(a.l, c.en, c.zh)), []choice{
			{"skip", "do not share it", "不共享", true},
			{"read", "every panel reads one copy, " + filepath.Join(h.HomeBase, c.rel) + ", and sees it when that copy changes; later edits to your own file do not reach them",
				"每个面板读同一份副本 " + filepath.Join(h.HomeBase, c.rel) + "，那份改了大家都能看到；之后改你自己的文件不会同步过去", false},
			{"seed", "each panel gets its own copy, once, and may change it", "每个面板各拿一份副本，只复制一次，可以自己改", false},
		}, "skip")
		if err != nil {
			return err
		}
		if m == "skip" {
			continue
		}
		if err := edit(fleet.AddHome(sp.raw, c.rel, fleet.Mode(m))); err != nil {
			a.say("  not added: %v", "  没有添加：%v", err)
			continue
		}
		to := filepath.Join(h.HomeBase, c.rel)
		if _, err := os.Stat(to); err != nil {
			sp.copies = append(sp.copies, [2]string{from, to})
		}
		sp.summary = append(sp.summary, pick(a.l, "share ~/"+c.rel+" ("+m+"), copied to "+to, "共享 ~/"+c.rel+"（"+m+"），复制到 "+to))
	}
	return nil
}

func setupInstances(a *asker, p fleet.Paths, h *fleet.Host, have []string, sp *setupPlan) error {
	taken := map[string]bool{}
	for _, n := range have {
		taken[n] = true
	}
	for {
		name, err := a.text("\nAdd a panel: its name, like alice (empty when done):", "\n添加一个面板：名字，比如 alice（留空表示结束）：", "", func(s string) error {
			if s == "" {
				return nil
			}
			if !fleet.ValidName(s) {
				return errors.New(pick(a.l, "a-z, 0-9 and -, starting with a letter, at most 29", "只能用 a-z、0-9 和 -，以字母开头，最多 29 个字符"))
			}
			if taken[s] {
				return errors.New(pick(a.l, "there is a panel with that name already", "已经有同名的面板"))
			}
			return nil
		})
		if err != nil || name == "" {
			return err
		}
		preset, err := a.choose("What does it get?", "它能拿到什么？", []choice{
			{fleet.PresetTeam, "what you marked for the team above", "上面标给 team 的那些", false},
			{fleet.PresetIsolated, "nothing shared: someone you do not know", "什么都不共享：给不认识的人", false},
			{fleet.PresetPersonal, "everything, directories writable: another panel of your own", "全部，目录可写：给你自己的另一个面板", false},
		}, fleet.PresetTeam)
		if err != nil {
			return err
		}
		login, err := a.text("The name to sign in with:", "登录用的用户名：", name, func(s string) error {
			return checkProfile(h, name, profileText(h, name, preset, s, "", "", "", ""))
		})
		if err != nil {
			return err
		}
		// "Its AI accounts still work" only when it has one: an isolated
		// panel is given none, and was promised AI it could not reach.
		noneEN, noneZH := "none: no internet, and no AI either (it is given no AI account here)", "完全不能出网，AI 也用不了（这里没有给它 AI 账号）"
		if panelHasAI(h, name, preset, login) {
			noneEN, noneZH = "none (its AI accounts still work, through this machine)", "完全不能出网（AI 账号仍可通过这台机器使用）"
		}
		egress, err := a.choose("Its internet access:", "它的出网权限：", []choice{
			{"all", "anywhere", "不限", false},
			{"allow-list", "only the sites you list", "只能访问你列出的网站", false},
			{"none", noneEN, noneZH, false},
		}, "all")
		if err != nil {
			return err
		}
		allow := ""
		if egress == "allow-list" {
			if allow, err = a.text("The sites, separated by commas:", "网站列表，用逗号分隔：",
				"github.com, *.githubusercontent.com, registry.npmjs.org, pypi.org, files.pythonhosted.org", nil); err != nil {
				return err
			}
		}
		var text string
		if _, err := a.text("Memory cap for its sessions, like 8G or 512M (empty for none):", "它的会话内存上限，比如 8G 或 512M（留空表示不限）：", "", func(s string) error {
			text = profileText(h, name, preset, login, s, "", egress, allow)
			return checkProfile(h, name, text)
		}); err != nil {
			return err
		}
		sp.profiles[name] = text
		sp.order = append(sp.order, name)
		taken[name] = true
		sp.summary = append(sp.summary, pick(a.l, "add the panel "+name+" ("+preset+", internet: "+egress+"), signing in as "+login,
			"添加面板 "+name+"（"+preset+"，出网："+egress+"），登录名 "+login))
	}
}

// panelHasAI is whether a panel with this preset would be given an AI account.
func panelHasAI(h *fleet.Host, name, preset, login string) bool {
	pr, err := fleet.ParseProfile([]byte(profileText(h, name, preset, login, "", "", "", "")))
	if err != nil {
		return false
	}
	d, err := fleet.Resolve(h, name, pr)
	if err != nil {
		return false
	}
	for _, m := range d.Accounts {
		if m == fleet.Use {
			return true
		}
	}
	return false
}

// panelChanges is what each existing panel gains or loses between host.toml
// as it was and as setup will write it, and everything each new panel gets,
// in the sentences the panels' settings pages will show.
func panelChanges(l string, p fleet.Paths, before, after *fleet.Host, have []string, sp *setupPlan) []string {
	var out []string
	key := func(ln fleet.Line) string { return ln.Kind + "\x00" + ln.Name }
	for _, n := range have {
		pr, err := fleet.LoadProfile(p, n)
		if err != nil {
			continue
		}
		d0, err0 := fleet.Resolve(before, n, pr)
		d1, err1 := fleet.Resolve(after, n, pr)
		if err1 != nil {
			out = append(out, pick(l, "the panel "+n+" will no longer resolve: "+err1.Error(), "已有面板 "+n+" 将无法解析："+err1.Error()))
			continue
		}
		if err0 != nil {
			continue
		}
		was := map[string]fleet.Line{}
		for _, ln := range fleet.Describe(d0, before, false) {
			was[key(ln)] = ln
		}
		now := map[string]bool{}
		for _, ln := range fleet.Describe(d1, after, false) {
			now[key(ln)] = true
			if old, ok := was[key(ln)]; !ok || old.Mode != ln.Mode || old.EN != ln.EN {
				out = append(out, pick(l, "the panel "+n+" gets: "+ln.EN, "已有面板 "+n+" 将获得："+ln.ZH))
			}
		}
		for _, ln := range fleet.Describe(d0, before, false) {
			if !now[key(ln)] {
				out = append(out, pick(l, "the panel "+n+" loses: "+ln.EN, "已有面板 "+n+" 将失去："+ln.ZH))
			}
		}
	}
	for _, n := range sp.order {
		pr, err := fleet.ParseProfile([]byte(sp.profiles[n]))
		if err != nil {
			continue
		}
		d, err := fleet.Resolve(after, n, pr)
		if err != nil {
			continue
		}
		for _, ln := range fleet.Describe(d, after, false) {
			out = append(out, pick(l, "the new panel "+n+" gets: "+ln.EN, "新面板 "+n+" 将获得："+ln.ZH))
		}
	}
	return out
}

// setupWrite does what was agreed, in an order where a failure part way
// leaves files a later run or a plain `host apply` finishes from: the
// secrets and directories a host.toml line will name come before the line.
func setupWrite(p fleet.Paths, sp *setupPlan) error {
	for path, key := range sp.secrets {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
		if err := fleet.WriteAtomic(path, []byte(key+"\n"), 0o600); err != nil {
			return err
		}
	}
	for _, d := range sp.mkdirs {
		var made []string
		for p := d.path; p != "/"; p = filepath.Dir(p) {
			if _, err := os.Lstat(p); err == nil {
				break
			}
			made = append(made, p)
		}
		if err := os.MkdirAll(d.path, 0o755); err != nil {
			return err
		}
		if d.uid >= 0 {
			for _, p := range made {
				if err := os.Lchown(p, d.uid, d.gid); err != nil {
					return err
				}
			}
		}
	}
	for _, c := range sp.copies {
		if err := os.MkdirAll(filepath.Dir(c[1]), 0o755); err != nil {
			return err
		}
		// Not -a: the copy is the machine's, owned by root, and the
		// instances' access to it is the ACL apply sets.
		if out, err := exec.Command("cp", "-r", "--", c[0], c[1]).CombinedOutput(); err != nil {
			return fmt.Errorf("copying %s: %v: %s", c[0], err, strings.TrimSpace(string(out)))
		}
	}
	if sp.changed {
		if err := os.MkdirAll(filepath.Dir(p.HostFile()), 0o755); err != nil {
			return err
		}
		if err := fleet.WriteAtomic(p.HostFile(), sp.raw, 0o644); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(p.InstancesDir(), 0o755); err != nil {
		return err
	}
	for _, n := range sp.order {
		if err := fleet.WriteAtomic(p.ProfileFile(n), []byte(sp.profiles[n]), 0o644); err != nil {
			return err
		}
	}
	return nil
}
