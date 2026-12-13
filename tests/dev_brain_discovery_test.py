"""037 AC-2/3/5. Only synthetic Git snapshots and fake query/document vectors."""
from array import array
from contextlib import closing
import json
import math
import os
from pathlib import Path
import shlex
import shutil
import sqlite3
import subprocess
import sys
import unittest
from unittest.mock import patch

import dev_brain_incremental_test as fixture
from dev_brain_recall_test import CURRENT, record
import dev_brain_query_vector as local
import dev_brain_rounds as rounds
from dev_brain_recall import recall

A = "这一章再读一次，我怎么知道自己读得更深了？"
B = "这八小节我愿意每天练，因为回放能听见哪一个音变稳了。"
C = "同一页我隔月写了两次批注，才看出我换了理由。"
D = "“读得更深”出现在这一章的第几页？"
E = "为什么不同版本的封面颜色会不一样？"
DIGEST = "a" * 64


def uid(n):
    return f"12345678-eeee-cccc-8888-{n:012x}"


def filename(n, seq=1, book=None):
    version = n if book is None else book
    return f"20-Areas/阅读/书籍/样本-{version:012x}/讨论/{uid(n)}/第{seq:04d}轮.md"


def vector(x=1.0, y=0.0):
    return array("f", [x, y] + [0] * 1022)


def encode(texts):
    def embedding(s):
        if A in s or B in s or D in s or E in s:
            return vector()
        if C in s:
            return vector(0.8, 0.6)
        return vector(0, 1)
    return [embedding(s) for s in texts]


class DiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.node = shutil.which("node")
        self.m = fixture.MirrorTest()
        self.addCleanup(self.m.doCleanups)
        self.m.setUp()
        self.db = self.m.db
        self.m.embed.side_effect = encode
        self.m.digest.return_value = DIGEST
        self.connection = self.m.enter(patch.object(local, "HTTPConnection",
                                                    side_effect=AssertionError("No real calls")))

    def refresh(self):
        self.m.commit()
        changes = fixture.adapter.refresh(self.db)
        self.m.calls.write_text("")
        self.m.embed.reset_mock()
        self.m.digest.reset_mock()
        return changes

    def populate(self):
        for i, (text, year) in enumerate([(A, 2022), (B, 2024), (C, 2025)], 1):
            self.m.put(filename(i), record(1, text, "请继续。", created=f"{year}-06-01"))

    def review(self, query="", **options):
        return recall(self.db, query, CURRENT, True, False, [], {"reflection": True, **options})

    def paths(self, query="", **options):
        return [r["path"] for r in self.review(query, **options) if r["matched"]]

    def metadata(self, database):
        with closing(sqlite3.connect(database)) as conn:
            return (conn.execute("SELECT * FROM reading_rounds ORDER BY path").fetchall(),
                    conn.execute("SELECT * FROM reading_blocks ORDER BY chunk").fetchall())

    def test_incremental_projection_rebuild_migration_and_failure(self):
        self.populate()
        self.refresh()
        initial = self.metadata(self.db)
        self.assertEqual(len(initial[0]), 3)
        self.assertEqual([r[2] for r in initial[1]].count("reader"), 3)
        self.assertEqual([r[2] for r in initial[1]].count("partner"), 3)
        self.assertNotIn(A, str(initial))
        with patch.object(rounds, "register", wraps=rounds.register) as update:
            fixture.adapter.refresh(self.db, poll=True)
            update.assert_not_called()
            self.m.put(filename(1), record(1, A, "更正回复", created="2023-01-01"))
            self.refresh()
            self.assertEqual([args.args[1] for args in update.call_args_list], [filename(1)])
        self.assertEqual(self.metadata(self.db)[0][0][4], "2023-01-01")
        (self.m.repo / filename(2)).unlink()
        (self.m.repo / filename(3)).unlink()
        self.m.put(filename(3, book=33), record(1, C, "请继续。", created="2025-06-01"))
        self.refresh()
        snapshot = self.metadata(self.db)
        self.assertEqual({r[0] for r in snapshot[0]}, {filename(1), filename(3, book=33)})
        rebuilt = self.db.with_name("fresh.sqlite3")
        fixture.adapter.refresh(rebuilt)
        self.assertEqual(snapshot, self.metadata(rebuilt))
        with closing(sqlite3.connect(self.db)) as conn:
            conn.executescript("""
                DROP TABLE reading_blocks;
                DROP TABLE reading_rounds;
                UPDATE meta SET value='mirror-v1' WHERE key='layout';
            """)
        self.m.embed.reset_mock()
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.review()
        self.assertEqual(fixture.adapter.refresh(self.db)["embeddedChunks"], 0)
        self.m.embed.assert_not_called()
        self.assertEqual(snapshot, self.metadata(self.db))
        self.m.put(filename(2), record(1, B, "新回复"))
        self.m.commit()
        with patch.object(rounds, "register", side_effect=ValueError("synthetic")), self.assertRaises(ValueError):
            fixture.adapter.refresh(self.db)
        self.assertEqual(snapshot, self.metadata(self.db))
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.review()
        fixture.adapter.refresh(self.db)
        self.assertEqual(len(self.metadata(self.db)[0]), 3)

    def test_across_books_noise_timestamps_and_eligibility(self):
        self.populate()
        previous = 0
        for count in (3, 30, 300):
            for n in range(previous, count):
                self.m.put(filename(n + 10, book=1), record(1, D + str(n), B))
            previous = count
            self.refresh()
            rows = self.review()
            self.assertEqual([r["path"] for r in rows], [filename(1), filename(2), filename(3)])
            self.assertIn("跨年", rows[0]["reason"])
            self.assertNotIn("original", str(rows))
            self.assertNotIn(B, str(rows))
            self.assertEqual(self.m.calls.read_text(), "")
            self.m.embed.assert_not_called()
            self.m.digest.assert_not_called()
        self.assertEqual(self.paths(**{"from": "2022-06-01", "to": "2024-06-01"}), [filename(1), filename(2)])
        self.assertEqual(self.paths(allowVersions=[]), [])
        self.assertEqual(self.paths(allowVersions=["000000000001"]), [filename(1)])
        self.assertNotIn(filename(2), self.paths(exclude=[uid(2)], marks=[uid(2)]))
        self.assertNotIn(filename(2), self.paths(denyVersions=["000000000002"], preferred=[uid(2)]))
        topic = "怎么知道自己读得更深了？"
        self.assertEqual(self.paths(topic, queryEmbedding=False), [filename(1)])
        self.assertEqual(self.paths(topic, preferred=[uid(1), uid(2)], queryEmbedding=False),
                         [filename(1), filename(2)])
        with patch.object(local, "local_query", return_value=vector()):
            self.assertEqual(self.paths(topic), [filename(1), filename(2), filename(3)])
        self.assertIn(filename(10, book=1), self.paths(topic, marks=[uid(10)], queryEmbedding=False))
        self.assertTrue(self.paths("“读得更深”出现在第几页？", exclude=[uid(1)], queryEmbedding=False))
        # Unlike a page lookup, this is a real question whose document vector
        # is spuriously close to A because they share a title.
        self.m.put(filename(4, book=1), record(1, E, "其他版本", created="2024-08-01"))
        self.refresh()
        self.assertEqual(self.paths(), [filename(1), filename(2), filename(3)])
        self.connection.assert_not_called()

    def test_first_review_pairs_choices_across_books_but_never_borrows_a_motive(self):
        self.m.digest.side_effect = OSError("offline")
        one = "我决定改写这段旋律，因为排练前我给旧版本留了备份。"
        two = "我拒绝撤回那份协议，退款也无法挽回协作者的时间。"
        self.m.put(filename(1), record(1, "这是第几页？", two))
        self.m.put(filename(2), record(1, one, "请继续。", created="2021-06-03"))
        self.m.put(filename(3), record(1, two, "请继续。", created="2024-07-03"))
        self.m.put(filename(4), record(1, "假如我决定抹掉旧版本，备份还能恢复。", one))
        self.m.put(filename(5), record(1, "书里那个人说“我决定改写剧本，因为备份还在。”", two))
        self.refresh()
        rows = self.review()
        self.assertEqual([r["path"] for r in rows], [filename(2), filename(3)])
        self.assertTrue(all(r["reason"] == "有待对照的读者选择" for r in rows))
        self.assertNotIn(one, str(rows))
        self.assertNotIn(two, str(rows))
        self.assertEqual(self.paths(exclude=[uid(2)]), [])
        self.assertEqual(self.paths(to="2022-01-01"), [])
        self.assertEqual(self.paths(marks=[uid(2)]), [filename(2)])
        self.connection.assert_not_called()

    def test_first_review_rejects_repetition_and_vocabulary_only(self):
        self.m.digest.side_effect = OSError("offline")
        phrase = "我同意改写校歌，因为档案里有原稿。"
        for n, line in enumerate([phrase, phrase, "我以为删除的文件还有备份。", "我去看了修复后的雕塑。",
                                  "我决定给书改个名字。", "我明天想知道天气。"], 1):
            self.m.put(filename(n), record(1, line, phrase))
        self.refresh()
        self.assertEqual(self.paths(), [])
        self.connection.assert_not_called()

    def test_unrelated_questions_are_suggested_individually(self):
        self.m.put(filename(1), record(1, A, "回复。"))
        self.m.put(filename(2), record(1, "英雄为什么拒绝回乡？", "回复。"))
        self.refresh()
        for vectors in (True, False):
            if not vectors:
                self.m.digest.side_effect = OSError("offline")
                self.refresh()
            rows = self.review()
            self.assertEqual([r["path"] for r in rows], [filename(1), filename(2)])
            self.assertEqual({r["reason"] for r in rows}, {"可单独回看的提问"})

    def test_change_speaker_only_and_correct_later(self):
        self.populate()
        self.refresh()
        self.assertIn(filename(2), self.paths())
        for n in range(1, 11):
            self.m.put(filename(2, n), record(n, "继续", B))
        self.m.put(filename(1, 2), record(2, "我想更正先前的说法。", "明白。", created="2023-01-01"))
        self.m.put(filename(1, 3), record(3, "我又改口了。", "明白。", created="2026-01-01"))
        self.refresh()
        self.assertNotIn(filename(2), self.paths())
        self.assertNotIn(filename(2), self.paths("回放能听见", queryEmbedding=False))
        self.assertEqual(recall(self.db, "回放能听见", CURRENT, False, False, [], {"queryEmbedding": False}), [])
        rows = self.review(to="2025-12-31")
        self.assertEqual([r["path"] for r in rows if uid(1) in r["path"]], [filename(1), filename(1, 2)])
        self.assertNotIn(filename(1, 3), [r["path"] for r in rows])

    def test_empty_single_mark_and_unavailable_vectors(self):
        self.m.digest.side_effect = OSError("offline")
        self.m.put(filename(1), record(1, A, "请继续。"))
        self.m.put(filename(2), record(1, B, "请继续。"))
        self.m.put(filename(3), record(1, "你说呢？", A))
        self.refresh()
        self.assertEqual(self.paths(), [filename(1)])
        self.assertEqual(self.paths(marks=[uid(1)]), [filename(1)])
        self.assertEqual(self.paths(marks=[uid(2)], exclude=[uid(1)]), [filename(2)])
        self.assertEqual(self.paths(exclude=[uid(1)]), [])
        self.assertEqual(self.paths("每天练"), [filename(2)])
        self.assertEqual(self.paths(to="2021-12-31", preferred=[uid(1)]), [])
        self.connection.assert_not_called()

    def test_verified_subset_only_frozen_path_and_each_session_limit(self):
        for n in range(1, 5):
            for seq in range(1, 4):
                text = A if seq == 1 else "我更正先前的说法。" if seq == 3 else "后来遇见什么？"
                self.m.put(filename(n, seq), record(seq, text, "合成答复。"))
        self.refresh()
        preview = self.review()
        self.assertEqual(len(preview), 9)
        self.assertEqual(sum(r["matched"] for r in preview), 3)
        for subset in (preview, preview[:3] + preview[6:]):
            paths = [r["path"] for r in subset]
            opts = dict(reflection=True, matched=[r["path"] for r in subset if r["matched"]])
            with patch("dev_brain_recall.discover", side_effect=AssertionError("No reranking")):
                result = fixture.reader.main("recall", str(self.db), "", CURRENT, "true", json.dumps(paths),
                                             json.dumps(opts))
            self.assertEqual([r["path"] for r in result], paths)
            self.assertTrue(all("original" in r for r in result))
            self.assertEqual([r["path"] for r in result if r["matched"]], opts["matched"])
            with self.assertRaises(fixture.adapter.SnapshotUnavailable):
                recall(self.db, "", CURRENT, True, True, paths, {**opts, "exclude": [uid(1)]})
        for paths in [[filename(i) for i in range(4)], [filename(1, i) for i in range(1, 5)],
                      [filename(1)] * 2, ["../other"]]:
            with self.assertRaises(ValueError):
                recall(self.db, "", CURRENT, True, True, paths, {"reflection": True})
        for opts in ({"from": "2024-02-31"}, {"to": "20200101"}, {"exclude": [12]},
                     {"allowVersions": ["*"]}, {"reflection": 1}, {"matched": [filename(1)]},
                     {"queryEmbedding": "yes"}, {"unknown": "value"},
                     {"from": "2025-01-01", "to": "2023-12-31"}):
            with self.assertRaises(ValueError):
                self.review(**opts)

    def test_research_priority_respects_scope_and_keeps_later_correction(self):
        # 045 AC-3/4. The precise observation outranks both the first turn of
        # its thread and the other high-scoring threads; it cannot grant access.
        self.populate()
        later = "我想更正那段经历，后来决定留在原来的岗位。"
        for n, text in enumerate([A, "先看看再说。", "我申请了停薪留职，才敢试一试。", "继续。", later], 1):
            self.m.put(filename(4, n), record(n, text, "请继续。", created=f"2026-01-0{n}"))
        self.refresh()
        priority = [{"session": uid(4), "round": 3}]
        for query in ("", "怎么知道自己读得更深了？"):
            rows = self.review(query, preferred=[uid(4)], priority=priority, queryEmbedding=False)
            self.assertEqual([r["path"] for r in rows if r["matched"]][0], filename(4, 3))
            self.assertEqual([r["path"] for r in rows if uid(4) in r["path"]],
                             [filename(4, 3), filename(4, 4), filename(4, 5)])
            self.assertLessEqual(len([r for r in rows if r["matched"]]), 3)
            self.assertNotIn("original", str(rows))
            self.assertNotIn(later, str(rows))
        for scope in ({"allowVersions": []}, {"denyVersions": ["000000000004"]},
                      {"exclude": [uid(4)]}, {"to": "2025-12-31"}, {"from": "2026-01-06"}):
            rows = self.review(priority=priority, preferred=[uid(4)], **scope)
            self.assertFalse(any(uid(4) in row["path"] for row in rows), scope)
        bounded = self.review(priority=priority, to="2026-01-04")
        self.assertNotIn(filename(4, 5), [row["path"] for row in bounded])
        self.assertEqual(self.m.calls.read_text(), "")
        self.connection.assert_not_called()
        self.m.embed.assert_not_called()

        paths = [filename(4, n) for n in (3, 4, 5)]
        options = dict(reflection=True, priority=priority, matched=[filename(4, 3)])
        with patch("dev_brain_recall.discover", side_effect=AssertionError("No reranking")):
            chosen = recall(self.db, "", CURRENT, True, True, paths, options)
            self.assertEqual([row["path"] for row in chosen], paths)
            self.assertIn(later, chosen[-1]["original"])
            with self.assertRaises(fixture.adapter.SnapshotUnavailable):
                recall(self.db, "", CURRENT, True, True, paths, {**options, "exclude": [uid(4)]})

    def test_research_priority_rejects_bad_refs_and_non_reflection(self):
        ref = {"session": uid(4), "round": 3}
        for bad in (None, ref, [ref] * 4, [None], [{"session": uid(4)}], [{**ref, "original": A}],
                    [{**ref, "session": "../unsafe"}], [{**ref, "round": True}], [{**ref, "round": 0}],
                    [{**ref, "round": "2"}], [{**ref, "round": 10**9}]):
            with self.assertRaises(ValueError):
                self.review(priority=bad)
        for options in ({"priority": [ref]}, {"priority": [ref], "reflection": False}):
            with self.assertRaises(ValueError):
                recall(self.db, "为什么", CURRENT, False, False, [], options)

    def test_current_query_embedding_and_lexical_degradation(self):
        self.populate()
        self.refresh()
        with patch.object(local, "local_query", return_value=vector()) as query:
            self.assertIn(filename(2), self.paths("如何发现进步的迹象？"))
            query.assert_called_once_with("如何发现进步的迹象？", DIGEST)
            query.reset_mock()
            self.review()
            recall(self.db, "回放", CURRENT, False, False)
            self.assertEqual(self.paths("回放", allowVersions=[], preferred=[uid(2)]), [])
            self.assertEqual(self.paths("回放", queryEmbedding=False), [filename(2)])
            query.assert_not_called()
        with patch.object(local, "local_query", return_value=None):
            self.assertEqual(self.paths("回放能听见"), [filename(2)])
            self.assertEqual(recall(self.db, "绘画速写", CURRENT, False, False, [],
                                    {"marks": [uid(1)]}), [])
        self.m.embed.assert_not_called()
        self.connection.assert_not_called()

    def test_only_check_local_versions_for_republication(self):
        self.populate()
        self.refresh()
        keys = [{k: row[k] for k in ("path", "oid")} for row in self.review()]

        def verify(rows):
            return fixture.reader.main("verify-review", str(self.db), json.dumps(rows))

        with patch("dev_brain_recall.record", side_effect=AssertionError("No originals")), \
                patch("dev_brain_recall.verify_source", side_effect=AssertionError("No external checks")):
            self.assertIs(verify(keys), True)
            for bad in ([], keys * 2, None, [None], [{**keys[0], "path": "../secret.md"}],
                        [{**keys[0], "oid": "0" * 40}], [{**keys[0], "original": A}]):
                self.assertIs(verify(bad), False)
            self.assertEqual(self.m.calls.read_text(), "")
            self.m.put(filename(1), record(1, "这一轮已经更正。", B))
            self.m.commit()
            self.assertIs(verify(keys), False)
            fixture.adapter.refresh(self.db)
            self.m.calls.write_text("")
            self.assertIs(verify(keys), False)
            self.assertIs(verify(keys[1:]), True)
            self.assertEqual(self.m.calls.read_text(), "")
            self.connection.assert_not_called()

    def test_project_search_adapter_with_query_embedding_disabled(self):
        self.populate()
        self.refresh()
        # Use the real JS adapter and Python CLI, but trap every attempted
        # socket from their child Python process in the isolated fixture.
        rag = self.m.root / "adapter"
        python = rag / ".venv/bin/python"
        python.parent.mkdir(parents=True)
        package = Path(fixture.index.__file__).resolve().parents[1]
        python.write_text("#!/bin/sh\nexport PYTHONPATH=\"$PYTHONPATH\":" + shlex.quote(str(package)) +
                          "\nexec " + shlex.quote(sys.executable) + ' "$@"\n')
        python.chmod(0o700)
        (rag / "sitecustomize.py").write_text("""
import sys
def no_sockets(event, args):
    if event.startswith("socket."):
        raise AssertionError("A test may not use a socket")
sys.addaudithook(no_sockets)
""")
        script = """
        import { createProjectSearch } from './project-search.js';
        const projects = createProjectSearch(process.argv[1], { queryEmbedding: false });
        const signal = new AbortController().signal;
        try {
          const rows = await projects.recall('回放能听见', process.argv[2], false, undefined, signal, {});
          console.log(JSON.stringify([rows, await projects.verifyReview(rows),
            await projects.verifyReview(rows.map(r => ({ ...r, oid: '0'.repeat(40) })))]));
        } finally {
          projects.close();
        }
        """
        env = {**os.environ, "DEVBRAIN_RAG_PATH": str(rag), "DEVBRAIN_RAG_ENABLED": "1"}
        result = subprocess.check_output([self.node, "--input-type=module", "-e", script, self.db, CURRENT],
                                         cwd=fixture.MAIN, env=env, text=True, timeout=12)
        rows, ok, stale = json.loads(result)
        self.assertEqual([row["path"] for row in rows], [filename(2)])
        self.assertNotIn("original", rows[0])
        self.assertIs(ok, True)
        self.assertIs(stale, False)
        self.assertEqual(self.m.calls.read_text(), "")

    def test_synchronized_reader_data_never_enters_notes_or_embeddings(self):
        for directory in ("长期问题", "思想回顾"):
            self.m.put(f"20-Areas/阅读/{directory}/private.md", "# 绘画速写\n不进入本轮")
        self.m.put("30-Knowledge/article.md", "绘画速写公开资料")
        self.m.commit()
        self.assertEqual(fixture.adapter.refresh(self.db)["files"], 1)
        self.assertNotIn("不进入本轮", str(self.m.embed.call_args_list))
        hits = fixture.reader.evidence_for_query(self.db, "绘画速写", "", False)
        self.assertEqual([r["path"] for r in hits], ["30-Knowledge/article.md"])
        self.assertEqual(self.review(), [])


