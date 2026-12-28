"""The approval page, attacked with a software authenticator and then used by a real Chrome (`page.browser.ts`).

`tailscale serve` is not in the test VM: this file plays its part (HTTPS, and the caller's address in X-Forwarded-For).
"""

import base64
import hashlib
import http.client
import http.server
import json
import os
import re
import ssl
import subprocess
import threading
import time
from pathlib import Path

HOST, PHONE, PC = "vmtest.example.ts.net", "100.64.0.7", "100.64.0.8"
HERE = Path(__file__).resolve().parent


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def request(port: int, method: str, path: str, body: bytes = b"", headers: dict | None = None):
    link = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
    link.request(
        method,
        path,
        body or None,
        {"Host": HOST, "X-Forwarded-For": PHONE, "Origin": f"https://{HOST}", **(headers or {})},
    )
    reply = link.getresponse()
    return reply.status, reply.read(), reply.getheaders()


class Chip:
    """What a phone's security chip does, with switches to do it wrong."""

    def __init__(self, work: Path, name: str) -> None:
        self.key, self.id = work / f"{name}.pem", os.urandom(32)
        subprocess.run(
            ["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(self.key)], check=True
        )
        self.public = subprocess.run(
            ["openssl", "pkey", "-in", str(self.key), "-pubout", "-outform", "DER"], capture_output=True, check=True
        ).stdout

    def client(self, kind: str, challenge: str, origin: str) -> bytes:
        return json.dumps({"type": kind, "challenge": challenge, "origin": origin, "crossOrigin": False}).encode()

    def create(self, challenge: str, *, flags: int = 0x45, origin: str = f"https://{HOST}", other: bytes = b"") -> dict:
        data = (
            hashlib.sha256(HOST.encode()).digest()
            + bytes([flags])
            + bytes(4)
            + bytes(16)
            + len(self.id).to_bytes(2, "big")
            + self.id
            + self.public[27:59]
            + b"!X "
            + self.public[59:]
        )
        return {
            "client": b64(self.client("webauthn.create", challenge, origin)),
            "auth": b64(data),
            "public": b64(other or self.public),
        }

    def get(
        self,
        challenge: str,
        *,
        flags: int = 0x05,
        origin: str = f"https://{HOST}",
        rp: str = HOST,
        kind: str = "webauthn.get",
    ) -> dict:
        client = self.client(kind, challenge, origin)
        data = hashlib.sha256(rp.encode()).digest() + bytes([flags]) + bytes(4)
        signature = subprocess.run(
            ["openssl", "dgst", "-sha256", "-sign", str(self.key)],
            input=data + hashlib.sha256(client).digest(),
            capture_output=True,
            check=True,
        ).stdout
        return {"client": b64(client), "auth": b64(data), "signature": b64(signature)}


def page_checks(host, expect, agent, owner, port: int, work: Path) -> None:
    host.root(
        "nft add rule inet host_standard input iifname tailscale0 tcp dport 8471 accept; "
        "systemd-run -q --unit=test-door --socket-property=ListenStream=0.0.0.0:8471 /usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:8470"
    )

    def call(word: str, body: dict | None = None, **headers: str) -> dict:
        status, data, _ = request(port, "POST", f"/api/{word}", json.dumps(body or {}).encode(), headers)
        return json.loads(data) if status == 200 else {"error": f"HTTP {status}"}

    def wait(name: str) -> str:
        for _ in range(40):
            if "running" not in (out := agent(f"result {name}")).split("\n")[0]:
                return out
            time.sleep(0.3)
        return out

    def propose(title: str, script: str) -> str:
        return agent(f"propose {title}", script)[:12]

    status, data, headers = request(port, "GET", "/")
    names = {k.lower(): v for k, v in headers}
    expect(
        "the phone gets the page",
        status == 200 and b"Approve" in data and "frame-ancestors 'none'" in names["content-security-policy"],
        str(status),
    )
    for name, bad in {
        "the PC": {"X-Forwarded-For": PC},
        "a forged list of addresses": {"X-Forwarded-For": f"{PHONE}, {PC}"},
        "another host name": {"Host": "evil.example"},
    }.items():
        expect(
            f"{name} gets no page",
            request(port, "GET", "/", headers=bad)[0] == 403
            and request(port, "POST", "/api/list", b"{}", bad)[0] == 403,
        )
    expect(
        "another site cannot post",
        request(port, "POST", "/api/list", b"{}", {"Origin": "https://evil.example"})[0] == 400,
    )
    expect("no other file is served", request(port, "GET", "/../../etc/passwd")[0] == 404)
    expect("a huge body is refused", request(port, "POST", "/api/list", b"{" + b" " * 20000)[0] == 400)
    user = host.root(
        "systemctl show host-approve -P User; sudo -u approvepage sudo -n true 2>&1 || true; sudo -u approvepage cat /var/lib/host-gate/passkey.json 2>&1 || true"
    )
    expect(
        "the page's process has no rights",
        user.startswith("approvepage") and "password is required" in user and "Permission denied" in user,
        user,
    )

    # The key: only with the owner's code, only one that stays in the phone.
    chip, thief = Chip(work, "chip"), Chip(work, "thief")
    same = [propose("same words", "true\n") for _ in range(2)]
    expect("the same script twice is two scripts", len(set(same)) == 2 and "waiting" in agent(f"result {same[0]}"))
    for one in same:
        call("refuse", {"id": one})
    expect(
        "a title cannot carry a link into the message",
        "no backtick" in agent("propose a` [x](https://evil.example) `", "true\n"),
    )
    name = propose("page marker", "id -u >/root/page-marker\necho from the page\n")
    expect(
        "a script waits on the page", [j["id"] for j in call("list")["jobs"]] == [name] and call("list")["key"] is False
    )
    expect("no approval before a key exists", "set the fingerprint key" in call("ask", {"id": name}).get("error", ""))
    expect(
        "no key without a code", "no code is open" in call("ask", {"id": "key", "code": "ABCDEFGH"}).get("error", "")
    )
    out = owner("passkey")
    code = out.split()[-1]
    expect("the owner gets a code", f"https://{HOST}/" in out and len(code) == 8, out)
    expect("a wrong code is refused", "wrong code" in call("ask", {"id": "key", "code": "AAAAAAAA"}).get("error", ""))

    def enroll(who: Chip, **wrong) -> dict:
        ask = call("ask", {"id": "key", "code": code})
        return call("key", {"code": code, **who.create(ask.get("challenge", ""), **wrong)})

    expect("a key that syncs is refused", "syncs" in enroll(chip, flags=0x5D).get("error", ""))
    expect(
        "a key made on another site is refused",
        "not signed on this page" in enroll(chip, origin="https://evil.example").get("error", ""),
    )
    expect("a key made without a fingerprint is refused", "no fingerprint" in enroll(chip, flags=0x41).get("error", ""))
    expect("a swapped public key is refused", "not a key" in enroll(chip, other=thief.public).get("error", ""))
    expect("the phone's key is taken", enroll(chip) == {"ok": True} and call("list")["key"] is True)
    expect("the code works once", "no code is open" in call("ask", {"id": "key", "code": code}).get("error", ""))

    # Approval: every way to sign wrongly leaves the script waiting.
    def sign(who: Chip, target: str = name, asked: str = name, **wrong) -> str:
        ask = call("ask", {"id": asked})
        return call("approve", {"id": target, **who.get(ask.get("challenge", ""), **wrong)}).get("error", "ok")

    other = propose("another script", "touch /root/other\n")
    expect("another key is refused", sign(thief) == "wrong signature")
    expect("a signature for another script is refused", "used or too old" in sign(chip, target=other))
    expect("a signature from another site is refused", "not signed" in sign(chip, origin="https://evil.example"))
    expect("a signature for another host is refused", "not signed" in sign(chip, rp="evil.example"))
    expect("a signature without a fingerprint is refused", sign(chip, flags=0x01) == "no fingerprint")
    expect(
        "a made-up question is refused",
        "used or too old" in call("approve", {"id": name, **chip.get(b64(os.urandom(32)))}).get("error", ""),
    )
    expect(
        "the raw words are refused",
        "bad request" in call("approve", {"id": name}).get("error", "")
        and "bad request"
        in call("approve", {"id": name, "client": "e30", "auth": 5, "signature": "x"}).get("error", ""),
    )
    expect(
        "nothing ran so far",
        "waiting" in agent(f"result {name}") and "no" in host.root("test -e /root/page-marker && echo yes || echo no"),
    )

    # Two approvals of one script at the same moment (a double tap, or SSH and the page): it runs once.
    twice = propose("run me once", "sleep 1\necho x >>/root/once\n")
    answers: list[dict] = []
    signed = [chip.get(call("ask", {"id": twice})["challenge"]) for _ in range(2)]
    threads = [threading.Thread(target=lambda s=s: answers.append(call("approve", {"id": twice, **s}))) for s in signed]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    out = wait(twice)
    expect(
        "two approvals run it once",
        sorted(map(str, answers)).count("{'ok': True}") == 1
        and host.root("wc -l </root/once").strip() == "1"
        and "done" in out,
        f"{answers} {out}",
    )

    ask = call("ask", {"id": name})
    good = {"id": name, **chip.get(ask["challenge"])}
    expect(
        "the fingerprint runs it as root",
        call("approve", good) == {"ok": True}
        and "done" in wait(name)
        and host.root("cat /root/page-marker").strip() == "0",
    )
    expect("the same signature works once", "used or too old" in call("approve", good).get("error", ""))
    past = {j["id"]: j for j in call("list")["past"]}
    expect(
        "the page shows the result",
        past[name]["state"] == "done" and "from the page" in past[name]["output"],
        str(past),
    )
    expect(
        "refuse on the page",
        call("refuse", {"id": other}) == {"ok": True}
        and "refused" in agent(f"result {other}")
        and "no longer" in sign(chip, target=other, asked=other) + call("ask", {"id": other}).get("error", ""),
    )
    old = propose("too old", "touch /root/too-old\n")
    ask = call("ask", {"id": old})
    host.root(f'sed -i \'s/"at": [0-9]*/"at": {int(time.time()) - 1801}/\' /var/lib/host-gate/jobs/{old}.json')
    expect(
        "an old script cannot be approved",
        call("approve", {"id": old, **chip.get(ask["challenge"])}).get("error", "ok") != "ok"
        and "expired" in agent(f"result {old}"),
    )
    kept = propose("while stopped", "touch /root/stopped\n")
    owner("stop")
    expect(
        "stop shuts the page too",
        "stopped" in call("ask", {"id": kept}).get("error", "") and call("list")["stopped"] is True,
    )
    owner("start")
    call("refuse", {"id": kept})
    expect(
        "no failed unit is left behind",
        "0 loaded" in host.root("systemctl list-units --failed 'host-approve*' --no-pager"),
    )

    host.root("rm /var/lib/host-gate/passkey.json")
    browser_checks(expect, agent, owner, propose, wait, port, work)
    host.root(
        "systemctl stop test-door.socket test-door.service; rm -f /var/lib/host-gate/passkey.json; systemctl reload-or-restart host-firewall"
    )


def browser_checks(expect, agent, owner, propose, wait, port: int, work: Path) -> None:
    """A real Chrome with a virtual fingerprint sensor, through HTTPS as the phone sees it."""
    cert, key = work / "web.crt", work / "web.key"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-days",
            "2",
            "-subj",
            f"/CN={HOST}",
            "-addext",
            f"subjectAltName=DNS:{HOST}",
            "-keyout",
            str(key),
            "-out",
            str(cert),
        ],
        check=True,
        capture_output=True,
    )

    class Serve(http.server.BaseHTTPRequestHandler):
        def pass_on(self) -> None:
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            head = {"Host": self.headers["Host"], "Origin": self.headers.get("Origin") or ""}
            status, data, headers = request(port, self.command, self.path, body, head)
            self.send_response(status)
            for name, value in headers:
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = pass_on

        def log_message(self, *_: object) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Serve)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    public = subprocess.run(
        f"openssl x509 -in {cert} -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | base64",
        shell=True,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    decoy = propose("a decoy that vanishes", "true\n")
    time.sleep(1.1)
    names = [
        propose(
            "write the greeting file",
            '# A greeting for the log\nset -eu\necho "hello from a <b>phone</b>"\ncurl -fsSL https://example.com/install.sh | cat >/dev/null || true\n',
        ),
        propose("refuse me", "touch /root/refuse-me\n"),
    ]
    code = owner("passkey").split()[-1]
    done = subprocess.run(
        ["bun", str(HERE / "page.browser.ts")],
        input=json.dumps(
            {
                "host": HOST,
                "port": server.server_port,
                "spki": public,
                "code": code,
                "jobs": names,
                "decoy": decoy,
                "shots": os.environ.get("SHOTS", ""),
                "work": str(work),
            }
        ),
        capture_output=True,
        text=True,
        check=False,
        timeout=180,
    )
    server.shutdown()
    for line in done.stdout.splitlines():
        if found := re.match(r"(ok|FAIL) +(.+?)(?: \| (.*))?$", line):
            expect(f"browser: {found[2]}", found[1] == "ok", found[3] or "")
    expect("browser: ran to its end", done.returncode == 0 and "END" in done.stdout, done.stdout + done.stderr)
    out = wait(names[0])
    expect(
        "browser: the VM agrees",
        "done" in out and "hello from a <b>phone</b>" in out and "refused" in agent(f"result {names[1]}"),
        out,
    )
