#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("ovh_ssh_source", HERE / "ovh-ssh-source.py")
assert spec and spec.loader
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)


class RuleTests(unittest.TestCase):
    def test_rule_matches_cli_shape(self) -> None:
        rule = mod.Rule(1, "permit", "tcp", "198.51.100.20/32", 22)
        self.assertTrue(
            rule.matches(
                {
                    "sequence": 1,
                    "action": "permit",
                    "protocol": "tcp",
                    "source": "198.51.100.20/32",
                    "destinationPort": "eq 22",
                }
            )
        )
        self.assertFalse(rule.matches({"sequence": 1, "action": "permit"}))

    def test_rule_create_args_omit_source_port(self) -> None:
        rule = mod.Rule(1, "permit", "tcp", "198.51.100.20/32", 22)
        args = rule.create_args()
        self.assertIn("--destination-port", args)
        self.assertNotIn("--source-port", args)


class SourceTests(unittest.TestCase):
    def test_normalizes_one_host_only(self) -> None:
        self.assertEqual(mod.normalize_cidr("203.0.113.10"), "203.0.113.10/32")
        with self.assertRaises(mod.AppError):
            mod.normalize_cidr("203.0.113.0/24")
        with self.assertRaises(mod.AppError):
            mod.normalize_cidr("::1")

    def test_replaces_only_ssh_rule(self) -> None:
        settings = mod.Settings.load(HERE / "profiles" / "ovh-vps.security.example.json")
        rules = settings.desired_rules("203.0.113.10")
        ssh = next(rule for rule in rules if rule.sequence == settings.ssh_sequence)
        web = next(rule for rule in rules if rule.sequence == 3)
        self.assertEqual(ssh.source, "203.0.113.10/32")
        self.assertEqual(ssh.destination_port, 22)
        self.assertEqual(web.destination_port, 443)


class SettleTests(unittest.TestCase):
    def test_waits_for_a_removed_rule_and_drops_extras(self) -> None:
        settings = mod.Settings.load(HERE / "profiles" / "ovh-vps.security.example.json")
        ovh = mod.Ovh.__new__(mod.Ovh)
        ovh.settings, ovh.apply = settings, True
        shape = lambda rule: {
            "sequence": rule.sequence,
            "action": rule.action,
            "protocol": rule.protocol,
            "state": "ok",
            "source": rule.source or "any",
            "tcpOption": rule.tcp_option,
            "destinationPort": f"eq {rule.destination_port}" if rule.destination_port else None,
        }
        rules = {rule.sequence: shape(rule) for rule in settings.rules}
        rules[1]["source"] = "192.0.2.1/32"
        rules[9] = {**rules[2], "sequence": 9}
        removing: dict[int, int] = {}

        def command(args, check=True):
            if args[2] == "rule" and args[3] == "list":
                for sequence in list(removing):
                    removing[sequence] -= 1
                    if removing[sequence] < 0:
                        del removing[sequence], rules[sequence]
                return list(rules.values())
            if args[2] == "rule" and args[3] == "delete":
                rules[int(args[6])]["state"] = "removalPending"
                removing[int(args[6])] = 2
            if args[2] == "rule" and args[3] == "create":
                sequence = int(args[args.index("--sequence") + 1])
                self.assertNotIn(sequence, rules, "created while the old rule was still being removed")
                rules[sequence] = shape(next(rule for rule in settings.rules if rule.sequence == sequence))
            return {"enabled": True} if args[2] == "get" else None

        ovh.command = command
        original, mod.time.sleep = mod.time.sleep, lambda _: None
        try:
            ovh.reconcile()
        finally:
            mod.time.sleep = original
        self.assertEqual(set(rules), {rule.sequence for rule in settings.rules})
        self.assertEqual(rules[1]["source"], "198.51.100.20/32")


class FailureTests(unittest.TestCase):
    def ovh(self):
        ovh = mod.Ovh.__new__(mod.Ovh)
        ovh.settings = mod.Settings.load(HERE / "profiles" / "ovh-vps.security.example.json")
        ovh.apply = True
        return ovh

    def test_only_a_404_means_no_firewall(self) -> None:
        ovh = self.ovh()
        for text, missing in (("OVHcloud API error (status code 404)", True), ("API client is not initialized", False)):

            def command(args, check=True, text=text):
                raise mod.AppError(text)

            ovh.command = command
            if missing:
                self.assertIsNone(ovh.firewall())
            else:
                with self.assertRaises(mod.AppError):
                    ovh.firewall()

    def test_rollback_restores_the_old_source(self) -> None:
        ovh = self.ovh()
        sequence = ovh.settings.ssh_sequence
        rules = {
            sequence: {
                "sequence": sequence,
                "action": "permit",
                "protocol": "tcp",
                "state": "ok",
                "source": "192.0.2.1/32",
                "destinationPort": "eq 22",
            }
        }

        def command(args, check=True):
            if args[3] == "list":
                return [dict(rule) for rule in rules.values()]
            if args[3] == "delete":
                del rules[int(args[6])]
            if args[3] == "create":
                self.assertNotIn(sequence, rules)
                source = args[args.index("--source") + 1]
                stored = "203.0.113.99/32" if source == "203.0.113.10/32" else source
                rules[sequence] = {
                    "sequence": sequence,
                    "action": "permit",
                    "protocol": "tcp",
                    "state": "ok",
                    "source": stored,
                    "destinationPort": "eq 22",
                }

        ovh.command = command
        with self.assertRaises(mod.AppError):
            ovh.replace_ssh_source("203.0.113.10")
        self.assertEqual(rules[sequence]["source"], "192.0.2.1/32")


class CredentialTests(unittest.TestCase):
    def test_rejects_weak_file_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "edge.env"
            path.write_text("OVH_ENDPOINT=ovh-us\nOVH_CLIENT_ID=x\nOVH_CLIENT_SECRET=y\n")
            path.chmod(0o644)
            with self.assertRaises(mod.AppError):
                mod.load_env(path)


if __name__ == "__main__":
    unittest.main()
