package fleet

import (
	"fmt"
	"sort"
	"strings"
)

// Line is one sentence about one resource, in both languages.
//
// The panel shows these and nothing else: it receives the words, not a
// structure it would have to learn to phrase, so a mode added here is on the
// settings page the day it is added, in both languages, or the build fails.
type Line struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	Mode string `json:"mode"`
	EN   string `json:"en"`
	ZH   string `json:"zh"`
}

// Describe says what an instance has, in the order a person asks about it:
// which AI it can use, what it can see, where it can go, how big it may get.
//
// all includes the private lines. The operator wants those (`host show`: "is
// bob really cut off from datasets?"); the instance's owner does not, and
// should not be handed the names of everything else on the machine.
func Describe(d *Desired, h *Host, all bool) []Line {
	var out []Line
	add := func(kind Kind, name string, mode string, en, zh string) {
		out = append(out, Line{Kind: string(kind), Name: name, Mode: mode, EN: en, ZH: zh})
	}
	for _, n := range sortedKeys(d.Accounts) {
		m := d.Accounts[n]
		if m == Private && !all {
			continue
		}
		en, zh := accountWords(n, h.Accounts[n].Kind, m)
		add(KindAccount, n, string(m), en, zh)
	}
	for _, n := range sortedKeys(d.Volumes) {
		m := d.Volumes[n]
		if m == Private && !all {
			continue
		}
		en, zh := volumeWords(n, m)
		add(KindVolume, n, string(m), en, zh)
	}
	for _, rel := range sortedKeys(d.Home) {
		m := d.Home[rel]
		if m == Private && !all {
			continue
		}
		en, zh := homeWords(rel, m)
		add(KindHome, rel, string(m), en, zh)
	}
	en, zh := egressWords(d.Egress, d.Allow, hasUse(d))
	add(KindEgress, "", d.Egress, en, zh)
	en, zh = ingressWords(d.Ingress, d.Name, h.Domain)
	add(KindIngress, "", d.Ingress, en, zh)
	if d.MemoryMax > 0 {
		add(KindLimit, "memory", humanBytes(d.MemoryMax),
			fmt.Sprintf("Sessions may use at most %s of memory between them.", humanBytes(d.MemoryMax)),
			fmt.Sprintf("所有会话加起来最多用 %s 内存。", humanBytes(d.MemoryMax)))
	}
	if d.CPUQuota > 0 {
		add(KindLimit, "cpu", fmt.Sprintf("%d%%", d.CPUQuota),
			fmt.Sprintf("Sessions may use at most %s CPUs between them.", cpus(d.CPUQuota)),
			fmt.Sprintf("所有会话加起来最多用 %s 个 CPU。", cpus(d.CPUQuota)))
	}
	return out
}

func hasUse(d *Desired) bool {
	for _, m := range d.Accounts {
		if m == Use {
			return true
		}
	}
	return false
}

func accountWords(name, kind string, m Mode) (string, string) {
	switch m {
	case Use:
		return fmt.Sprintf("Can use the %s account %s. Requests go through this machine's key proxy; the key itself is never given to this instance.", providerName(kind), name),
			fmt.Sprintf("可以使用 %s 账号 %s。请求经过本机的密钥代理，密钥本身从不交给这个实例。", providerName(kind), name)
	case Private:
		return fmt.Sprintf("Cannot use the account %s.", name),
			fmt.Sprintf("不能使用账号 %s。", name)
	}
	return "", ""
}

func providerName(kind string) string {
	switch kind {
	case "anthropic":
		return "Anthropic"
	case "openai":
		return "OpenAI-compatible"
	}
	return kind
}

