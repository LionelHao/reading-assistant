import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('066 AC-3 新索引排除个人作品，旧快照检索先过滤，升级保留其他工作笔记', () => {
  // Stub source, tree and metadata access. No brainrag installation, mirror or user database is involved.
  execFileSync(
    'python3',
    [
      '-I',
      '-B',
      '-c',
      String.raw`
import json, runpy, sqlite3, sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path.cwd()))
sys.modules["brainrag"] = SimpleNamespace(index=SimpleNamespace(FORMAT="test"),
    source=SimpleNamespace(REPO="example/synthetic", allowed=lambda *args: True))
sys.modules["brainrag.chunks"] = SimpleNamespace(blueprint=None, markdown=None, terms=None)
import dev_brain_index as adapter
restrict = runpy.run_path("dev-brain-search.py")["restrict_snapshot"]

notes = ["20-Areas/个人作品/样稿/正文.md", "20-Areas/个人作品/样稿/历史版本/v001.md", "20-Areas/项目/笔记.md"]
prefs = dict(daily=True, inbox=True)
scope = dict(work=True, viewpoints=True, daily=True, inbox=True, current=True, shelf=True)
sha = "c" * 40
oid = "d" * 40
def tree(root, *args):
    assert args == ("ls-tree", "-rz", sha)
    return "".join(f"100644 blob {oid}\t{path}\0" for path in notes).encode()

adapter.git = tree
adapter.mirror_root = lambda: None
adapter.mirror_head = lambda _: sha
adapter.preferences = lambda _: prefs
assert adapter.entries_at(None, sha, prefs) == {notes[-1]: oid}
db = SimpleNamespace(exists=lambda: False)
meta = dict(sha=sha, format="test", layout="mirror-v2", files="3", chunks="3", preferences=json.dumps(prefs))
def old(_):
    conn = sqlite3.connect(":memory:")
    adapter.prepare_candidate(conn, db)
    conn.executemany("INSERT INTO meta VALUES (?,?)", meta.items())
    for path in notes:
        conn.execute("INSERT INTO files VALUES (?,?)", (path,oid))
        conn.execute("INSERT INTO chunks(id,path) VALUES (?,?)", (path,path))
        conn.execute("INSERT INTO ft(title,body) VALUES (?,?)", (path,"示例"))
    conn.commit()
    return conn

adapter.connect_readonly = old
for sources in (None, scope):
    with adapter.local_snapshot(db, sources) as (conn, _, auth, _, current):
        restrict(conn, auth, current)
        assert [r[0] for r in conn.execute("SELECT path FROM chunks")] == notes[-1:]
        assert conn.execute("SELECT COUNT(*) FROM main.chunks").fetchone()[0] == 3
conn = old(None)
stats = adapter.update_candidate(conn, None, sha, prefs, meta, "")
assert stats == dict(changedFiles=0, removedFiles=2, embeddedChunks=0)
assert [r[0] for r in conn.execute("SELECT path FROM chunks")] == notes[-1:]
assert [r[0] for r in conn.execute("SELECT title FROM ft")] == notes[-1:]
conn.close()
`,
    ],
    { cwd: new URL('../src/main/', import.meta.url) },
  );
});
