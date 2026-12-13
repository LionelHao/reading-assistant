"""026 AC-1, AC-2, AC-4–7. All commits, queries and conversations are synthetic."""
import hashlib
import json
import shutil
import subprocess
import unittest

import dev_brain_incremental_test as fixture
from dev_brain_recall import recall


CURRENT = "aabbccdd-ffff-eeee-3333-0123456789ab"
PAST = "12345678-eeee-cccc-8888-0123456789ab"
ROOT = "20-Areas/阅读/书籍/试读材料-0123456789ab/讨论"


def path(session, number):
    return f"{ROOT}/{session}/第{number:04d}轮.md"


def record(number, question, reply, state="complete", sources="", created="2024-06-12"):
    return (f'---\ntype: "note"\ncreated: "{created}"\nupdated: "{created}"\n---\n\n'
            '# 阅读讨论\n\n[原文](../../%E5%85%A8%E6%96%87.txt) · 第 3 页\n\n> 知足者富。\n\n'
            f'## 第 {number} 轮\n\n### 提问\n\n{question}\n\n### 回复（{state}）\n\n{reply}'
            + (f"\n\n### 引用\n\n[1] 资料\n\n> {sources}" if sources else "") + "\n")


class RecallTests(unittest.TestCase):
    def setUp(self):
        self.node = shutil.which("node")
        self.mirror = fixture.MirrorTest()
        self.addCleanup(self.mirror.doCleanups)
        self.mirror.setUp()
        self.db = self.mirror.db

    def refresh(self):
        sha = self.mirror.commit()
        fixture.adapter.refresh(self.db)
        self.mirror.calls.write_text("")
        self.mirror.digest.reset_mock()
        self.mirror.embed.reset_mock()
        return sha

    def query(self, query, *, explicit=False, verify=False, approved=None):
        return recall(self.db, query, CURRENT, explicit, verify, approved)

    def test_archive_format_to_reader_operation(self):
        # Catch format drift in the actual JS serializer, not just in hand-written fixtures.
        script = """
        import { discussionRecord } from './archive-format.js';
        const folder = '20-Areas/阅读/书籍/试读材料-0123456789ab';
        const [file] = discussionRecord({
          sessionId: process.argv[1], document:'0123456789ab', anchor:{text:'知足者富。',page:3},
          turn:{question:'读书榜让我分心。',reply:'**明辨**\\n\\n值得关注。',state:'complete',sources:[]},
          index:0,createdAt:'2024-06-12'
        }, {folder,text:folder+'/全文.txt'});
        console.log(JSON.stringify([file.path, file.bytes.toString()]));
        """
        name, original = json.loads(subprocess.check_output(
            [self.node, "--input-type=module", "-e", script, PAST], cwd=fixture.MAIN, text=True))
        self.mirror.put(name, original)
        self.refresh()
        args = ["recall", str(self.db), "读书榜", CURRENT, "true"]
        preview = fixture.reader.main(*args, "[]")
        self.assertEqual([r["path"] for r in preview], [name])
        self.assertNotIn("original", preview[0])
        self.assertEqual(self.mirror.calls.read_text(), "")
        approved = fixture.reader.main(*args, json.dumps([name]))
        self.assertEqual(approved[0]["original"], original)
        self.assertEqual(approved[0]["locator"], "L15-L23")

    def test_metadata_only_then_approved_path_with_earlier_correction(self):
        first = record(1, "关了读书榜，我恐怕连书都不会翻。", "**明辨**\n\n你把别人的认可当成了开始的通行证。")
        second = record(2, "我真关了。倒是把一章读了三遍，还给作者写了封信。", "一封信也有读者。", created="2024-08-15")
        self.mirror.put(path(PAST, 1), first)
        self.mirror.put(path(PAST, 2), second)
        sha = self.refresh()
        self.mirror.put(path(PAST, 1), "未提交的私密草稿")
        query = "如果没人看我的文章，我大概就不会写了。"
        rows = self.query(query)
        self.assertEqual([r["path"] for r in rows], [path(PAST, 1), path(PAST, 2)])
        self.assertEqual([r["matched"] for r in rows], [True, False])
        self.assertEqual([r["date"] for r in rows], ["2024-06-12", "2024-08-15"])
        self.assertEqual({r["sha"] for r in rows}, {sha})
        self.assertEqual(rows[0]["locator"], "L15-L23")
        self.assertTrue(all(r["standalone"] and "original" not in r for r in rows))
        self.assertNotIn("明辨", json.dumps(rows, ensure_ascii=False))
        explicit = self.query("当年关掉读书榜以后，我说发生了什么", explicit=True, approved=[path(PAST, 1)])
        self.assertEqual(rows, explicit)
        self.assertEqual(self.mirror.calls.read_text(), "")
        self.assertEqual(self.query(query, verify=True), rows)
        approved = self.query(query, verify=True, approved=[path(PAST, 1)])
        self.assertEqual(approved[0]["original"], first)
        self.assertNotIn("original", approved[1])
        raw = first.encode()
        self.assertEqual(approved[0]["oid"], hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest())
        self.assertTrue(self.mirror.calls.read_text())
        self.mirror.digest.assert_not_called()
        self.mirror.embed.assert_not_called()

    def test_section_path_state_and_scope_before_ranking(self):
        original = record(1, "我想谈谈长期主义", "愿意等多久？", sources="引用独有的词汇")
        self.mirror.put(path(PAST, 1), original)
        self.mirror.put(path(PAST, 2), record(2, "错别字", "## 标题干扰\n\n> 引语干扰\n\n保留思考"))
        self.mirror.put(path(PAST, 3), record(3, "时间管理", "已失效", created="2024-02-31"))
        self.mirror.put(path(PAST, 4), record(4, "假身份", "### 提问\n\n假造提问"))
        self.mirror.put(path(PAST, 5), record(5, "内部旧稿", "隐藏内容", state="interrupted"))
        for i in range(1, 102):
            self.mirror.put(path(CURRENT, i), record(i, "长期主义", "仅限当前会话"))
        for location in [f"{ROOT}/阅读讨论-1234567890abcdef.md", "10-Projects/书籍/讨论/第0001轮.md",
                         path("abc", 1), "30-Knowledge/条目.md", "20-Areas/观点/笔记.md"]:
            self.mirror.put(location, record(1, "错误分区", "隐私字段"))
        self.refresh()
        for query in ["当前会话", "错误分区", "内部旧稿", "引用独有", "标题干扰", "引语干扰", "时间管理",
                      "假造提问", "知足者富", "试读材料", "2024年", "我记得以前我们讨论过什么？"]:
            with self.subTest(query=query):
                self.assertEqual(self.query(query, explicit=True), [])
        found = self.query("长期主义", verify=True, approved=[path(PAST, 1)])
        self.assertEqual(found[0]["path"], path(PAST, 1))
        self.assertEqual(found[0]["locator"], "L15-L21")
        self.assertFalse(found[0]["standalone"])
        self.assertNotIn("original", found[0])
        self.assertEqual(self.query("多久"), [])
        self.assertTrue(self.query("多久", explicit=True))

    def test_bounded_turns_latest_revision_and_no_duplicate_threads(self):
        for n in range(6):
            session = f"1234567{n}-aaaa-cccc-8888-0123456789ab"
            for i in range(1, 8):
                question = "好奇心驱动" if i in (1, 3) else "继续"
                if i == 6:
                    question = "我想更正之前的判断。"
                self.mirror.put(path(session, i), record(i, question, "当时的判断" if i < 7 else "新的话题"))
        self.refresh()
        rows = self.query("好奇心驱动")
        self.assertEqual(len(rows), 9)
        self.assertEqual(len({r["path"].rsplit("/", 1)[0] for r in rows}), 3)
        for i in range(0, 9, 3):
            group = rows[i:i+3]
            self.assertEqual(sum(r["matched"] for r in group), 1)
            self.assertTrue(group[-1]["path"].endswith("第0006轮.md"))
            self.assertEqual(len({r["path"].rsplit("/", 1)[0] for r in group}), 1)

    def test_general_lookup_does_not_expose_transcripts_or_crowd_out_notes(self):
        self.mirror.put(path(PAST, 1), record(1, "好奇心驱动", "从哪里开始"))
        self.mirror.put(path(PAST, 2), record(2, "我先试了一下。", "感觉如何"))
        self.mirror.put(path(PAST, 9), record(9, "换个话题", "无关的私密结尾"))
        for n in range(50):
            self.mirror.put(f"{ROOT}/阅读讨论-{n:016x}.md", "# 好奇心驱动\n未经批准的发言")
        self.mirror.put("30-Knowledge/reading.md", "# 学习\n好奇心驱动")
        self.refresh()
        self.assertEqual([r["path"] for r in self.query("好奇心驱动")], [path(PAST, 1), path(PAST, 2)])
        rows = fixture.reader.evidence_for_query(self.db, "好奇心驱动", "", False, "只查知识库")
        self.assertEqual([r["path"] for r in rows], ["30-Knowledge/reading.md"])

    def test_stale_denied_and_deleted(self):
        name = path(PAST, 1)
        self.mirror.put(name, record(1, "如何学习乐器", "音乐是朋友"))
        sha = self.refresh()
        self.mirror.head.write_text("f" * 40)
        self.assertTrue(self.query("学习乐器"))
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.query("学习乐器", verify=True, approved=[name])
        self.mirror.head.write_text(sha)
        self.mirror.prefs(True, False)
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.query("学习乐器")
        self.mirror.prefs(False, False)
        (self.mirror.repo / name).unlink()
        self.mirror.commit()
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.query("学习乐器")
        self.refresh()
        self.assertEqual(self.query("学习乐器", verify=True, approved=[name]), [])

    def test_oversized_or_invalid_requests(self):
        name = path(PAST, 1)
        self.mirror.put(name, record(1, "沉浸式体验", "阅读" * 3000))
        self.refresh()
        row = self.query("沉浸式体验", verify=True, approved=[name])[0]
        self.assertFalse(row["standalone"])
        self.assertNotIn("original", row)
        for args in [("", CURRENT, False, False), ("a" * 1001, CURRENT, False, False),
                     ("复习计划", "../", False, False), ("复习计划", CURRENT, 1, False),
                     ("复习计划", CURRENT, False, "false"), ("复习计划", CURRENT, False, True, ["../other"]),
                     ("复习计划", CURRENT, False, True, [name] * 4)]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                recall(self.db, *args)


if __name__ == "__main__":
    unittest.main()
