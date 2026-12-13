"""Offline regression suite for the reader's mirror adapter (uses the existing brainrag environment)."""
from array import array
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

MAIN = Path(__file__).resolve().parents[1] / "src/main"
sys.path.insert(0, str(MAIN))
import dev_brain_index as adapter
from brainrag import index
spec = importlib.util.spec_from_file_location("reader_search", MAIN / "dev-brain-search.py")
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


class MirrorTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "mirror"
        self.repo.mkdir()
        self.db = self.root / "private/reader.sqlite3"
        self.head = self.root / "head"
        self.calls = self.root / "calls"
        self.calls.touch()
        gh = self.root / "gh"
        gh.write_text("""#!/bin/sh
printf '1\\n' >> "$GH_TEST_CALLS"
case "$*" in
  'api --hostname github.com repos/LionelHao/dev-brain')
    printf '%s' '{"full_name":"LionelHao/dev-brain","private":true,"default_branch":"main"}';;
  'api --hostname github.com repos/LionelHao/dev-brain/commits/main')
    printf '{"sha":"%s"}' "$(cat "$GH_TEST_HEAD")";;
  *) exit 3;;
esac
""")
        gh.chmod(0o700)
        self.enter(patch.dict(os.environ, {
            "PATH": f"{self.root}:/usr/bin:/bin", "GH_TEST_HEAD": str(self.head), "GH_TEST_CALLS": str(self.calls),
            "DEVBRAIN_MIRROR_PATH": str(self.repo), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
        }))
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "user.name", "Synthetic fixture")
        self.git("remote", "add", "origin", adapter.ORIGIN)
        self.digest = self.enter(patch.object(index, "model_digest", return_value="fixture-model"))
        self.embed = self.enter(patch.object(index, "embed", side_effect=lambda texts: [
            array("f", [1.0] + [0.0] * 1023) for text in texts
        ]))

    def enter(self, manager):
        result = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        return result

    def git(self, *args):
        return subprocess.check_output(["git", "-C", self.repo, *args], text=True).strip()

    def put(self, name, text):
        file = self.repo / name
        file.parent.mkdir(exist_ok=True, parents=True)
        file.write_text(text, encoding="utf-8")

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "--allow-empty", "-qm", "synthetic change")
        sha = self.git("rev-parse", "HEAD")
        self.head.write_text(sha)
        return sha

    def prefs(self, daily, inbox):
        (self.db.parent / "dev-brain-preferences.json").write_text(json.dumps(dict(daily=daily, inbox=inbox)))

    def test_incremental_versions_and_search(self):
        homepage = "10-Projects/comet/comet.md"
        note = "30-Knowledge/recipe.md"
        self.put(homepage, "# Comet\nProject landing page")
        self.put(note, "# Alpha\nUnique salt\n## Stable\nConstant step")
        self.commit()
        self.assertEqual(adapter.refresh(self.db)["embeddedChunks"], 3)
        rows = reader.evidence_for_query(self.db, "Unique salt", "", False, "查知识库里 comet 的 Unique salt")
        self.assertIn(note, [row["path"] for row in rows])
        scoped = reader.evidence_for_query(self.db, "comet", "", False, "只在 comet 项目里查")
        self.assertEqual({homepage}, {row["path"] for row in scoped})

        self.calls.write_text("")
        self.assertEqual(adapter.refresh(self.db, poll=True)["changedFiles"], 0)
        self.assertEqual(self.calls.read_text(), "")
        self.put(note, "# Alpha\nUnique rosemary\n## Stable\nConstant step")
        version = self.commit()
        self.put(note, "# Alpha\nUNCOMMITTED PRIVATE DRAFT")
        stats = adapter.refresh(self.db)
        self.assertEqual((stats["changedFiles"], stats["embeddedChunks"]), (1, 1))
        hits = reader.evidence_for_query(self.db, "rosemary", "", False)
        self.assertTrue(any("rosemary" in r["text"] and version in r["url"] for r in hits))
        self.assertNotIn("PRIVATE DRAFT", str(hits))
        (self.repo / note).rename(self.repo / "30-Knowledge/renamed.md")
        self.put("30-Knowledge/renamed.md", "# Alpha\nUnique rosemary\n## Stable\nConstant step")
        self.commit()
        moved = adapter.refresh(self.db)
        self.assertEqual((moved["changedFiles"], moved["removedFiles"]), (1, 1))
        hits = reader.evidence_for_query(self.db, "rosemary", "", False)
        self.assertNotIn(note, [r["path"] for r in hits])
        self.assertIn("30-Knowledge/renamed.md", [r["path"] for r in hits])
        (self.repo / homepage).unlink()
        (self.repo / "30-Knowledge/renamed.md").unlink()
        self.commit()
        self.assertEqual(adapter.refresh(self.db)["chunks"], 0)
        self.assertEqual(reader.evidence_for_query(self.db, "rosemary", "", False), [])
        self.assertEqual(adapter.refresh(self.db)["changedFiles"], 0)

    def test_independent_permissions_and_mobile_snapshot(self):
        self.put("10-Projects/comet/comet.md", "Project EVIDENCE")
        self.put("Daily/day.md", "Diary EVIDENCE")
        self.put("00-Inbox/note.md", "Inbox EVIDENCE")
        (self.repo / "10-Projects/comet/link.md").symlink_to("../../Daily/day.md")
        self.commit()
        self.assertEqual(adapter.refresh(self.db)["files"], 1)
        for daily, inbox, expected in [(True, False, "Daily/day.md"), (False, True, "00-Inbox/note.md")]:
            self.prefs(daily, inbox)
            with self.assertRaises(adapter.SnapshotUnavailable):
                reader.evidence_for_query(self.db, "EVIDENCE", "", False)
            self.assertEqual(adapter.refresh(self.db)["files"], 2)
            hits = reader.evidence_for_query(self.db, "EVIDENCE", "", False)
            self.assertEqual({r["path"] for r in hits}, {"10-Projects/comet/comet.md", expected})
            self.assertEqual({r["path"] for r in reader.export_projects(self.db)["rows"]},
                             {"10-Projects/comet/comet.md"})
        self.prefs(False, False)
        adapter.refresh(self.db)
        self.assertEqual(adapter.metadata(self.db)["files"], "1")

    def test_automatic_scope_before_ranking_and_interview_matching(self):
        work = "30-Knowledge/面试问答.md"
        viewpoint = "20-Areas/观点/面试笔记.md"
        project = "10-Projects/comet/观点/面试记录.md"
        daily = "Daily/面试问答.md"
        inbox = "00-Inbox/面试题.md"
        homepage = "10-Projects/comet/comet.md"
        paths = [work, viewpoint, project, daily, inbox,
                 "20-Areas/阅读/书籍/面试问答.md", "10-Projects/comet/讨论/面试问答.md"]
        for n, path in enumerate(paths):
            self.put(path, f"# TrimGauge 如何工作？\n资料 {n}\n## 参考答案\n简述 {n}")
        self.put(homepage, "# 项目介绍\n" + "Homepage TrimGauge " * 8)
        # Denied files outnumber the lexical/vector top K. A late output filter
        # alone could allow them to displace the one authorized work note.
        for i in range(50):
            self.put(f"20-Areas/阅读/书籍/面试库/{i}.md", "# TrimGauge 如何工作？\nTrimGauge")
        self.commit()
        self.db.parent.mkdir()
        self.prefs(True, True)
        adapter.refresh(self.db)
        base = dict(current=True, shelf=True, work=False, viewpoints=False, daily=False, inbox=False)

        def query(scope, hint=""):
            return reader.main("search", str(self.db), "TrimGauge", "", "false", hint,
                               json.dumps({**base, **scope}))

        for source, expected in [
            ("work", {work}), ("viewpoints", {viewpoint, project}), ("daily", {daily}), ("inbox", {inbox})
        ]:
            ordinary = query({source: True})
            self.assertEqual({r["path"] for r in ordinary}, expected | ({homepage} if source == "work" else set()))
            questions = query({source: True}, "找接近的面试题")
            self.assertEqual({r["path"] for r in questions}, expected)
            self.assertTrue(all("简述" in r["text"] and r["interviewQuestion"] for r in questions))
        self.assertEqual(query({}), [])
        self.assertEqual(query({}, "找接近的面试题"), [])
        overview = query({"viewpoints": True}, "comet 项目主页")
        self.assertEqual({r["path"] for r in overview}, {project})
        # The temporary scope must not mutate the published index or explicit retrieval.
        self.assertIn(homepage, {r["path"] for r in reader.evidence_for_query(self.db, "comet", "", True)})
        self.prefs(False, False)
        adapter.refresh(self.db)
        self.assertEqual(query({"daily": True, "inbox": True}), [])
        self.assertEqual(query({"daily": True, "inbox": True}, "找接近的面试题"), [])
        for bad in [None, {}, {**base, "work": 1}, {**base, "extra": True}]:
            with self.assertRaises(ValueError):
                reader.main("search", str(self.db), "TrimGauge", "", "false", "", json.dumps(bad))

    def test_automatic_scope_lexical_fallback(self):
        self.put("30-Knowledge/work.md", "Birdhouse")
        self.put("20-Areas/观点/idea.md", "Birdhouse")
        self.commit()
        self.digest.side_effect = OSError("offline")
        adapter.refresh(self.db)
        scope = dict(current=False, shelf=False, work=False, viewpoints=True, daily=False, inbox=False)
        rows = reader.evidence_for_query(self.db, "Birdhouse", "", False, sources=scope)
        self.assertEqual([r["path"] for r in rows], ["20-Areas/观点/idea.md"])
        with patch.object(index.source, "head", side_effect=[self.head.read_text(), "f" * 40]):
            with self.assertRaises(adapter.SnapshotUnavailable):
                reader.evidence_for_query(self.db, "Birdhouse", "", False, sources=scope)

    def test_failure_recovery_and_vector_upgrade(self):
        self.put("30-Knowledge/a.md", "alpha")
        old = self.commit()
        self.digest.side_effect = OSError("offline")
        self.assertEqual(adapter.refresh(self.db)["embeddedChunks"], 0)
        self.digest.side_effect = None
        self.assertEqual(adapter.refresh(self.db, poll=True)["embeddedChunks"], 1)
        self.put("30-Knowledge/b.md", "beta")
        new = self.commit()
        self.head.write_text(old)
        with self.assertRaises(adapter.SnapshotUnavailable):
            adapter.refresh(self.db)
        self.assertEqual(adapter.metadata(self.db)["sha"], old)
        self.assertTrue(adapter.status(self.db)["error"])
        with self.assertRaises(adapter.SnapshotUnavailable):
            reader.evidence_for_query(self.db, "alpha", "", False)
        self.head.write_text(new)
        with patch.object(adapter.source, "head", side_effect=[new, old]), self.assertRaises(adapter.SnapshotUnavailable):
            adapter.refresh(self.db)
        self.assertEqual(adapter.metadata(self.db)["sha"], old)
        self.assertFalse(list(self.db.parent.glob(".*.candidate-*")))
        self.assertIsNone(adapter.refresh(self.db, poll=True)["error"])
        self.assertEqual(adapter.metadata(self.db)["sha"], new)
        self.head.write_text(old)
        with self.assertRaises(ValueError):
            reader.evidence_for_query(self.db, "beta", "", False)
        self.head.write_text(new)
        self.digest.side_effect = OSError("offline")
        self.put("30-Knowledge/c.md", "gamma")
        self.commit()
        self.assertEqual(adapter.refresh(self.db)["embeddedChunks"], 0)
        self.digest.side_effect = None
        self.assertEqual(adapter.refresh(self.db)["embeddedChunks"], 1)
        self.digest.return_value = "new-model"
        self.assertEqual(adapter.refresh(self.db)["embeddedChunks"], 3)

    def test_legacy_index_reuses_vectors(self):
        name = "30-Knowledge/legacy.md"
        body = "# Steps\nExisting searchable text"
        self.put(name, body)
        sha = self.commit()
        self.db.parent.mkdir()
        with closing(sqlite3.connect(self.db)) as conn, patch.object(index.source, "contents", return_value=[(name, body)]):
            index.build(conn, sha, [(name, "unused")], False, "fixture-model")
        self.assertEqual(adapter.refresh(self.db)["embeddedChunks"], 0)
        self.assertEqual(len(reader.evidence_for_query(self.db, "searchable", "", False)), 1)
        new = self.commit()
        before = self.embed.call_count
        self.assertEqual(adapter.refresh(self.db)["changedFiles"], 0)
        self.assertEqual(self.embed.call_count, before)
        rows = reader.evidence_for_query(self.db, "searchable", "", False)
        self.assertIn(new, rows[0]["url"])

    def test_interview_search_keeps_original_questions_and_fixed_locations(self):
        bank = "30-Knowledge/航行面试问答.md"
        topic = "阵风 调帆"
        hint = "看下资料库里有没有接近这段话的面试题，有的话把完整的题目和答案给我"
        self.put(bank, "# 航行面试\n## 阵风中如何调帆？\n先放松主帆。\n"
                       "## 调帆时如何辨别风向？\n### 参考答案\n观察风向标。\n")
        self.put("30-Knowledge/调帆笔记.md", "# 调帆\n阵风中的调帆步骤。")
        self.put("Daily/面试问答.md", "# 阵风中如何调帆？\n未授权日记")
        for i in range(12):
            self.put(f"20-Areas/阅读/书籍/航行面试/讨论/session/第{i:04d}轮.md",
                     "# 阵风中如何调帆？\n旧对话里推测的答案。")
        sha = self.commit()
        adapter.refresh(self.db)
        rows = reader.evidence_for_query(self.db, topic, "", False, hint)
        self.assertEqual({row["path"] for row in rows}, {bank})
        self.assertEqual({row["locator"] for row in rows}, {"L2-L3", "L4-L6"})
        self.assertTrue(all(row["interviewQuestion"] for row in rows))
        for row in rows:
            self.assertIn(sha, row["url"])
            self.assertTrue(row["url"].endswith("#" + row["locator"]))
        self.assertEqual({row["text"] for row in rows},
                         {"## 阵风中如何调帆？\n先放松主帆。", "## 调帆时如何辨别风向？\n### 参考答案\n观察风向标。"})
        ordinary = reader.evidence_for_query(self.db, "调帆笔记", "", False)
        self.assertIn("30-Knowledge/调帆笔记.md", {row["path"] for row in ordinary})
        self.assertTrue(all("interviewQuestion" not in row for row in ordinary))

    def test_interview_lexical_fallback_and_unrelated_vectors(self):
        self.put("30-Knowledge/航行面试问答.md", "# 航行面试\n## TrimGauge 是怎样工作的？\n仪表读取张力。")
        self.commit()
        self.digest.side_effect = OSError("offline")
        adapter.refresh(self.db)
        hint = "去知识库里找相关的面试题"
        lexical = reader.evidence_for_query(self.db, "TrimGauge", "", False, hint)
        self.assertEqual(len(lexical), 1)
        self.assertEqual(reader.evidence_for_query(self.db, "orbit blue", "", False, hint), [])
        self.digest.side_effect = None
        adapter.refresh(self.db)
        self.embed.side_effect = lambda texts: [array("f", [0.0, 1.0] + [0.0] * 1022) for _ in texts]
        self.assertEqual(reader.evidence_for_query(self.db, "TrimGauge", "", False, hint), lexical)
        self.assertEqual(reader.evidence_for_query(self.db, "orbit blue", "", False, hint), [])
        new_sha = "f" * 40
        with patch.object(index.source, "head", side_effect=[self.head.read_text(), new_sha]):
            with self.assertRaises(adapter.SnapshotUnavailable):
                reader.evidence_for_query(self.db, "TrimGauge", "", False, hint)

    def test_long_interview_answer_stays_within_question_and_marks_clipping(self):
        bank = "30-Knowledge/面试题.md"
        lines = ["平衡桅杆。" * 75 for _ in range(6)]
        prompt = "# 航行面试\n## 怎样调平？\n"
        self.put(bank, prompt + "\n".join(lines) + "\n## 另一项议题\n其他答案")
        self.commit()
        adapter.refresh(self.db)
        hit = reader.evidence_for_query(self.db, "调平 面试题", "", False)[0]
        self.assertEqual(hit["text"], "## 怎样调平？\n" + "\n".join(lines))
        self.assertEqual(hit["locator"], "L2-L8")
        self.put(bank, prompt + "\n".join(lines * 3))
        self.commit()
        adapter.refresh(self.db)
        hit = reader.evidence_for_query(self.db, "调平 面试题", "", False)[0]
        self.assertEqual(len(hit["text"]), 4000)
        self.assertTrue(hit["text"].endswith("〔摘录已截断，完整内容请查看出处〕"))


if __name__ == "__main__":
    unittest.main()
