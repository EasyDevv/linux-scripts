#!/usr/bin/env python3
"""End-to-end proof in a clean Debian 13 VM (QEMU, no model, no cloud). Needs KVM and xorriso.

The VM has two network cards: the first is "the internet", the second is renamed tailscale0 and stands in for
the tailnet. tailscaled itself is masked, so `tailscale`, `tailnet-pages` and `alerts` are expected to fail here.
SHOTS=DIR keeps screenshots of the approval page.
"""

import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from page import HOST, PHONE, page_checks

ROOT = Path(__file__).resolve().parent.parent
IMAGE = Path.home() / ".cache/host-standard/debian-13-genericcloud-amd64.qcow2"
EXPECTED = {"tailscale", "tailnet-pages", "alerts"}
keep = "--keep" in sys.argv
work = Path(tempfile.mkdtemp(prefix="host-standard-vm."))
failures: list[str] = []


def sh(*args: str, **kw) -> subprocess.CompletedProcess:
    return subprocess.run(args, text=True, capture_output=True, check=False, **kw)


def expect(name: str, ok: bool, detail: str = "") -> None:
    print("ok  " if ok else "FAIL", name, "" if ok else detail[-1500:], flush=True)
    if not ok:
        failures.append(name)


def port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Serial:
    def __init__(self, path: Path) -> None:
        self.sock = socket.socket(socket.AF_UNIX)
        for _ in range(100):
            try:
                self.sock.connect(str(path))
                break
            except OSError:
                time.sleep(0.1)
        self.seen = ""
        threading.Thread(target=self.read, daemon=True).start()

    def read(self) -> None:
        # Always drain: a full buffer would stall the VM's console.
        while data := self.sock.recv(4096):
            self.seen += data.decode(errors="replace")

    def until(self, pattern: str, seconds: int = 60) -> bool:
        """Wait for text that arrived after the last line we sent."""
        end = time.time() + seconds
        while time.time() < end:
            if re.search(pattern, self.seen):
                return True
            time.sleep(0.2)
        return False

    def line(self, text: str) -> None:
        self.seen = ""
        self.sock.sendall(text.encode() + b"\n")


