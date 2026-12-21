"""Build the reader's real incremental index and mobile snapshot in an empty test directory."""
from array import array
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

MAIN = Path(__file__).resolve().parents[1] / "src/main"
sys.path.insert(0, str(MAIN))
import dev_brain_index as adapter
from brainrag import index

spec = importlib.util.spec_from_file_location("reader", MAIN / "dev-brain-search.py")
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args], text=True).strip()


def commit(repo):
    git(repo, "add", "-A")
    git(repo, "commit", "-qm", "synthetic input")
    return git(repo, "rev-parse", "HEAD")


def vector(direction):
    values = array("f", [0.0] * 1024)
    values[direction] = 1.0
    return values


def publish(repo, db):
    def encode(inputs):
        return [vector(int("semantic" in text)) for text in inputs]
    # A non-digest marker makes real Ollama calls impossible even for subsequent CLI searches.
    with (patch.object(adapter.source, "head", return_value=adapter.mirror_head(repo)),
          patch.object(index, "model_digest", return_value="fixture-only"),
          patch.object(index, "embed", side_effect=encode)):
        return adapter.refresh(db)


def build(root):
    if not root.is_dir() or any(root.iterdir()):
        raise ValueError("Expected an empty temporary directory")
    repo = root / "mirror"
    repo.mkdir()
    os.environ.update(DEVBRAIN_MIRROR_PATH=str(repo), GIT_CONFIG_NOSYSTEM="1",
                      GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="")
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "config", "user.name", "Synthetic fixture")
    git(repo, "remote", "add", "origin", adapter.ORIGIN)
    files = {
        "10-Projects/Orbit/Orbit.md": "# Orbit\ncomet orbit authorized passage",
        "10-Projects/Orbit/near.md": "# Nearby\nsemantic neighbor",
        "10-Projects/小舟 09/小舟 09.md": "# 小舟简介\ncomet boat 小舟计划",
        "10-Projects/Orbit/讨论/thread.md": "comet private transcript",
        "10-Projects/Orbit/观点/draft.md": "comet private idea",
        "10-Projects/Orbit/sub/观点/old.md": "comet private legacy idea",
        "10-Projects/Orbit/sub/写作草稿/draft.md": "comet private writing",
        "10-Projects/Orbit/Daily/today.md": "comet private project journal",
        "10-Projects/Orbit/00-Inbox/work.md": "comet private project inbox",
        "10-Projects/个人作品/finished.md": "comet private document",
        "20-Areas/other.md": "comet private area",
        "30-Knowledge/extra.md": "comet private extra",
        "Daily/today.md": "comet private journal",
        "00-Inbox/new.md": "comet private inbox",
    }
    # Private hits would dominate both lanes if authorization happened only after ranking.
    for i in range(45):
        files[f"10-Projects/Orbit/讨论/comet{i}.md"] = "comet comet comet private semantic"
    for path, text in files.items():
        target = repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    commit(repo)
    db = root / "home/indexes/dev-brain.sqlite3"
    db.parent.mkdir(parents=True)
    (db.parent / "dev-brain-preferences.json").write_text('{"daily":true,"inbox":true}', encoding="utf-8")
    publish(repo, db)
    directory = root / "cloud/books-v1"
    (directory / "excluded").mkdir(parents=True)
    data = json.dumps(reader.export_projects(db), ensure_ascii=False, separators=(",", ":")).encode()
    (directory / "rag-v1.json").write_bytes(data)
    manifest = dict(version=1, books=[], projects=hashlib.sha256(data).hexdigest())
    (directory / "catalog.json").write_text(json.dumps(manifest), encoding="utf-8")
    return repo, db


if __name__ == "__main__":
    build(Path(sys.argv[1]).resolve(strict=True))
