# host-standard

One small security stack for every Debian 13 VM. Design and reasons: `~/dev/dashboard/docs/plan/261228-host-standard.md`.

## A new VM

1. Copy `profiles/example.example.json` to `profiles/NAME.json` (real profiles are not committed) and fill it in. `provider.kind` is `ovh` or `none`.
2. Optional files, mode 0600, in `~/.config/host-standard/`: `NAME.webhook` (Discord), `NAME.tunnel` (Cloudflare Tunnel token). Rerun `apply` after adding one. The tunnel must be remotely managed (made in the dashboard, or `cf tunnels create --config-source cloudflare`): one from `cloudflared tunnel create` connects but answers every visitor with 503.
3. Run, in order:

```bash
host-standard NAME passphrase        # copy it to a password manager on another device
host-standard NAME reinstall --yes   # OVH only, destroys the VM
host-standard NAME apply
host-standard NAME join              # open the printed Tailscale link
host-standard NAME console --test    # logs in and out on the provider's web console by typing (it cannot paste)
host-standard NAME lock              # refuses without tailnet SSH, sudo and console proof
host-standard NAME reboot
host-standard NAME verify
host-standard NAME smoke
ssh NAME true                        # once, with a key from `admin_keys`: `finish` refuses without this login
host-standard NAME finish            # remove the temporary install key
```

An app: copy `/etc/host-standard/examples/APP.container` on the VM and follow its first lines.

## Working on a host as an agent

No prompt anywhere: the profile's `admin_keys` include a key without a passphrase (`~/.ssh/ovh_vps_agent` for `ovh-vps`).

```bash
ssh NAME 'command'                   # as the admin user
host-standard NAME run 'command'     # as root; the sudo passphrase comes from ~/.config/host-standard/
```

Do not add NOPASSWD on the VM: `verify` fails on it, and a leaked key alone would then be root. The price of this setup: whoever can read this PC's home folder has the VM. To take the key back, remove it from `admin_keys` and run `apply`.

## The gate: a phone approves root

With `agent_key` and `approver_keys`, `page`, or both in the profile, `apply` adds two accounts whose keys can run one program each (`guest/files/host-gate`; the VM enforces it, not this PC):

| Key | Can do |
| --- | --- |
| `agent` (this PC, no prompt) | `host-standard NAME gate status`, `logs APP`, `restart APP`, `deploy APP IMAGE@sha256:…`, `rollback APP`, `propose TITLE <script`, `result ID` |
| `approver` (the owner's phone) | `ssh approver@HOST`: reads each proposed script and types its code to run it once as root. `ssh approver@HOST stop` shuts the agent and the page out, `start` lets them back in; `passkey` prints a one-time code for the page |

`page` (`{"host": "NAME.TAILNET.ts.net", "phone": ["the phone's tailnet addresses, IPv4 and IPv6"]}`) adds the approval page:

- The VM serves it itself (`guest/files/host-approve`, through `tailscale serve`), because a page from the PC could show one script and get another one signed. Only the phone's addresses may open it; the PC gets 403.
- The process behind it has no rights. A script runs when `host-gate web` has checked a WebAuthn signature: this question, this page, a fingerprint, the enrolled key.
- Set the key once: `host-standard NAME passkey` (while the PC still has root) or `ssh approver@HOST passkey`, then enter the code on the page within 10 minutes. A key that syncs to other devices is refused.
- `gate propose` also leaves a note under `~/.local/state/host-standard/waiting/`, which the dashboard shows with a link to the page.

Rules for both ways:

- `images.APP` names the only place `deploy APP` may pull from.
- A proposed script is plain ASCII, at most 8 KB, and expires after 30 minutes.
- `apply`, `run` and `verify` need root from this PC: `host-standard NAME maintain` proposes a script that opens it for 30 minutes.
- The gate protects nothing while a key in `admin_keys` and the passphrase file are still on this PC. Take them off only after the phone has logged in as the admin user and as `approver`.

## When Tailscale is down

No SSH key opens the host any more: `host-standard NAME console --keys` puts the profile's keys back.

From this PC, `host-standard NAME console` types the login and prints the console link to carry on in. From any other device, open the provider's web console and type it by hand: the user name alone (`debian`, not `debian@…`), then the passphrase with its dashes. Nothing else is needed: no SSH key, no Tailscale.

## Tests

`tests/vm.py` runs the whole path in a clean QEMU VM, the approval page in a real Chrome included (needs KVM, xorriso, bun, google-chrome-stable, and the Debian 13 genericcloud image in `~/.cache/host-standard/`). `--keep` leaves the VM up.