def gate_checks(host, config: Path, tail: int, web: int) -> None:
    """The agent's key does daily work only; root needs the phone's key and the code on its screen."""

    def login(user: str, *words: str, text: str = "", tty: bool = False, key: str = "") -> str:
        done = sh(
            "ssh",
            *(["-tt"] if tty else []),
            "-l",
            user,
            "-i",
            str(work / (key or {"agent": "agent", "approver": "phone"}[user])),
            "-F",
            str(config),
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "BatchMode=yes",
            "-p",
            str(tail),
            "vmtest",
            *words,
            input=text,
        )
        return done.stdout + done.stderr

    def agent(command: str, text: str = "") -> str:
        return login("agent", command, text=text)

    def phone(answers: str) -> str:
        return login("approver", text=answers, tty=True)

    # The VM's own config offers the admin key too, so take it out for the two gate users.
    gate = work / "ssh_config_gate"
    gate.write_text(config.read_text().replace(f" IdentityFile {work}/key\n", ""))
    config = gate
    host.root("/usr/local/sbin/host-verify >/dev/null || true")
    out = agent("status")
    expect("agent reads the status without a prompt", "checks ok" in out and "global: not installed" in out, out)
    for bad in ("id", "bash", "status; id", "$(id)", ""):
        out = agent(bad)
        expect(f"agent cannot run {bad!r}", "uid=" not in out and ("one of:" in out or "checks ok" in out), out)
    expect("agent key cannot be the approver", "Permission denied" in login("approver", "", key="agent"))
    expect(
        "agent key cannot be the admin",
        "Permission denied"
        in sh(
            "ssh",
            "-F",
            str(config),
            "-i",
            str(work / "agent"),
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "BatchMode=yes",
            "-p",
            str(tail),
            "vmtest",
            "id",
        ).stderr,
    )
    out = sh(
        "scp",
        "-F",
        str(config),
        "-i",
        str(work / "agent"),
        "-o",
        "IdentitiesOnly=yes",
        "-P",
        str(tail),
        "agent@vmtest:/etc/passwd",
        str(work / "stolen"),
    )
    expect("agent cannot copy files", not (work / "stolen").exists(), out.stderr)

    for name, script in {
        "an escape sequence": "echo a\x1b[2Kb\n",
        "a carriage return": "rm -rf /x\recho hello\n",
        "a look-alike letter": "echo p\u0430ypal\n",
        "a very long line": "echo " + "a" * 300,
        "a long script": "echo hi\n" * 1500,
    }.items():
        out = agent("propose bad script", script)
        expect(f"propose refuses {name}", "waits for" not in out, out)

    out = agent("propose write a marker", "id -u >/root/marker\necho made it\n")
    name = (re.search(r"([0-9a-f]{12}) waits", out) or [out, "0" * 12])[1]
    expect(
        "nothing runs before approval",
        "waiting" in agent(f"result {name}") and "no" in host.root("test -e /root/marker && echo yes || echo no"),
    )
    seen = phone("yes\n")
    expect(
        "the phone sees the whole script",
        "id -u >/root/marker" in seen and "echo made it" in seen and name[:6] in seen,
        seen,
    )
    expect("a wrong code runs nothing", "waiting" in agent(f"result {name}"))
    seen = phone(name[:6] + "\n")
    out = agent(f"result {name}")
    expect(
        "the right code runs it as root",
        "done" in out and "made it" in out and host.root("cat /root/marker").strip() == "0",
        seen + out,
    )
    expect("a used approval is gone", "Nothing waits" in phone(name[:6] + "\n"))
    out = agent("propose fails", "echo before\nexit 3\n")
    name = out[:12]
    phone(name[:6] + "\n")
    expect("a failure is reported", "failed (3)" in agent(f"result {name}") and "before" in agent(f"result {name}"))
    name = agent("propose never mind", "touch /root/refused\n")[:12]
    phone("n\n")
    expect(
        "a refused script never runs",
        "refused" in agent(f"result {name}") and "no" in host.root("test -e /root/refused && echo yes || echo no"),
    )
    name = agent("propose too old", "touch /root/old\n")[:12]
    host.root(f'sed -i \'s/"at": [0-9]*/"at": {int(time.time()) - 1801}/\' /var/lib/host-gate/jobs/{name}.json')
    expect("an old script expires", "Nothing waits" in phone(name[:6] + "\n") and "expired" in agent(f"result {name}"))

    # Deploy: install the app through an approved script, as in real life, then change its image without one.
    digests = host.root(
        "for t in 1.36 1.37; do podman pull -q docker.io/library/busybox:$t >/dev/null; podman image inspect -f '{{index .RepoDigests 0}}' docker.io/library/busybox:$t; done"
    ).split()
    first, second = digests
    install = (
        "sed -e 's#^Image=.*#Image="
        + first
        + "#' -e '/^Network=/a Exec=sleep 100000' \\\n /etc/host-standard/examples/global.container \\\n >/etc/containers/systemd/global.container\n"
        "systemctl daemon-reload\nsystemctl start global\n"
    )
    name = agent("propose install the global app", install)[:12]
    phone(name[:6] + "\n")
    expect(
        "an approved script installs an app",
        f"global: active {first}" in agent("status"),
        agent(f"result {name}") + agent("status"),
    )
    expect("deploy refuses a tag", "a digest cannot" in agent("deploy global docker.io/library/busybox:1.37"))
    expect(
        "deploy refuses another source",
        "deploy global" in agent("deploy global docker.io/library/alpine@" + second.split("@")[1]),
    )
    expect("deploy refuses an app without a source", "no image source" in agent("deploy kr " + second))
    out = agent("deploy global " + second)
    expect("deploy needs no approval", "running " + second in out and f"active {second}" in agent("status"), out)
    out = agent("deploy global docker.io/library/busybox@sha256:" + "0" * 64)
    expect("a missing image changes nothing", "cannot pull" in out and f"active {second}" in agent("status"), out)
    out = agent("rollback global")
    expect("rollback needs no approval", f"active {first}" in agent("status"), out)
    expect("the app is still confined", "ok   containers confined" in host.root("/usr/local/sbin/host-verify || true"))
    host.root(
        "rm /etc/containers/systemd/global.container; systemctl daemon-reload; podman rm -ft0 systemd-global global 2>/dev/null; true"
    )

    page_checks(host, expect, agent, lambda *words: login("approver", *words), web, work)

    login("approver", "stop")
    expect("the phone can shut the agent out", "stopped by the owner" in agent("status"))
    login("approver", "start")
    expect("and let it back in", "checks ok" in agent("status"))

    # The one exception: a window of root for `apply`.
    script = (ROOT / "host-standard").read_text()
    body = (
        script.split('script = f"""')[1]
        .split('"""')[0]
        .replace("{user}", "debian")
        .replace("{key}", " ".join((work / "agent.pub").read_text().split()[:2]))
        .replace('\\\\"', '\\"')
    )
    name = agent("propose OPEN ROOT to the PC for 30 minutes", body)[:12]

    def window() -> str:
        return sh(
            "ssh",
            "-F",
            str(config),
            "-i",
            str(work / "agent"),
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "BatchMode=yes",
            "-p",
            str(tail),
            "vmtest",
            "sudo -n id -u",
        ).stdout.strip()

    expect("no window before approval", window() == "")
    phone(name[:6] + "\n")
    expect("the window gives root", window() == "0", agent(f"result {name}"))
    host.root(
        "systemctl list-timers --all --no-legend 'run-*' | grep -q run- && rm -f /etc/sudoers.d/92-maintain && sed -i 's/^expiry-time=\"[0-9]*Z/expiry-time=\"20200101000000Z/' /etc/ssh/authorized_keys.d/debian"
    )
    expect("an expired window key is dead", window() == "")
    host.root("sed -i /^expiry-time=/d /etc/ssh/authorized_keys.d/debian")


