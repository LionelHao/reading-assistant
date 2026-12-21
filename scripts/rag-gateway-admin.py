"""管理当前 macOS 账户的个人检索私网网关登录任务。"""
import argparse
import importlib.util
import os
from pathlib import Path
import plistlib
import stat
import subprocess
import sys
from xml.parsers.expat import ExpatError


# Share the file lock, atomic writes and launchctl wrapper without changing
# the personal retrieval service's label, entry point or configuration.
spec = importlib.util.spec_from_file_location("rag_admin", Path(__file__).resolve().with_name("rag-admin.py"))
admin = importlib.util.module_from_spec(spec)
spec.loader.exec_module(admin)
AdminError = admin.AdminError
LABEL = "io.github.lionelhao.reading-assistant.rag-gateway"
ROOT = Path("Library/Application Support/ReadingRAG")


def job(home):
    binary = home / ROOT / "gateway/rag-hub"
    return dict(Label=LABEL, ProgramArguments=[str(binary), "serve"], RunAtLoad=True,
                KeepAlive=dict(SuccessfulExit=False), ThrottleInterval=15, Umask=0o077,
                EnvironmentVariables=dict(HOME=str(home), PATH="/usr/bin:/bin"))


def check_directory(path):
    st = path.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022:
        raise AdminError("网关和登录任务目录应归当前账户所有，且仅该账户可写。")


def check_gateway(root):
    check_directory(root / "gateway")
    binary = (root / "gateway/rag-hub").lstat()
    if (not stat.S_ISREG(binary.st_mode) or binary.st_uid != os.getuid() or binary.st_nlink != 1
            or binary.st_mode & 0o7022 or not binary.st_mode & stat.S_IXUSR):
        raise AdminError("网关程序应为当前账户所有且可执行的普通文件，且仅该账户可写。")
    # Only check metadata here. The gateway owns its schema and private state.
    config = (root / "gateway.json").lstat()
    if (not stat.S_ISREG(config.st_mode) or config.st_uid != os.getuid() or config.st_nlink != 1
            or stat.S_IMODE(config.st_mode) != 0o600):
        raise AdminError("网关配置应为当前账户所有的 600 普通文件。")


def manage(operation, home):
    domain = f"gui/{os.getuid()}"
    target = domain + "/" + LABEL
    plist = home / "Library/LaunchAgents" / (LABEL + ".plist")
    status = admin.launch("print", target)
    # launchctl reports 113 when the named job is absent. A domain error
    # must not be mistaken for a successful stop or an uninstalled job.
    if status.returncode not in (0, 113):
        raise AdminError("无法查询当前账户的网关登录任务。")
    loaded = status.returncode == 0
    if operation == "status":
        if not loaded:
            print("网关登录任务未加载。")
        elif any(line.strip() == b"state = running" for line in status.stdout.splitlines()):
            print("网关登录任务正在运行。")
        else:
            print("网关登录任务已加载，尚未处于运行状态。")
        return
    if operation in ("disable", "stop"):
        if operation == "disable":
            admin.launch("disable", target)
        if loaded:
            admin.launch("bootout", target)
        print("已停用网关登录自动启动并停止网关。" if operation == "disable" else "已停止本次登录的网关。")
        return

    expected = job(home)
    if operation == "install":
        plist.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    exists = os.path.lexists(plist)
    if operation != "install" and not exists:
        raise AdminError("网关登录任务未安装，请先执行 install。")
    check_directory(plist.parent)
    if exists:
        try:
            previous = plistlib.loads(admin.private_file(plist))
        except (OSError, ValueError, ExpatError, plistlib.InvalidFileException) as error:
            raise AdminError("无法读取网关登录任务，已保留原文件。") from error
        if (not isinstance(previous, dict) or previous.get("Label") != LABEL
                or previous.get("ProgramArguments") != expected["ProgramArguments"]):
            raise AdminError("网关登录任务标识或程序不符，已保留原文件。")
        if operation != "install" and previous != expected:
            raise AdminError("网关登录任务已变化，请先执行 install。")
    if operation == "install":
        admin.publish(plist, plistlib.dumps(expected), create=not exists)
    if loaded and operation != "start":
        admin.launch("bootout", target)
        loaded = False
    admin.launch("enable", target)
    if loaded:
        admin.launch("kickstart", target)
    else:
        admin.launch("bootstrap", domain, str(plist))
    print("已启用网关登录任务。请通过 status 和手机测试连接核实服务。")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    for name in ("status", "start", "stop", "restart", "disable"):
        commands.add_parser(name)
    commands.add_parser("install").add_argument("--dry-run", action="store_true", help="仅预览网关登录任务")
    args = parser.parse_args(argv)
    home = Path.home()
    if args.operation == "install" and args.dry_run:
        print(plistlib.dumps(job(home)).decode(), end="")
        return
    if sys.platform != "darwin":
        raise AdminError("网关登录任务需要 macOS。")
    if args.operation in ("status", "stop", "disable"):
        manage(args.operation, home)
        return
    root = home / ROOT
    check_directory(root)
    with admin.editing(root):
        check_gateway(root)
        manage(args.operation, home)


if __name__ == "__main__":
    try:
        main()
    except AdminError as error:
        sys.exit(str(error))
    except (OSError, ValueError, subprocess.SubprocessError, plistlib.InvalidFileException):
        sys.exit("操作失败，请检查本机网关文件、权限和登录任务状态。")