class QueryVectorTest(unittest.TestCase):
    def test_local_only_bounded_and_degrades(self):
        with patch.object(local, "HTTPConnection") as connect:
            channel = connect.return_value
            response = channel.getresponse.return_value.__enter__.return_value
            tags = json.dumps({"models": [{"name": local.MODEL, "digest": DIGEST}]}).encode()
            response.status = 200
            response.read.side_effect = [tags, json.dumps(
                {"model": local.MODEL, "embeddings": [list(vector())]}).encode(), tags]
            self.assertEqual(local.local_query("只处理新问题", DIGEST), vector())
            for call in connect.call_args_list:
                self.assertEqual(call.args, ("127.0.0.1", 11434))
                self.assertLessEqual(call.kwargs["timeout"], 0.7)
            posts = [c for c in channel.request.call_args_list if c.args[0] == "POST"]
            self.assertEqual(len(posts), 1)
            self.assertEqual(json.loads(posts[0].kwargs["body"])["input"], ["只处理新问题"])
            response.status = 302
            connect.reset_mock()
            self.assertIsNone(local.local_query("不跳转", DIGEST))
            self.assertEqual(connect.call_count, 1)
        with patch.object(local, "request", side_effect=TimeoutError):
            self.assertIsNone(local.local_query("超时", DIGEST))
        for values in [[1], [0] * 1024, [math.nan] * 1024]:
            with patch.object(local, "check_model"), patch.object(local, "request",
                    return_value={"model": local.MODEL, "embeddings": [values]}):
                self.assertIsNone(local.local_query("无效向量", DIGEST))


if __name__ == "__main__":
    unittest.main()
