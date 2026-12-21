"""Offline tests for the Python worker. No real networks, model calls or vault access."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("fixture", Path(__file__).with_name("rag-project-fixture.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
reader, adapter = fixture.reader, fixture.adapter


class MobileProjectsTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ))
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.repo, self.db = fixture.build(Path(temp))

    def search(self, query="comet", mode="keyword"):
        return reader.mobile_search(self.db, dict(projects=["Orbit"], query=query, mode=mode))

    def test_desktop_parity_and_lane_selection(self):
        desktop = reader.snapshot_search(self.db, "authorized", "Orbit", False,
                                         reader.MOBILE_WORK, False, False)
        with patch.object(reader, "local_query", return_value=fixture.vector(1)) as encode:
            self.assertEqual(desktop["hits"], self.search("authorized")["hits"])
            encode.assert_not_called()
            self.assertEqual(self.search(mode="semantic")["hits"][0]["path"], "10-Projects/Orbit/near.md")
            hybrid = self.search(mode="hybrid")
            self.assertEqual(hybrid, self.search(mode="deep"))
            self.assertEqual(hybrid["degraded"], [])
            self.assertEqual(hybrid["hits"][0]["path"], "10-Projects/Orbit/Orbit.md")
            self.assertEqual(hybrid["hits"][1]["path"], "10-Projects/Orbit/near.md")
            self.assertEqual(encode.call_count, 3)
        for mode in ("hybrid", "deep", "semantic"):
            fallback = self.search(mode=mode)
            self.assertEqual(fallback["degraded"], ["model_unavailable"])
            self.assertEqual(fallback["hits"], self.search()["hits"])

    def test_replace_and_remove_require_new_publication(self):
        old = self.search()["revision"]
        doc = self.repo / "10-Projects/Orbit/Orbit.md"
        doc.write_text("replacement comet")
        (doc.parent / "new.md").write_text("new comet")
        current = fixture.commit(self.repo)
        self.assertNotEqual(current, old)
        with self.assertRaises(adapter.SnapshotUnavailable):
            self.search()
        self.assertEqual(fixture.publish(self.repo, self.db)["changedFiles"], 2)
        result = self.search()
        self.assertEqual(result["revision"], current)
        self.assertEqual({r["text"] for r in result["hits"]}, {"replacement comet", "new comet"})
        doc.unlink()
        fixture.commit(self.repo)
        with self.assertRaises(adapter.SnapshotUnavailable):
            self.search()
        self.assertEqual(fixture.publish(self.repo, self.db)["removedFiles"], 1)
        self.assertEqual([r["text"] for r in self.search()["hits"]], ["new comet"])

    def test_reject_concurrent_change_and_failed_publication(self):
        def replace(*_):
            copy = self.db.with_suffix(".new")
            copy.write_bytes(self.db.read_bytes())
            copy.replace(self.db)
            return fixture.vector(1)

        with patch.object(reader, "local_query", side_effect=replace), self.assertRaises(adapter.SnapshotUnavailable):
            self.search(mode="hybrid")
        self.db.with_suffix(".error").write_text("index")
        with self.assertRaises(adapter.SnapshotUnavailable):
            self.search()

    def test_revoke_scope_during_search(self):
        def revoke(*_):
            (self.db.parent / "dev-brain-preferences.json").write_text('{"daily":false,"inbox":false}')
            return fixture.vector(1)

        with patch.object(reader, "local_query", side_effect=revoke), self.assertRaises(adapter.SnapshotUnavailable):
            self.search(mode="hybrid")

    def test_export_rechecks_publication_while_reading(self):
        evidence = reader.index.evidence

        def replace(*args, **kwargs):
            copy = self.db.with_suffix(".new")
            copy.write_bytes(self.db.read_bytes())
            copy.replace(self.db)
            return evidence(*args, **kwargs)

        with patch.object(reader.index, "evidence", side_effect=replace), self.assertRaises(adapter.SnapshotUnavailable):
            reader.export_projects(self.db)
        self.db.with_suffix(".error").write_text("index")
        with self.assertRaises(adapter.SnapshotUnavailable):
            reader.export_projects(self.db)

    def test_export_rejects_removed_file_until_refresh(self):
        note = "10-Projects/Orbit/near.md"
        (self.repo / note).unlink()
        revision = fixture.commit(self.repo)
        with self.assertRaises(adapter.SnapshotUnavailable):
            reader.export_projects(self.db)
        fixture.publish(self.repo, self.db)
        current = reader.export_projects(self.db)
        self.assertEqual(current["revision"], revision)
        self.assertNotIn(note, {row["path"] for row in current["rows"]})


if __name__ == "__main__":
    unittest.main()