def main() -> None:
    sh("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(work / "key"))
    sh("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(work / "probe"))
    for name in ("agent", "phone"):
        sh("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(work / name))
    key = (work / "key.pub").read_text().strip()
    (work / "meta-data").write_text("instance-id: vm1\nlocal-hostname: vmtest\n")
    (work / "user-data").write_text(f"#cloud-config\nssh_authorized_keys: ['{key}']\n")
    (work / "network-config").write_text(
        "version: 2\nethernets:\n  pub: {match: {macaddress: '52:54:00:00:00:01'}, set-name: ens3, dhcp4: true}\n"
        "  tail: {match: {macaddress: '52:54:00:00:00:02'}, set-name: tailscale0, dhcp4: true, dhcp4-overrides: {use-routes: false, use-dns: false}}\n"
    )
    sh(
        "xorriso",
        "-as",
        "mkisofs",
        "-quiet",
        "-V",
        "cidata",
        "-J",
        "-r",
        "-o",
        str(work / "seed.iso"),
        *(str(work / n) for n in ("meta-data", "user-data", "network-config")),
    )
    sh("qemu-img", "create", "-q", "-f", "qcow2", "-b", str(IMAGE), "-F", "qcow2", str(work / "disk.qcow2"), "20G")
    pub, tail, web = port(), port(), port()
    vm = subprocess.Popen(
        [
            "qemu-system-x86_64",
            "-enable-kvm",
            "-cpu",
            "host",
            "-smp",
            "4",
            "-m",
            "3072",
            "-display",
            "none",
            "-drive",
            f"file={work}/disk.qcow2,if=virtio",
            "-drive",
            f"file={work}/seed.iso,media=cdrom",
            "-netdev",
            f"user,id=a,net=10.200.1.0/24,hostfwd=tcp:127.0.0.1:{pub}-:22",
            "-device",
            "virtio-net-pci,netdev=a,mac=52:54:00:00:00:01",
            "-netdev",
            f"user,id=b,net=10.200.2.0/24,restrict=on,hostfwd=tcp:127.0.0.1:{tail}-:22,hostfwd=tcp:127.0.0.1:{web}-:8471",
            "-device",
            "virtio-net-pci,netdev=b,mac=52:54:00:00:00:02",
            "-serial",
            f"unix:{work}/serial,server=on,wait=off",
            "-monitor",
            "none",
        ]
    )
    serial = Serial(work / "serial")
    config = work / "ssh_config"
    config.write_text(
        f"Host vmtest\n HostName 127.0.0.1\n User debian\n IdentityFile {work}/key\n IdentitiesOnly yes\n IdentityAgent none\n UserKnownHostsFile {work}/known\n StrictHostKeyChecking accept-new\n"
    )
    profile = work / "vmtest.json"
    profile.write_text(
        json.dumps(
            {
                "ssh": "vmtest",
                "public_ip": "127.0.0.1",
                "tailnet_ip": "127.0.0.1",
                "admin_user": "debian",
                "admin_keys": [str(work / "key.pub")],
                "probe_key": str(work / "probe.pub"),
                "apps": ["global", "kr"],
                "agent_key": str(work / "agent"),
                "approver_keys": [(work / "phone.pub").read_text()],
                "page": {"host": HOST, "phone": [PHONE]},
                "images": {"global": "docker.io/library/busybox"},
                "timezone": "Asia/Seoul",
                "reboot_time": "04:30",
                "tailscale": {"hostname": "vmtest", "tag": "tag:vps"},
            }
        )
    )
    env = {**os.environ, "HOME": str(work)}
    module: dict = {"__name__": "host_standard", "__file__": str(ROOT / "host-standard")}
    exec(compile((ROOT / "host-standard").read_text(), "host-standard", "exec"), module)  # noqa: S102 - the tool under test
    module["CONFIG"] = work / "config"
    host_class = module["Host"]

    def target(self, tailnet: bool) -> list[str]:
        return ["ssh", *module["OPTS"], "-F", str(config), "-p", str(tail if tailnet else pub), "vmtest"]

    host_class.target = target
    host = host_class(str(profile))
    host.state_path = work / "state.json"
    host.state = {}

    def reach(p: int, *extra: str) -> subprocess.CompletedProcess:
        return sh(
            "ssh",
            "-F",
            str(config),
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=6",
            "-p",
            str(p),
            *extra,
            "vmtest",
            "echo in",
        )

    try:
        host.make_passphrase()
        host.wait(seconds=180)
        host.ssh("sudo systemctl mask tailscaled 2>/dev/null", check=False)
        started = time.time()
        host.apply()
        print(f"     apply took {time.time() - started:.0f}s")
        started = time.time()
        host.apply()
        print(f"     second apply took {time.time() - started:.0f}s")
        host.smoke()
        expect("install-time SSH works", reach(pub).stdout == "in\n")
        try:
            host.lock()
            expect("lock refuses without a console login", False)
        except SystemExit as stop:
            expect("lock refuses without a console login", "proof is missing" in str(stop), str(stop))

        def console(name: str) -> None:
            serial.line("")
            ok = serial.until(r"login: ", 90)
            serial.line("debian")
            ok = ok and serial.until(r"[Pp]assword: ", 20)
            serial.line(host.passphrase())
            ok = ok and serial.until(r"debian@vmtest", 20)
            serial.line("sudo -k; sudo id -u")
            ok = ok and serial.until(r"password for debian", 20)
            serial.line(host.passphrase())
            seen = ok and serial.until(r"\n0\r", 20)
            expect(name, bool(seen))
            serial.line("exit")

        console("console login and sudo with the passphrase")
        host.lock()
        expect("public SSH closed", reach(pub).returncode != 0)
        expect("tailnet SSH open", reach(tail).stdout == "in\n")
        both = sh(
            "ssh",
            "-F",
            str(config),
            "-o",
            "PubkeyAuthentication=no",
            "-o",
            "BatchMode=no",
            "-o",
            "NumberOfPasswordPrompts=1",
            "-o",
            "PreferredAuthentications=password,keyboard-interactive",
            "-p",
            str(tail),
            "vmtest",
            "true",
            env={**env, "SSH_ASKPASS": "/bin/echo", "SSH_ASKPASS_REQUIRE": "force"},
        )
        expect("SSH offers keys only", "Permission denied (publickey)" in both.stderr, both.stderr)
        probe = sh(
            "ssh",
            "-F",
            str(config),
            "-o",
            f"IdentityFile={work}/probe",
            "-o",
            "User=probe",
            "-p",
            str(tail),
            "vmtest",
            "cat /etc/passwd",
        )
        expect(
            "probe runs one fixed command",
            "##df" in probe.stdout and "##security" in probe.stdout and "root:x" not in probe.stdout,
            probe.stdout + probe.stderr,
        )
        (ROOT / "tests/probe.txt").write_text(probe.stdout) if "--fixture" in sys.argv else None

        gate_checks(host, config, tail, web)

        host.reboot()
        out = host.root("/usr/local/sbin/host-verify || true")
        print(out)
        bad = {line.split()[1] for line in out.splitlines() if line.startswith("FAIL")}
        good = sum(line.startswith("ok") for line in out.splitlines())
        expect(
            "verify after reboot: only the expected ones fail",
            bad == EXPECTED and good >= 20,
            f"{good} ok, failed: {bad}",
        )
        expect("public SSH closed after reboot", reach(pub).returncode != 0)
        host.smoke()
        console("console login after reboot")
        origins = host.root("unattended-upgrade --dry-run --debug 2>&1 | grep -i 'allowed origins'")
        expect(
            "updates cover the vendors",
            all(x in origins for x in ("Debian-Security", "Tailscale", "cloudflared")),
            origins,
        )
    finally:
        if keep:
            print(f"kept: {work} public={pub} tailnet={tail} pid={vm.pid}")
        else:
            vm.terminate()
            vm.wait()
            sh("rm", "-rf", str(work))
    print("RESULT", "FAIL " + ", ".join(failures) if failures else "PASS")
    sys.exit(bool(failures))


if __name__ == "__main__":
    main()
