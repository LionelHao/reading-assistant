"""管理当前 macOS 账户的个人检索服务和设备授权。"""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import secrets
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile


LABEL = "io.github.lionelhao.reading-assistant.personal-rag"
SCRIPT = Path(__file__).resolve().with_name("personal-rag.mjs")
LIMIT = 1 << 20


class AdminError(Exception):
    """Only these messages may reach the terminal."""


def node():
    executable = shutil.which("node")
    if not executable:
        raise AdminError("缺少 Node.js，请先安装项目要求的版本。")
    return str(Path(executable).resolve(strict=True))


def validate(config):
    # Use the exact server schema. No secrets or device settings on the command line.
    data = (json.dumps(config, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()
    code = """
      import { readFileSync } from 'node:fs';
      import { configuration } from './src/main/infrastructure/rag-http.ts';
      if (!configuration.safeParse(JSON.parse(readFileSync(0, 'utf8'))).success) process.exit(1);
    """
    if len(data) > LIMIT or subprocess.run(
        [node(), "--input-type=module", "--eval", code], input=data, cwd=SCRIPT.parents[1],
        env={"PATH": "/usr/bin:/bin"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
    ).returncode:
        raise AdminError("配置或设备范围无效，请检查输入、Node.js 和项目依赖。")
    return data


def private_file(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        st = os.fstat(file.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1
                or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > LIMIT):
            raise AdminError("配置或登录任务文件应为当前账户所有的 600 普通文件。")
        return file.read(LIMIT + 1)


@contextmanager
def editing(folder):
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = folder.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise AdminError("请确认 ReadingRAG 配置目录归当前账户所有，权限为 700。")
    flags = os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW
    with os.fdopen(os.open(folder / ".admin.lock", flags, 0o600), "r+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def publish(path, data, *, create=False, token=None):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as draft:
        name = Path(draft.name)
        try:
            os.fchmod(draft.fileno(), 0o600)
            draft.write(data)
            draft.flush()
            os.fsync(draft.fileno())
            # A failed clipboard operation must not leave an unreachable active grant.
            if token is not None:
                subprocess.run(["/usr/bin/pbcopy"], input=token.encode("ascii"), check=True, timeout=10,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if create:
                os.link(name, path)
            else:
                os.replace(name, path)
        finally:
            name.unlink(missing_ok=True)


def loopback_tls(folder):
    """Private upstream identity. Never installed in the system trust store."""
    cert, key = folder / "loopback.pem", folder / "loopback-key.pem"
    if any(os.path.lexists(p) for p in (cert, key)):
        raise AdminError("已有本机证书或密钥，未覆盖。")
    with tempfile.TemporaryDirectory(dir=folder) as temporary:
        root = Path(temporary)
        conf = root / "openssl.cnf"
        conf.write_text("""[req]
distinguished_name=dn
prompt=no
x509_extensions=server
[dn]
CN=127.0.0.1
[server]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:127.0.0.1
""")
        private, public = root / "key", root / "certificate"
        subprocess.run(["/usr/bin/openssl", "req", "-newkey", "rsa:3072", "-nodes", "-sha256",
                        "-x509", "-days", "730", "-config", str(conf), "-keyout", str(private),
                        "-out", str(public)], env={"PATH": "/usr/bin:/bin", "HOME": str(root), "RANDFILE": str(root / "seed")},
                       check=True, timeout=30,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(public, private)
        publish(key, private.read_bytes(), create=True)
        publish(cert, public.read_bytes(), create=True)
    return dict(cert=str(cert), key=str(key))


def configure(args, home, path):
    if args.operation == "init":
        if os.path.lexists(path):
            raise AdminError("配置已存在，已保留原文件。")
        config = dict(home=str(home / "Library/Application Support/阅读助理"),
                      cloudRoot=str(home / "Library/Mobile Documents/com~apple~CloudDocs/阅读助理同步试点"),
                      projectRoot=str(home / "vaults/dev-brain-rag"),
                      bind="127.0.0.1", remote=False, port=7843, devices=[])
        if args.loopback_tls:
            validate(config)
            config["tls"] = loopback_tls(path.parent)
        publish(path, validate(config), create=True)
        print("已初始化本机回环配置，尚未授权设备或安装服务。")
        return
    config = json.loads(private_file(path))
    validate(config)
    devices = config["devices"]
    found = next((d for d in devices if d["id"] == args.device), None)
    if args.operation == "revoke":
        if found is None:
            raise AdminError("未找到该设备。")
        devices.remove(found)
        publish(path, validate(config))
        print("已撤销该设备，其他设备与资料不受影响。")
        return
    if found is not None:
        raise AdminError("设备已存在。更换令牌或范围前请先撤销旧授权。")
    if args.personal and (args.document or args.project):
        raise AdminError("个人工作区使用本人的完整范围，不能与限定资料混用。")
    if not args.personal and not args.document and not args.project:
        raise AdminError("请明确指定至少一份书架资料或一个项目。")
    token = secrets.token_urlsafe(32)
    devices.append(dict(id=args.device, documents=args.document, projects=args.project,
                        tokenHash=hashlib.sha256(token.encode()).hexdigest()))
    if args.personal:
        devices[-1]["personal"] = True
    publish(path, validate(config), token=token)
    print("已授权。令牌已复制到剪贴板，请粘贴到对应设备设置，随后清空剪贴板。")
    if args.personal and sum(1 for d in devices if d.get("personal")) == 1:
        print("首次接入个人工作区，请完全退出并重新打开 Mac 阅读助理。")


def job():
    if not SCRIPT.is_file():
        raise AdminError("未找到个人检索服务入口。")
    return dict(Label=LABEL, ProgramArguments=[node(), str(SCRIPT)], RunAtLoad=True,
                KeepAlive=dict(SuccessfulExit=False), ThrottleInterval=15, Umask=0o077,
                EnvironmentVariables=dict(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"))


def launch(*args):
    return subprocess.run(["/bin/launchctl", *args], capture_output=True, timeout=30,
                          check=args[0] != "print")


def manage(operation, home, config):
    domain = f"gui/{os.getuid()}"
    target = domain + "/" + LABEL
    plist = home / "Library/LaunchAgents" / (LABEL + ".plist")
    status = launch("print", target)
    loaded = status.returncode == 0
    if operation == "status":
        if not loaded:
            print("个人检索登录任务未加载。")
        elif b"state = running" in status.stdout:
            print("个人检索登录任务正在运行。")
        else:
            print("个人检索登录任务已加载，尚未处于运行状态。")
        return
    if operation in ("disable", "stop"):
        if operation == "disable":
            launch("disable", target)
        if loaded:
            launch("bootout", target)
        print("已停用登录自动启动并停止服务。" if operation == "disable" else "已停止本次登录的服务。")
        return

    validate(json.loads(private_file(config)))
    expected = job()
    if operation == "install":
        plist.parent.mkdir(parents=True, exist_ok=True)
        if os.path.lexists(plist):
            previous = plistlib.loads(private_file(plist))
            if not isinstance(previous, dict) or previous.get("Label") != LABEL:
                raise AdminError("登录任务标识不符，已保留原文件。")
        publish(plist, plistlib.dumps(expected))
    elif not plist.exists() or plistlib.loads(private_file(plist)) != expected:
        raise AdminError("登录任务未安装或路径已变化，请先执行 install。")
    if loaded and operation != "start":
        launch("bootout", target)
        loaded = False
    launch("enable", target)
    if loaded:
        launch("kickstart", target)
    else:
        launch("bootstrap", domain, str(plist))
    print("已启用个人检索登录任务。请通过 status 和手机测试连接核实服务。")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    commands.add_parser("init").add_argument("--loopback-tls", action="store_true",
                                            help="为专用私网网关生成仅限 Mac 回环的内部证书")
    for name in ("status", "start", "stop", "restart", "disable"):
        commands.add_parser(name)
    commands.add_parser("install").add_argument("--dry-run", action="store_true", help="仅预览登录任务")
    grant = commands.add_parser("grant")
    grant.add_argument("--device", required=True)
    grant.add_argument("--personal", action="store_true", help="本人设备，共用 Mac 讨论、创作及个人知识库读写")
    grant.add_argument("--document", action="append", default=[])
    grant.add_argument("--project", action="append", default=[])
    commands.add_parser("revoke").add_argument("--device", required=True)
    args = parser.parse_args(argv)
    if args.operation == "install" and args.dry_run:
        print(plistlib.dumps(job()).decode(), end="")
        return
    if sys.platform != "darwin":
        raise AdminError("个人检索登录任务需要 macOS。")
    home = Path.home()
    config = home / "Library/Application Support/ReadingRAG/config.json"
    if args.operation in ("status", "stop", "disable"):
        manage(args.operation, home, config)
        return
    with editing(config.parent):
        if args.operation in ("init", "grant", "revoke"):
            configure(args, home, config)
        else:
            manage(args.operation, home, config)


if __name__ == "__main__":
    try:
        main()
    except AdminError as error:
        sys.exit(str(error))
    except (OSError, ValueError, subprocess.SubprocessError, plistlib.InvalidFileException):
        sys.exit("操作失败，请检查本机配置、文件权限、剪贴板和登录任务状态。")