func volumeWords(name string, m Mode) (string, string) {
	switch m {
	case Read:
		return fmt.Sprintf("Can read the shared directory %s at ~/volumes/%s, and cannot change it. What the instances that can write it put there -- a repository's hooks included -- runs as this instance when used here.", name, name),
			fmt.Sprintf("可以读取共享目录 %s（在 ~/volumes/%s），不能修改。能写它的实例放进去的东西（包括仓库里的钩子），在这里用到时以本实例的身份运行。", name, name)
	case Write:
		return fmt.Sprintf("Can read and change the shared directory %s at ~/volumes/%s. Every instance that shares it sees the change, and code put there runs as whoever uses it: share it for writing only between instances that trust each other.", name, name),
			fmt.Sprintf("可以读写共享目录 %s（在 ~/volumes/%s）。改动对每个共享它的实例都可见，放进去的代码以使用者的身份运行：只在互相信任的实例之间共享写权限。", name, name)
	case Private:
		return fmt.Sprintf("Cannot see the directory %s.", name),
			fmt.Sprintf("看不到目录 %s。", name)
	}
	return "", ""
}

func homeWords(rel string, m Mode) (string, string) {
	switch m {
	case Read:
		return fmt.Sprintf("~/%s is this machine's copy, read-only, and follows its changes.", rel),
			fmt.Sprintf("~/%s 是本机的那一份，只读，本机改了这里跟着变。", rel)
	case Seed:
		return fmt.Sprintf("~/%s was copied from this machine when this instance first got it, and is this instance's own now.", rel),
			fmt.Sprintf("~/%s 是这个实例第一次拿到时从本机复制的，之后就归这个实例自己。", rel)
	case Private:
		return fmt.Sprintf("~/%s is not shared.", rel),
			fmt.Sprintf("~/%s 不共享。", rel)
	}
	return "", ""
}

func egressWords(mode string, allow []Allow, ai bool) (string, string) {
	switch {
	case mode == EgressAll:
		return "Can reach any address on the internet.", "可以访问互联网上的任何地址。"
	case mode == EgressNone:
		if ai {
			return "Cannot reach the internet. The AI accounts above still work, through this machine.",
				"不能访问互联网。上面的 AI 账号照常可用，走的是本机。"
		}
		return "Cannot reach the internet.", "不能访问互联网。"
	case mode == EgressAllowList:
		raw := make([]string, len(allow))
		for i, a := range allow {
			raw[i] = a.Raw
		}
		list := strings.Join(raw, ", ")
		if list == "" {
			return "Can reach nothing on the internet except through this machine's AI accounts.",
				"除了经由本机的 AI 账号，访问不了互联网上的任何东西。"
		}
		return fmt.Sprintf("Can reach only %s, through this machine's proxy (HTTPS_PROXY is set in every session).", list),
			fmt.Sprintf("只能访问 %s，经过本机的代理（每个会话里都设好了 HTTPS_PROXY）。", list)
	case strings.HasPrefix(mode, egressVia):
		exit := strings.TrimPrefix(mode, egressVia)
		return fmt.Sprintf("Reaches the internet through the exit %s rather than this machine's own address.", exit),
			fmt.Sprintf("经出口 %s 访问互联网，而不是本机自己的地址。", exit)
	}
	return "", ""
}

func ingressWords(mode, name, domain string) (string, string) {
	switch mode {
	case IngressSubdomain:
		return fmt.Sprintf("Published at https://%s.%s.", name, domain),
			fmt.Sprintf("公开在 https://%s.%s。", name, domain)
	case IngressNone:
		return "Not published. Reached from this machine only (an SSH tunnel, a VPN).",
			"不公开，只能从本机访问（SSH 隧道、VPN）。"
	}
	return "", ""
}

func humanBytes(n uint64) string {
	for _, u := range []struct {
		s string
		v uint64
	}{{"T", 1 << 40}, {"G", 1 << 30}, {"M", 1 << 20}} {
		if n >= u.v && n%u.v == 0 {
			return fmt.Sprintf("%d%sB", n/u.v, u.s)
		}
	}
	return fmt.Sprintf("%.1fGB", float64(n)/(1<<30))
}

func cpus(pct int) string {
	if pct%100 == 0 {
		return fmt.Sprint(pct / 100)
	}
	return fmt.Sprintf("%.1f", float64(pct)/100)
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
