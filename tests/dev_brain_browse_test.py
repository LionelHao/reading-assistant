"""099. Browse and read synthetic, versioned notes with the desktop CLI."""
import json
import unittest
from unittest.mock import patch

import dev_brain_incremental_test as fixture


class BrowseTest(unittest.TestCase):
    def setUp(self):
        self.m = fixture.MirrorTest()
        self.addCleanup(self.m.doCleanups)
        self.m.setUp()
        self.scope = dict(current=False, shelf=False, work=True, daily=False, inbox=False, viewpoints=False)

    def refresh(self):
        self.sha = self.m.commit()
        fixture.adapter.refresh(self.m.db)
        self.m.calls.write_text("")
        self.m.embed.reset_mock()
        self.m.digest.reset_mock()

    def browse(self, op="folders", **args):
        request = dict(op=op, query="")
        if op != "read":
            request["offset"] = 0
        if op != "folders":
            request["revision"] = self.sha
        return fixture.reader.main("snapshot-browse", str(self.m.db), json.dumps(self.scope),
                                   json.dumps({**request, **args}))

    def test_scope_is_applied_before_counts_and_cannot_be_bypassed_by_a_path(self):
        permitted = {"30-Knowledge/主题": "work", "10-Projects/甲": "work", "Daily": "daily",
                     "00-Inbox/Clippings": "inbox", "20-Areas/观点": "viewpoints",
                     "10-Projects/甲/观点": "viewpoints"}
        private = ["20-Areas/个人作品/诗/正文.md", "20-Areas/阅读/书籍/书/资料.md",
                   "20-Areas/阅读/书籍/书/讨论/某场/第0001轮.md", "10-Projects/甲/讨论/旧对话.md",
                   "20-Areas/阅读/思想回顾/主题.md", "20-Areas/阅读/长期问题/问题.md"]
        for folder in permitted:
            self.m.put(folder + "/同名.md", "# 同名\n" + folder)
        for path in private:
            self.m.put(path, "Private")
        self.refresh()
        for source in set(permitted.values()):
            self.scope = {key: key == source for key in self.scope}
            folders = sorted(k for k, v in permitted.items() if v == source)
            self.assertEqual(self.browse(), dict(revision=self.sha, total=len(folders),
                                                 folders=[dict(folder=f, count=1) for f in folders]))
            for folder in folders:
                path = folder + "/同名.md"
                self.assertEqual(self.browse("documents", folder=folder)["documents"][0]["path"], path)
                self.assertEqual([r["path"] for r in self.browse("read", path=path, query="同名")["hits"]], [path])
        self.scope.update(work=True, daily=False, inbox=False, viewpoints=False)
        for path in [*private, "Daily/同名.md", "20-Areas/观点/同名.md", "10-Projects/甲/观点/同名.md"]:
            self.assertEqual(self.browse("documents", folder=path.rsplit("/", 1)[0])["documents"], [])
            with self.assertRaises(ValueError):
                self.browse("read", path=path, query="Private")
        self.assertEqual(self.m.calls.read_text(), "")
        self.m.digest.assert_not_called()
        self.m.embed.assert_not_called()

    def test_listing_is_bounded_filterable_and_has_no_frontmatter_or_full_text(self):
        for i in range(31):
            self.m.put(f"30-Knowledge/Set{i:02}/note.md", "An ordinary note")
            self.m.put(f"30-Knowledge/Set00/n{i:02}.md", f"# 读书 {i:02}\n正文\n## 章 {i:02}\n隐藏的正文")
        self.m.put("30-Knowledge/Set00/nested/x.md", "# Nested")
        self.m.put("30-Knowledge/Set00/abc.md", "---\ntitle: private\n---\n" + "公开" * 130)
        self.refresh()
        first = self.browse()
        self.assertEqual((first["total"], len(first["folders"])), (32, 30))
        self.assertEqual(first["folders"][0], dict(folder="30-Knowledge/Set00", count=33))
        self.assertEqual(self.browse(query="sET00")["total"], 2)
        self.assertEqual(self.browse(query="知识笔记 · Set00")["total"], 2)
        self.assertEqual(len(self.browse(offset=30)["folders"]), 2)
        folder = "30-Knowledge/Set00"
        page = self.browse("documents", folder=folder)
        with patch.object(fixture.reader.browse, "describe", wraps=fixture.reader.browse.describe) as describe:
            rest = self.browse("documents", folder=folder, offset=30)
            self.assertEqual(describe.call_count, 3)
        self.assertEqual((page["total"], len(page["documents"]), len(rest["documents"])), (33, 30, 3))
        self.assertEqual(len({d["path"] for d in page["documents"] + rest["documents"]}), 33)
        self.assertNotIn("private", str(page))
        self.assertNotIn("隐藏的正文", str(page))
        self.assertNotIn("private", str(self.browse("read", path=folder + "/abc.md", query="公开")))
        self.assertTrue(all(len(d["summary"]) <= 100 and len(d["title"]) <= 160 for d in page["documents"]))
        self.assertEqual(self.browse("documents", folder=folder, query="章 30")["documents"],
                         [dict(path=folder + "/n30.md", title="读书 30", summary="章 30")])
        self.assertEqual(self.browse("documents", folder=folder, query="private")["total"], 0)
        with patch.object(fixture.reader.browse, "describe", side_effect=AssertionError("Read a preview")):
            self.assertEqual(self.browse("names", folder=folder, query="章 30")["total"], 0)
            self.assertEqual(self.browse("names", folder=folder, query="n30")["documents"],
                             [dict(path=folder + "/n30.md", title="n30", summary="")])
        self.assertEqual(self.browse(query="missing")["folders"], [])

    def test_selected_document_only_with_citable_lines_and_fallback(self):
        path = "30-Knowledge/版本一/同名.md"
        self.m.put(path, "---\nprivate: 123\n---\n# 开头\n引言\n" +
                   "".join(f"## 段落 {i}\n内容 {i}\n" for i in range(8)) + "## 航线\n东行")
        self.m.put("30-Knowledge/版本二/同名.md", "# 航线\n西行")
        self.refresh()
        selected = self.browse("read", path=path, query="航线")
        self.assertEqual(selected["revision"], self.sha)
        self.assertEqual(len(selected["hits"]), 1)
        hit = selected["hits"][0]
        self.assertEqual((hit["path"], hit["locator"], hit["text"]), (path, "L22-L23", "## 航线\n东行"))
        self.assertIn(self.sha, hit["url"])
        self.assertIn(hit["locator"], hit["url"])
        self.assertEqual(len(self.browse("read", path=path, query="段落")["hits"]), 4)
        self.assertEqual(self.browse("read", path=path, query="absent")["hits"][0]["text"], "# 开头\n引言")

    def test_match_at_end_of_indexed_window_is_in_the_returned_evidence(self):
        path = "30-Knowledge/长记录.md"
        self.m.put(path, "# 长记录\n" + "甲" * 1050 + "\n航线的终点")
        self.refresh()
        result = self.browse("read", path=path, query="航线")
        self.assertIn("航线的终点", result["hits"][0]["text"])

    def test_stale_revision_deleted_document_and_mid_read_changes_are_rejected(self):
        path = "30-Knowledge/旧资料.md"
        self.m.put(path, "旧资料")
        self.refresh()
        old = self.sha
        with patch.object(fixture.adapter, "mirror_head", side_effect=[old, "a" * 40]), \
                self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.browse()

        original = fixture.reader.reading_evidence

        def replace_index(*args, **kwargs):
            replacement = self.m.db.with_suffix(".new")
            replacement.write_bytes(self.m.db.read_bytes())
            replacement.replace(self.m.db)
            return original(*args, **kwargs)

        with patch.object(fixture.reader, "reading_evidence", side_effect=replace_index), \
                self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.browse("read", path=path, query="资料")
        (self.m.repo / path).rename(self.m.repo / "30-Knowledge/新资料.md")
        self.m.commit()
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.browse("read", path=path, query="资料")
        self.refresh()
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.browse("documents", folder="30-Knowledge", revision=old)
        with self.assertRaises(ValueError):
            self.browse("read", path=path, query="资料")
        self.m.db.with_suffix(".error").write_text("source")
        with self.assertRaises(fixture.adapter.SnapshotUnavailable):
            self.browse()

    def test_invalid_parameters_fail_closed(self):
        self.sha = "a" * 40
        for args in (dict(offset=True), dict(offset=-1), dict(offset=1000001), dict(query=False),
                     dict(query="x"*501), dict(path="Daily/私密.md"), dict(op="other"),
                     dict(op="documents", folder="Daily/"), dict(op="documents", folder="../Daily"),
                     dict(op="documents", folder="Daily", revision="main"), dict(op="read", path="/etc/a.md"),
                     dict(op="read", path="Daily/..\\doc.md", query="abc"), dict(op="read", path="Daily/a.md")):
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.browse(**args)
        self.scope.update(work=False)
        with self.assertRaises(ValueError):
            self.browse()


if __name__ == "__main__":
    unittest.main()
