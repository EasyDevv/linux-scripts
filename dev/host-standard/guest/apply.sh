#!/usr/bin/env bash
# Turns a clean Debian 13 into a hardened app host. Idempotent. Runs as root from the
# uploaded bundle: host.conf (no secrets), secrets/ (0600), files/, keys/.
set -Eeuo pipefail
trap 'echo "apply failed at line $LINENO" >&2' ERR
here=$(dirname "$(readlink -f "$0")")
# shellcheck disable=SC1091
. "$here/host.conf"
. /etc/os-release
[[ $EUID -eq 0 ]] || {
	echo "run as root" >&2
	exit 1
}
[[ $ID == debian && $VERSION_ID == 13 ]] || {
	echo "Debian 13 only, found $ID $VERSION_ID" >&2
	exit 1
}
id "$ADMIN_USER" >/dev/null
[[ -s $here/keys/admin ]] || {
	echo "no admin SSH key in the bundle" >&2
	exit 1
}
step() { printf '== %s\n' "$*"; }
put() { install -D -o root -g root -m "$1" "$2" "$3"; }
# A first boot still owns apt, sudoers and the password lock; let it finish before changing them.
if command -v cloud-init >/dev/null; then cloud-init status --wait >/dev/null 2>&1 || true; fi
echo 'DPkg::Lock::Timeout "300";' >/etc/apt/apt.conf.d/10-host-standard-lock
install -d -m 0755 /etc/host-standard /var/lib/host-standard
[[ -e /var/lib/host-standard/installed ]] || touch /var/lib/host-standard/installed
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

