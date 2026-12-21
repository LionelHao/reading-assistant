"""Exercise CLI parsing and the production config schema without invoking pbcopy or launchctl."""
from contextlib import redirect_stdout
import hashlib
import importlib.util
from io import StringIO
import json
import os
from pathlib import Path
import plistlib
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("admin", Path(__file__).resolve().parents[1] / "scripts/rag-admin.py")
admin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(admin)


class AdminTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.file = self.home / "Library/Application Support/ReadingRAG/config.json"
        self.plist = self.home / "Library/LaunchAgents" / (admin.LABEL + ".plist")
        self.launches = []
        self.clipboard = []
        self.loaded = False
        self.fail_copy = False
        self.real_run = subprocess.run
        for mock in (patch.object(Path, "home", return_value=self.home),
                     patch.object(admin.sys, "platform", "darwin"),
                     patch.object(admin.subprocess, "run", side_effect=self.run_process)):
            mock.start()
            self.addCleanup(mock.stop)

    def run_process(self, args, **kwargs):
        if args[0] == "/usr/bin/openssl":
            self.assertEqual(args[1], "req")
            for opt in ("-keyout", "-out", "-config"):
                self.assertIn(self.file.parent, Path(args[args.index(opt) + 1]).parents)
            return self.real_run(args, **kwargs)
        if args[0] == "/bin/launchctl":
            self.launches.append(args[1:])
            if args[1] == "print" and not self.loaded:
                return subprocess.CompletedProcess(args, 113)
            if args[1] == "bootstrap":
                self.loaded = True
            if args[1] == "bootout":
                self.loaded = False
            return subprocess.CompletedProcess(args, 0, stdout=b"state = running\nPRIVATE STATUS")
        if args[0] == "/usr/bin/pbcopy":
            self.assertEqual(len(args), 1)
            if self.fail_copy:
                raise subprocess.CalledProcessError(1, args)
            self.clipboard.append(kwargs["input"].decode())
            return subprocess.CompletedProcess(args, 0)
        self.assertEqual(args[0], admin.node())
        self.assertEqual(args[1:3], ["--input-type=module", "--eval"])
        self.assertIn("configuration.safeParse", args[3])
        return self.real_run(args, **kwargs)

    def cli(self, *args):
        out = StringIO()
        with redirect_stdout(out):
            admin.main(args)
        return out.getvalue()

    def test_private_loopback_tls(self):
        self.cli("init", "--loopback-tls")
        cfg = json.loads(self.file.read_bytes())
        self.assertEqual((cfg["bind"], cfg["remote"], cfg["devices"]), ("127.0.0.1", False, []))
        pair = [Path(cfg["tls"][k]) for k in ("cert", "key")]
        for file in pair:
            self.assertEqual(file.parent, self.file.parent)
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        original = [file.read_bytes() for file in pair]
        with self.assertRaises(admin.AdminError):
            admin.loopback_tls(self.file.parent)
        self.assertEqual(original, [file.read_bytes() for file in pair])
        self.assertEqual(self.launches + self.clipboard, [])

    def test_init_grant_revoke(self):
        self.cli("init")
        config = json.loads(self.file.read_bytes())
        self.assertFalse(config["remote"])
        self.assertEqual(config["bind"], "127.0.0.1")
        self.assertEqual(config["devices"], [])
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.file.parent.stat().st_mode), 0o700)
        with self.assertRaises(admin.AdminError):
            self.cli("init")
        output = self.cli("grant", "--device", "phone", "--document", "a"*64, "--document", "b"*64,
                          "--project", "Orbit", "--project", "小舟 09")
        token, = self.clipboard
        self.assertRegex(token, r"^[A-Za-z0-9_-]{43}$")
        self.assertNotIn(token, output + self.file.read_text())
        self.assertNotIn("Orbit", output)
        self.assertEqual(json.loads(self.file.read_bytes())["devices"],
                         [dict(id="phone", documents=["a"*64, "b"*64], projects=["Orbit", "小舟 09"],
                               tokenHash=hashlib.sha256(token.encode()).hexdigest())])
        with self.assertRaises(admin.AdminError):
            self.cli("grant", "--device", "phone", "--project", "new")
        self.assertEqual(self.clipboard, [token])
        self.cli("grant", "--device", "tablet", "--project", "Orbit")
        self.cli("revoke", "--device", "phone")
        remaining, = json.loads(self.file.read_bytes())["devices"]
        self.assertEqual(remaining["id"], "tablet")
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)
        self.assertFalse(self.launches)

    def test_personal_devices_are_explicit_and_revocable_individually(self):
        self.cli("init")
        self.cli("grant", "--device", "limited", "--project", "Orbit")
        before = self.file.read_bytes()
        for params in [("limited",), ("phone", "--document", "a"*64), ("tablet", "--project", "Orbit")]:
            with self.assertRaises(admin.AdminError):
                self.cli("grant", "--personal", "--device", *params)
        self.assertTrue(before == self.file.read_bytes())
        self.assertEqual(len(self.clipboard), 1)
        for name in ("phone", "tablet"):
            output = self.cli("grant", "--device", name, "--personal")
            self.assertEqual("首次接入" in output, name == "phone")
            self.assertFalse(self.clipboard[-1] in self.file.read_text() + output)
        limited, phone, tablet = json.loads(self.file.read_bytes())["devices"]
        self.assertNotIn("personal", limited)
        for peer in (phone, tablet):
            self.assertTrue(peer["personal"])
            self.assertEqual(peer["projects"] + peer["documents"], [])
        self.assertTrue(phone["tokenHash"] != tablet["tokenHash"])
        self.cli("revoke", "--device", "phone")
        self.assertTrue(json.loads(self.file.read_bytes())["devices"] == [limited, tablet])
        self.assertFalse(self.launches)

    def test_failed_handoff_and_invalid_grants_do_not_change_config(self):
        self.cli("init")
        before = self.file.read_bytes()
        for params in [[], ["--project", "../Daily"], ["--document", "bad"], ["--project", "x", "--project", "x"]]:
            with self.assertRaises(admin.AdminError):
                self.cli("grant", "--device", "phone", *params)
        self.fail_copy = True
        with self.assertRaises(subprocess.CalledProcessError):
            self.cli("grant", "--device", "phone", "--project", "Orbit")
        self.file.chmod(0o644)
        with self.assertRaises(admin.AdminError):
            self.cli("grant", "--device", "phone", "--project", "Orbit")
        self.assertEqual(self.file.read_bytes(), before)
        self.assertFalse(self.clipboard)
        self.assertEqual({f.name for f in self.file.parent.iterdir()}, {"config.json", ".admin.lock"})

    def test_lifecycle_only_targets_personal_rag(self):
        preview = plistlib.loads(self.cli("install", "--dry-run").encode())
        self.assertFalse(self.file.exists() or self.plist.exists() or self.launches)
        self.assertEqual(preview["Label"], admin.LABEL)
        self.assertTrue(preview["RunAtLoad"])
        self.assertEqual(preview["KeepAlive"], {"SuccessfulExit": False})
        self.assertEqual(preview["ProgramArguments"], [admin.node(), str(admin.SCRIPT)])
        self.cli("init")
        with self.assertRaises(admin.AdminError):
            self.cli("start")
        self.cli("install")
        self.assertTrue(self.loaded)
        self.assertEqual(plistlib.loads(self.plist.read_bytes()), preview)
        self.assertNotIn("PRIVATE STATUS", self.cli("status"))
        self.cli("stop")
        self.assertFalse(self.loaded)
        self.cli("start")
        self.assertTrue(self.loaded)
        self.cli("restart")
        self.assertEqual([args[0] for args in self.launches[-4:]], ["print", "bootout", "enable", "bootstrap"])
        self.cli("disable")
        self.assertFalse(self.loaded)
        self.assertTrue(self.plist.exists() and self.file.exists())
        self.assertEqual([args[0] for args in self.launches[-3:]], ["print", "disable", "bootout"])
        for cmd in self.launches:
            if cmd[0] == "bootstrap":
                self.assertEqual(cmd[1:], [f"gui/{os.getuid()}", str(self.plist)])
            else:
                self.assertEqual(cmd[1:], [f"gui/{os.getuid()}/{admin.LABEL}"])


if __name__ == "__main__":
    unittest.main()
