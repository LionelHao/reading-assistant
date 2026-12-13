"""Exercise the desktop host and Python subprocess against an isolated Git mirror."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import unittest
import uuid

import dev_brain_incremental_test as fixture
from dev_brain_discovery_test import A, B, C, D, DIGEST, encode
from dev_brain_recall_test import record


class ReviewFlow(unittest.TestCase):
    def test_cross_years(self):
        node = shutil.which("node")
        self.assertIsNotNone(node)
        m = fixture.MirrorTest()
        self.addCleanup(m.doCleanups)
        m.setUp()
        m.embed.side_effect = encode
        m.digest.return_value = DIGEST
        for i, (title, text) in enumerate([("重读札记", A), ("练习曲", B), ("页边笔记", C)] +
                                          [("查页码", D)] * 30):
            name = f"20-Areas/阅读/书籍/{title}-{i+1:012x}/讨论/{uuid.uuid4()}/第0001轮.md"
            m.put(name, record(1, text, "你怎么看？", created=f"202{min(i+2,5)}-10-03"))
        m.commit()
        fixture.adapter.refresh(m.db)
        m.calls.write_text("")
        root = Path(__file__).resolve().parents[1]
        env = {key: os.environ[key] for key in (
            "PATH", "GH_TEST_HEAD", "GH_TEST_CALLS", "DEVBRAIN_MIRROR_PATH",
            "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL")}
        env.update(HOME=str(m.root), DEVBRAIN_RAG_PATH=str(Path(sys.prefix).parent))
        result = subprocess.run([node, "--import", "./scripts/offline-env.js", "tests/fixtures/review-flow.mjs",
                                 str(m.db)], cwd=root, env=env, check=True,
                                stdout=subprocess.PIPE, text=True, timeout=50)
        stats = json.loads(result.stdout)
        self.assertEqual(stats, {"offers": 3, "approved": 2, "messages": 2, "questions": 1})
        self.assertTrue(m.calls.read_text())


if __name__ == "__main__":
    unittest.main()
