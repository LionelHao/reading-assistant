"""Register the installed Mac reader's incremental indexer for this login."""
import argparse
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile


def main():
    home = Path.home()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=home / 'Applications/阅读助理.app')
    parser.add_argument('--rag', type=Path, default=home / 'vaults/dev-brain-rag')
    parser.add_argument('--remove', action='store_true')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('登录任务需要 macOS。')
    label = 'io.github.lionelhao.reading-assistant.vault-index'
    domain = f'gui/{os.getuid()}'
    target = f'{domain}/{label}'
    plist = home / 'Library/LaunchAgents' / (label + '.plist')
    loaded = subprocess.run(['launchctl', 'print', target], capture_output=True).returncode == 0
    if args.remove:
        if loaded:
            subprocess.run(['launchctl', 'bootout', target], check=True)
        plist.unlink(missing_ok=True)
        return
    root = args.rag.resolve()
    python = root / '.venv/bin/python'
    script = args.app.resolve() / 'Contents/Resources/app/src/main/dev-brain-search.py'
    if not python.is_file() or not script.is_file():
        parser.error('未找到正式阅读助理或 dev-brain-rag 运行环境。')
    database = home / 'Library/Application Support/阅读助理/indexes/dev-brain.sqlite3'
    job = dict(Label=label, ProgramArguments=[str(python), '-B', str(script), 'poll', str(database)],
               EnvironmentVariables=dict(PYTHONPATH=str(root), PATH='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
                                         GH_PROMPT_DISABLED='1', GIT_TERMINAL_PROMPT='0'),
               RunAtLoad=True, StartInterval=60, ProcessType='Background')
    contents = plistlib.dumps(job)
    if plist.exists() and plist.read_bytes() == contents and loaded:
        return
    plist.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=plist.parent, delete=False) as draft:
        draft.write(contents)
    try:
        if loaded:
            subprocess.run(['launchctl', 'bootout', target], check=True)
        os.replace(draft.name, plist)
        subprocess.run(['launchctl', 'bootstrap', domain, str(plist)], check=True)
        subprocess.run(['launchctl', 'print', target], check=True, stdout=subprocess.DEVNULL)
    finally:
        Path(draft.name).unlink(missing_ok=True)


if __name__ == '__main__':
    main()