step packages
apt-get update -q
apt-get install -yq --no-install-recommends ca-certificates curl gpg >/dev/null
repo() { # name key-url fingerprint source-line
	local tmp
	tmp=$(mktemp)
	curl -fsSL "$2" -o "$tmp"
	# Exactly one primary key, and it is the pinned one: an extra key in the bundle would be trusted too.
	[[ $(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1=="pub"{p=1} $1=="fpr"&&p{print $10; p=0}') == "$3" ]] ||
		{
			echo "$1: signing key is not the pinned one" >&2
			exit 1
		}
	install -m 0644 "$tmp" "/usr/share/keyrings/$1.gpg"
	rm -f "$tmp"
	echo "deb [signed-by=/usr/share/keyrings/$1.gpg] $4" >"/etc/apt/sources.list.d/$1.list"
}
repo tailscale https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg \
	2596A99EAAB33821893C0A79458CA832957F5868 "https://pkgs.tailscale.com/stable/debian trixie main"
repo cloudflared https://pkg.cloudflare.com/cloudflare-main.gpg \
	CC94B39C77AE7342A68B89628A682D308D4E5E73 "https://pkg.cloudflare.com/cloudflared any main"
apt-get update -q
apt-get -yq -o Dpkg::Options::=--force-confold full-upgrade >/dev/null
apt-get install -yq --no-install-recommends nftables apparmor podman netavark aardvark-dns uidmap crun \
	unattended-upgrades needrestart python3 python3-apt openssh-server sudo systemd-resolved tailscale cloudflared >/dev/null

step accounts
id probe >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/probe --shell /bin/sh probe
id cloudflared >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin cloudflared
hash=$(<"$here/secrets/passphrase.hash")
if [[ -n $hash && $(getent shadow "$ADMIN_USER" | cut -d: -f2) != "$hash" ]]; then
	usermod --password "$hash" "$ADMIN_USER"
	# A console login counts as proof only after this moment.
	touch /var/lib/host-standard/passphrase-set
fi
passwd -S "$ADMIN_USER" | awk '$2!="P"{exit 1}' || {
	echo "$ADMIN_USER has no console passphrase" >&2
	exit 1
}
passwd -l root >/dev/null
gpasswd -d "$ADMIN_USER" adm >/dev/null 2>&1 || true
printf '%s ALL=(ALL:ALL) ALL\nDefaults:%s timestamp_timeout=0\n' "$ADMIN_USER" "$ADMIN_USER" >"$here/sudoers"
visudo -cqf "$here/sudoers"
put 0440 "$here/sudoers" /etc/sudoers.d/90-host-standard
rm -f /etc/sudoers.d/90-cloud-init-users
# cloud-init must not lock the passphrase or give NOPASSWD back on a later boot.
touch /etc/cloud/cloud-init.disabled

step ssh
# An open `maintain` window is this very connection: keep its line, sshd drops it by itself when it expires.
grep '^expiry-time=' "/etc/ssh/authorized_keys.d/$ADMIN_USER" 2>/dev/null >>"$here/keys/admin" || true
put 0644 "$here/keys/admin" "/etc/ssh/authorized_keys.d/$ADMIN_USER"
# The gate needs a way for the owner to approve: a phone's SSH key, the page, or both.
if [[ -s $here/keys/agent && -s $here/gate.json ]]; then
	put 0755 "$here/files/host-gate" /usr/local/sbin/host-gate
	put 0644 "$here/gate.json" /etc/host-standard/gate.json
	install -d -m 0700 /var/lib/host-gate
	{
		echo 'Defaults!/usr/local/sbin/host-gate env_keep += "SSH_ORIGINAL_COMMAND"'
		echo 'agent ALL=(root) NOPASSWD: /usr/local/sbin/host-gate agent'
		echo 'approver ALL=(root) NOPASSWD: /usr/local/sbin/host-gate approve'
	} >"$here/gate.sudoers"
	visudo -cqf "$here/gate.sudoers"
	put 0440 "$here/gate.sudoers" /etc/sudoers.d/91-host-gate
	for user in agent approver; do
		id $user >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/$user --shell /bin/sh $user
		if [[ -s $here/keys/$user ]]; then
			put 0644 "$here/keys/$user" /etc/ssh/authorized_keys.d/$user
		else
			rm -f /etc/ssh/authorized_keys.d/$user
		fi
	done
else
	rm -f /etc/ssh/authorized_keys.d/agent /etc/ssh/authorized_keys.d/approver /etc/sudoers.d/91-host-gate /etc/host-standard/gate.json
fi
if [[ -s $here/keys/probe ]]; then put 0644 "$here/keys/probe" /etc/ssh/authorized_keys.d/probe; fi
# sshd keeps the first value it reads, so this file sorts before 50-cloud-init.conf.
sed "s/@ADMIN@/$ADMIN_USER/" "$here/files/sshd.conf" >"$here/sshd.conf"
put 0600 "$here/sshd.conf" /etc/ssh/sshd_config.d/00-host-standard.conf
sshd -t
systemctl reload ssh

step kernel
put 0644 "$here/files/sysctl.conf" /etc/sysctl.d/99-host-standard.conf
sysctl -q --system >/dev/null
put 0644 "$here/files/journald.conf" /etc/systemd/journald.conf.d/host-standard.conf
systemctl restart systemd-journald
put 0644 "$here/files/resolved.conf" /etc/systemd/resolved.conf.d/host-standard.conf
systemctl try-restart systemd-resolved
timedatectl set-timezone "$TIMEZONE"

step firewall
public_if=$(ip -4 route show default | awk '{print $5; exit}')
[[ -n $public_if ]]
bootstrap=
[[ -n ${BOOTSTRAP_SRC:-} ]] && bootstrap="iifname \"$public_if\" ip saddr $BOOTSTRAP_SRC tcp dport 22 accept"
sed -e "s/@PUBLIC_IF@/$public_if/g" -e "s|@BOOTSTRAP@|$bootstrap|" "$here/files/firewall.nft" >"$here/firewall.nft"
nft -c -f "$here/firewall.nft"
# Undo by itself unless the operator proves a NEW SSH session within 5 minutes (host-standard stops the timer).
systemctl stop host-firewall-rollback.timer 2>/dev/null || true
if [[ -f /etc/host-standard/firewall.nft ]]; then
	cp /etc/host-standard/firewall.nft /run/firewall.before
	undo='cp /run/firewall.before /etc/host-standard/firewall.nft; nft -f /etc/host-standard/firewall.nft'
else
	undo='systemctl disable host-firewall; rm -f /etc/host-standard/firewall.nft; nft destroy table inet host_standard'
fi
systemd-run -q --collect --on-active=300 --unit=host-firewall-rollback sh -c "$undo"
put 0644 "$here/firewall.nft" /etc/host-standard/firewall.nft
put 0644 "$here/files/host-firewall.service" /etc/systemd/system/host-firewall.service
# Debian's own unit runs `flush ruleset`, which would wipe the Podman and Tailscale tables.
systemctl disable -q --now nftables 2>/dev/null || true
systemctl mask -q nftables
systemctl daemon-reload
systemctl enable -q host-firewall
systemctl restart host-firewall

step containers
for f in /etc/subuid /etc/subgid; do grep -q '^containers:' $f || echo 'containers:1000000:4194304' >>$f; done
printf 'APPS="%s"\nADMIN_USER=%s\n' "$APPS" "$ADMIN_USER" >"$here/env"
put 0644 "$here/env" /etc/host-standard/env
n=0
for app in $APPS; do
	n=$((n + 1))
	[[ $app =~ ^[a-z][a-z0-9]{0,10}$ ]] || {
		echo "bad app name: $app" >&2
		exit 1
	}
	sed -e "s/@APP@/$app/g" -e "s/@N@/$n/g" "$here/files/app.network" >"$here/net"
	put 0644 "$here/net" "/etc/containers/systemd/app-$app.network"
	sed -e "s/@APP@/$app/g" -e "s/@N@/$n/g" "$here/files/app.container" >"$here/ctr"
	put 0644 "$here/ctr" "/etc/host-standard/examples/$app.container"
done
systemctl daemon-reload
for app in $APPS; do systemctl start "app-$app-network"; done

step tunnel
put 0644 "$here/files/tunnel.service" /etc/systemd/system/host-tunnel.service
if [[ -s $here/secrets/tunnel.token ]]; then
	put 0600 "$here/secrets/tunnel.token" /etc/host-standard/tunnel.token
	systemctl daemon-reload
	systemctl enable -q host-tunnel
	systemctl restart host-tunnel
fi

step page
if [[ -s $here/gate.json ]] && grep -q '"page"' "$here/gate.json"; then
	id approvepage >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin approvepage
	put 0755 "$here/files/host-approve" /usr/local/sbin/host-approve
	for f in index.html page.js page.css; do put 0644 "$here/files/approve/$f" "/usr/local/share/host-approve/$f"; done
	for u in host-approve.service host-approve-gate.socket host-approve-gate@.service; do put 0644 "$here/files/$u" "/etc/systemd/system/$u"; done
	systemctl daemon-reload
	systemctl enable -q host-approve-gate.socket host-approve
	systemctl restart host-approve-gate.socket host-approve
	# HTTPS on the tailnet only; `tailscale funnel` would open it to the internet, and host-verify fails on that.
	if tailscale status >/dev/null 2>&1; then
		timeout 60 tailscale serve --bg --https=443 http://127.0.0.1:8470 >/dev/null
	else
		echo "the approval page opens after: join, then apply again"
	fi
elif [[ -e /etc/systemd/system/host-approve.service ]]; then
	tailscale serve reset || true
	systemctl disable -q --now host-approve host-approve-gate.socket
	rm -f /etc/systemd/system/host-approve{.service,-gate.socket,-gate@.service} /usr/local/sbin/host-approve /usr/local/share/host-approve/*
	systemctl daemon-reload
fi

step updates
sed "s/@REBOOT@/$REBOOT_TIME/" "$here/files/apt.conf" >"$here/apt.conf"
put 0644 "$here/apt.conf" /etc/apt/apt.conf.d/99-host-standard
put 0644 "$here/files/apt-timer.conf" /etc/systemd/system/apt-daily-upgrade.timer.d/host-standard.conf

step watch
put 0755 "$here/files/host-verify" /usr/local/sbin/host-verify
put 0755 "$here/files/host-notify" /usr/local/sbin/host-notify
put 0755 "$here/files/host-probe" /usr/local/bin/host-probe
for u in host-verify.service host-verify.timer host-notify.service; do put 0644 "$here/files/$u" "/etc/systemd/system/$u"; done
if [[ -s $here/secrets/webhook ]]; then put 0600 "$here/secrets/webhook" /etc/host-standard/webhook; fi
systemctl daemon-reload
systemctl enable -q --now apt-daily-upgrade.timer host-verify.timer
systemctl restart apt-daily-upgrade.timer
if [[ -s /etc/host-standard/webhook ]]; then
	systemctl enable -q host-notify
	systemctl restart host-notify
fi
echo "apply-ok"
