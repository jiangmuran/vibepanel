# Many machines: VMs, KVM, Proxmox

[fleet.md](fleet.md) runs several panels on one machine. This is the same thing
across many: a rack of KVM guests, a Proxmox cluster, a cloud account with
twenty VMs. Each machine runs `vibepanel host`; one command line on your laptop
or a jump host runs `vibepanel fleet`, which reaches every machine over SSH and
nothing else.

## Choose a shape

| | one VM, several instances | one instance per VM | both |
|---|---|---|---|
| isolation between instances | Unix users on one kernel | a hypervisor | per group |
| for | a team, one person's identities | strangers, customers, untrusted agents | a hosted service with team plans |
| cost per instance | a user and a few hundred MB | a VM | |
| sharing | volumes, home files, AI accounts | AI accounts only, through each VM's own host daemon | |

The rule of thumb is the one in [fleet.md](fleet.md#what-isolates-and-what-does-not):
people who trust each other share a kernel; people who do not, do not.

## A machine image

Whatever makes your VMs — a golden image, a Packer template, a Proxmox
template, cloud-init — needs four things on it:

```sh
apt-get install -y tmux acl nftables git curl          # Debian/Ubuntu; dnf/zypper/pacman alike
curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh \
  | sh -s -- --yes --system --no-enable                 # the binary, no panel for root
```

and, if you want `/proc` to stop showing users each other's processes outside
the panels too (each panel's unit already hides them from what it runs):

```
# /etc/fstab
proc /proc proc defaults,hidepid=invisible 0 0
```

Nothing machine-specific goes into the image. Tokens, ports and passwords are
made on each machine by its first `apply`, so two VMs cloned from one image
share none of them.

## cloud-init: a machine that comes up with its instances

`user-data` for a guest that is a team machine the moment it boots:

```yaml
#cloud-config
packages: [tmux, acl, nftables, git, curl]
write_files:
  - path: /etc/vibepanel/host.toml
    content: |
      domain = "vm3.panel.example.com"
      [volumes.monorepo]
      path = "/srv/vibepanel/volumes/monorepo"
      team = "write"
      [accounts.anthropic-team]
      kind = "anthropic"
      key_file = "/etc/vibepanel/secrets/anthropic-team.key"
  - path: /etc/vibepanel/instances/alice.toml
    content: |
      preset = "team"
      login = "alice"
      memory = "8G"
  - path: /etc/vibepanel/instances/bob.toml
    content: |
      preset = "team"
      login = "bob"
      memory = "8G"
runcmd:
  - curl -fsSL https://raw.githubusercontent.com/jiangmuran/vibepanel/main/install.sh | sh -s -- --yes --system --no-enable
  - vibepanel host init
```

`host init` never overwrites a `host.toml` that is already there, applies every
profile it finds, creates each `login` with a generated password in
`/etc/vibepanel/instances/<name>.password`, and starts everything. Reading the
passwords back is `vibepanel fleet run --host vm3 -- show alice` for the login
and the port, and `ssh root@vm3 cat /etc/vibepanel/instances/alice.password`
for the password.

**The key is not in that user-data, on purpose.** User-data is served by the
cloud's metadata service (169.254.169.254, `fd00:ec2::254` on AWS over IPv6)
to any process on the VM that asks, with no credential, for as long as the VM
exists: an agent in any session could have read the key the key proxy exists
to keep from it. The fleet's firewall refuses every instance's user the
metadata addresses and all of link-local (169.254.0.0/16, `fe80::/10`) —
whatever its egress, `all` included — so an instance cannot ask. Root and any
other user on the machine still can, and a cloud's console keeps user-data
where people with access to the project can read it. So push the key after
boot (`scp`, your secrets manager's agent) into the `key_file` named above, then
`vibepanel host apply`; until it arrives the plan says the key file is missing
and the key proxy answers 503 for that one account rather than refusing to
start. If it has to travel in user-data, delete it from the instance's
metadata after the first boot (and from `/var/lib/cloud/instance/user-data.txt`
on the VM), or use a provider whose metadata service can be turned off after
boot.

### libvirt / virt-install

```sh
virt-install --name vp3 --memory 32768 --vcpus 16 \
  --disk size=200,backing_store=/var/lib/libvirt/images/debian-12-vibepanel.qcow2 \
  --cloud-init user-data=./user-data.yaml \
  --network bridge=br0 --osinfo debian12 --noautoconsole
```

### Proxmox

```sh
qm clone 9000 103 --name vp3 --full
qm set 103 --cicustom "user=local:snippets/vp3-user-data.yaml" --ipconfig0 ip=dhcp
qm resize 103 scsi0 200G && qm start 103
```

A Proxmox LXC container also works as a machine, with two conditions: it must
be privileged or have nesting and `keyctl` on (systemd and nftables run inside
it), and it is a shared kernel with the Proxmox host, so it is "one VM, several
instances" isolation and not "one instance per VM".

## Reaching the instances

Each instance listens on its machine's loopback. Two layouts publish them:

**Each machine terminates its own TLS.** Point `*.vm3.panel.example.com` at vm3,
run Caddy there with `vibepanel host ingress --format caddy`, and Caddy gets the
certificates itself. Simplest, and nothing in front of the VMs can read the
traffic.

**One front door.** A single public address, with an SNI router passing TLS
through to each machine's Caddy untouched. nginx's stream module:

```nginx
stream {
  map $ssl_preread_server_name $vp_backend {
    ~\.vm1\.panel\.example\.com$  10.0.0.11:443;
    ~\.vm2\.panel\.example\.com$  10.0.0.12:443;
    ~\.vm3\.panel\.example\.com$  10.0.0.13:443;
  }
  server { listen 443; ssl_preread on; proxy_pass $vp_backend; }
}
```

Never a path prefix in either layout, for the reasons in
[fleet.md](fleet.md#the-network): one name per instance.

**No publishing at all** is also a layout: leave `domain` out, and people reach
their instance with `ssh -L 18443:127.0.0.1:<port> vm3` or over a VPN.

## The inventory

`vibepanel fleet` reads `fleet.toml` (or `--inventory`, or `$VIBEPANEL_FLEET`)
and, for `push`, a directory per machine beside it. Keep both in git: the
directory is the whole declaration of your fleet, and a pull request is a
change to it that somebody reviews.

```
fleet/
├── fleet.toml
└── hosts/
    ├── vm1/
    │   ├── host.toml
    │   └── instances/
    │       ├── alice.toml
    │       └── bob.toml
    └── vm2/
        └── instances/
            └── carol.toml
```

```toml
# fleet.toml
[[host]]
name = "vm1"
ssh = "root@10.0.0.11"

[[host]]
name = "vm2"
ssh = "deploy@10.0.0.12"
sudo = true                       # sudo -n; give deploy NOPASSWD for /usr/local/bin/vibepanel host *

[[host]]
name = "ct105"                    # anything that runs a command on the machine works
exec = ["pct", "exec", "105", "--"]

[[host]]
name = "lab"
exec = ["lxc", "exec", "lab", "--"]
dir = "hosts/shared-lab"          # default: hosts/<name>
bin = "/usr/local/bin/vibepanel"  # default: vibepanel on PATH
```

SSH runs with `BatchMode=yes`: keys and agents, never a password prompt in the
middle of fifty machines.

## Running the fleet

```sh
vibepanel fleet status                    # every instance on every machine
vibepanel fleet push --dry-run            # check every machine's files there, write nothing
vibepanel fleet push                      # send, check, write, apply
vibepanel fleet push --host vm2           # one machine
vibepanel fleet run -- plan               # any `vibepanel host` command, everywhere
vibepanel fleet run --host vm1 -- restart alice
vibepanel fleet upgrade                   # one machine at a time, one panel at a time
```

```
HOST  INSTANCE  STATE   SESSIONS  WAITING  EGRESS      ADDRESS
vm1   alice     active  6         2        allow-list  https://alice.vm1.panel.example.com
vm1   bob       active  3         0        all         https://bob.vm1.panel.example.com
vm2   carol     active  11        1        none        https://carol.vm2.panel.example.com

3 instances, 20 sessions, 3 waiting for somebody
```

- `push` sends `host.toml` and `instances/*.toml` as a tar; the machine checks
  every profile against the host it will be applied to — a profile naming a
  volume the new host.toml removes is refused there — and writes nothing unless
  all of it is valid. It never removes an instance: a file missing from git is
  not a decision to end somebody's sessions. `fleet run --host vm1 -- rm bob --yes`
  is.
- `upgrade` is serial on purpose. On each machine the panels restart one at a
  time and the first that does not come back puts the old binary back; the
  first machine that fails stops the fleet, and the rest are listed as
  skipped. The sessions never restart at all.
- `status --json` is the thing to feed a monitor: it exits non-zero when a
  machine is unreachable and says why under `unreachable`, and a cron job can
  alert when `waiting` has been above zero on one instance for an hour.
- `push` refuses a machine whose directory is missing or empty rather than
  report it pushed.

## Day two

| | |
|---|---|
| a new person | add `hosts/vm1/instances/dana.toml`, `fleet push --host vm1`, hand over the password |
| someone leaves | delete `hosts/vm1/instances/dana.toml` from git, then `fleet run --host vm1 -- rm dana --yes` (sessions end, home kept); `--purge` when the work is collected. Removing the file alone does nothing on the machine, and removing the instance alone is undone by the next push. |
| a new shared key | add it to `host.toml`, `push`; instances on the team preset may use it at once |
| rotate a key | replace the key file, `fleet run -- apply`: the key proxy reloads, no instance notices |
| a machine is full | `fleet status --json` (or `fleet run -- list`) has memory per instance; move a person by copying their home to another machine and declaring them there |
| a machine is lost | rebuild it from the image and its directory in git; restore the instance homes from backup |

## Backups and moving an instance

An instance is its home directory, `/var/lib/vibepanel/instances/<name>`.
Copy it (stopped: `systemctl stop vibepanel@<name>`) to another machine, declare
the same name there, `apply`, then `chown -R vp-<name>: /var/lib/vibepanel/instances/<name>`
(the user's number differs between machines) and `host restart <name>`. It
comes up with its projects, its sessions' history and its logins. Running sessions do not move; nothing that lives in a
process can.

VM snapshots are the simplest whole-machine backup; the panels are crash-safe
(SQLite in WAL mode), so a snapshot taken while they run restores to a working
state.
