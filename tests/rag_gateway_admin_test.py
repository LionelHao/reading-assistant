"""Exercise the gateway CLI in a synthetic home. No process is started."""
from contextlib import redirect_stdout
import importlib.util
from io import StringIO
import os
from pathlib import Path
import plistlib
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / "scripts/rag-gateway-admin.py"
spec = importlib.util.spec_from_file_location("gateway", script)
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class GatewayAdminTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home / "Library/Application Support/ReadingRAG"
        self.config = self.root / "gateway.json"
        self.binary = self.root / "gateway/rag-hub"
        self.plist = self.home / "Library/LaunchAgents" / (gateway.LABEL + ".plist")
        self.domain = f"gui/{os.getuid()}"
        self.target = self.domain + "/" + gateway.LABEL
        self.launches = []
        self.loaded = False
        self.state = b"state = running"
        self.query_error = None
        for mock in (patch.object(Path, "home", return_value=self.home),
                     patch.object(gateway.sys, "platform", "darwin"),
                     patch.object(subprocess, "run", side_effect=self.fake_launchctl)):
            mock.start()
            self.addCleanup(mock.stop)

    def fake_launchctl(self, args, **kwargs):
        self.assertEqual(args[0], "/bin/launchctl")
        operation = args[1]
        self.assertEqual(kwargs, dict(capture_output=True, timeout=30, check=operation != "print"))
        if operation == "bootstrap":
            self.assertEqual(args[2:], [self.domain, str(self.plist)])
            self.assertFalse(self.loaded)
            self.assertTrue(self.plist.is_file())
            self.loaded = True
        else:
            self.assertIn(operation, ("print", "enable", "kickstart", "bootout", "disable"))
            self.assertEqual(args[2:], [self.target])
            if operation in ("kickstart", "bootout"):
                self.assertTrue(self.loaded)
                self.loaded = operation == "kickstart"
        self.launches.append(operation)
        code = 0
        if operation == "print":
            code = self.query_error or (0 if self.loaded else 113)
        return subprocess.CompletedProcess(args, code, stdout=b"PRIVATE STATUS\n\t" + self.state + b"\n")

    def cli(self, *args):
        out = StringIO()
        with redirect_stdout(out):
            gateway.main(args)
        self.assertNotIn("PRIVATE", out.getvalue())
        return out.getvalue()

    def prepare(self):
        self.binary.parent.mkdir(parents=True, mode=0o700)
        self.root.chmod(0o700)
        self.config.write_text('{"synthetic":"PRIVATE CONFIG"}')
        self.config.chmod(0o600)
        self.binary.write_bytes(b"synthetic fixture")
        self.binary.chmod(0o700)

    def test_preview_is_inert_and_platform_guarded(self):
        with patch.object(gateway.sys, "platform", "linux"):
            preview = plistlib.loads(self.cli("install", "--dry-run").encode())
            for operation in ("install", "status", "disable", "start", "stop", "restart"):
                with self.assertRaises(gateway.AdminError):
                    self.cli(operation)
        self.assertEqual(list(self.home.iterdir()), [])
        self.assertFalse(self.launches)
        self.assertNotEqual(gateway.LABEL, gateway.admin.LABEL)
        self.assertEqual(preview, dict(Label=gateway.LABEL, ProgramArguments=[str(self.binary), "serve"],
                                       RunAtLoad=True, KeepAlive={"SuccessfulExit": False}, ThrottleInterval=15,
                                       Umask=0o077, EnvironmentVariables=dict(HOME=str(self.home), PATH="/usr/bin:/bin")))

    def test_lifecycle_preserves_service_config_and_registration(self):
        self.prepare()
        old = self.plist.with_name(gateway.admin.LABEL + ".plist")
        old.parent.mkdir(mode=0o700)
        original = [old, self.root / "config.json", self.root / "network/identity"]
        original[-1].parent.mkdir()
        for path in original:
            path.write_bytes(b"PRIVATE ORIGINAL")
        before = {p: p.read_bytes() for p in [*original, self.binary, self.config]}
        self.assertIn("未加载", self.cli("status"))
        for operation in ("start", "restart"):
            with self.assertRaises(gateway.AdminError):
                self.cli(operation)
        self.cli("install")
        self.assertEqual(self.launches[-3:], ["print", "enable", "bootstrap"])
        self.assertEqual(stat.S_IMODE(self.plist.stat().st_mode), 0o600)
        self.assertEqual(plistlib.loads(self.plist.read_bytes()), plistlib.loads(self.cli("install", "--dry-run").encode()))
        self.assertIn("正在运行", self.cli("status"))
        self.state = b"state = waiting"
        self.assertIn("尚未", self.cli("status"))
        self.cli("start")
        self.assertEqual(self.launches[-3:], ["print", "enable", "kickstart"])
        for operation in ("restart", "install"):
            self.cli(operation)
            self.assertEqual(self.launches[-4:], ["print", "bootout", "enable", "bootstrap"])
        self.cli("stop")
        self.assertEqual(self.launches[-2:], ["print", "bootout"])
        self.cli("stop")
        self.assertFalse(self.loaded)
        self.cli("start")
        self.assertEqual(self.launches[-3:], ["print", "enable", "bootstrap"])
        self.cli("disable")
        self.assertEqual(self.launches[-3:], ["print", "disable", "bootout"])
        self.cli("disable")
        self.assertEqual(self.launches[-2:], ["print", "disable"])
        self.assertFalse(self.loaded)
        self.assertTrue(self.plist.exists())
        self.assertEqual({p: p.read_bytes() for p in before}, before)

    def test_invalid_gateway_cannot_start_but_can_still_stop(self):
        self.prepare()
        self.cli("install")
        self.launches.clear()
        for path, mode in ((self.root, 0o755), (self.binary.parent, 0o777),
                           (self.binary, 0o600), (self.binary, 0o775), (self.config, 0o644)):
            with self.subTest(path=path.name, mode=mode):
                previous = stat.S_IMODE(path.stat().st_mode)
                path.chmod(mode)
                for operation in ("install", "start", "restart"):
                    with self.assertRaises(gateway.AdminError):
                        self.cli(operation)
                path.chmod(previous)
        for path in (self.binary, self.config):
            moved = path.with_suffix(".fixture")
            path.rename(moved)
            path.symlink_to(moved)
            with self.assertRaises(gateway.AdminError):
                self.cli("restart")
            moved.replace(path)
        self.assertFalse(self.launches)
        self.config.chmod(0o644)
        self.assertIn("正在运行", self.cli("status"))
        self.cli("disable")
        self.assertEqual(self.launches[-3:], ["print", "disable", "bootout"])

    def test_foreign_or_modified_plist_and_query_failures(self):
        self.prepare()
        self.plist.parent.mkdir()
        for changes in (dict(Label=gateway.admin.LABEL), dict(ProgramArguments=["another", "serve"])):
            foreign = plistlib.dumps({**gateway.job(self.home), **changes})
            self.plist.write_bytes(foreign)
            self.plist.chmod(0o600)
            with self.assertRaises(gateway.AdminError):
                self.cli("install")
            self.assertEqual(self.plist.read_bytes(), foreign)
        self.plist.write_bytes(plistlib.dumps({**gateway.job(self.home), "RunAtLoad": False}))
        with self.assertRaises(gateway.AdminError):
            self.cli("start")
        self.plist.chmod(0o644)
        with self.assertRaises(gateway.AdminError):
            self.cli("install")
        self.query_error = 125
        for operation in ("status", "stop", "disable", "install"):
            with self.assertRaisesRegex(gateway.AdminError, "无法查询"):
                self.cli(operation)
        self.assertEqual(set(self.launches), {"print"})

    def test_malformed_or_linked_plist_never_replaces_the_original(self):
        self.prepare()
        self.plist.parent.mkdir()
        original = b'<?xml version="1.0"?><plist><string>PRIVATE'
        self.plist.write_bytes(original)
        self.plist.chmod(0o600)
        with self.assertRaisesRegex(gateway.AdminError, "^无法读取网关登录任务，已保留原文件。$"):
            self.cli("install")
        moved = self.plist.with_suffix(".fixture")
        self.plist.rename(moved)
        self.plist.symlink_to(moved)
        with self.assertRaises(gateway.AdminError):
            self.cli("install")
        self.assertTrue(self.plist.is_symlink())
        self.assertEqual(moved.read_bytes(), original)
        self.assertEqual(self.launches, ["print", "print"])


if __name__ == "__main__":
    unittest.main()
