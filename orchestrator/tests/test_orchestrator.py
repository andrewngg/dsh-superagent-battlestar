import sqlite3, sys, tempfile, time, unittest
from unittest import mock
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from objdir import adapters, db, scanner, resolver

class OrchestratorTest(unittest.TestCase):
    def setUp(self):
        self.conn = db.connect(":memory:")
        scanner.scan_fixture(self.conn, repo_count=50)

    def tearDown(self):
        self.conn.close()

    def test_repo_fsi_three_rows(self):
        rows = resolver.resolve(self.conn, "repo:fsi")
        self.assertEqual(3, len(rows))
        self.assertEqual({"github", "gitlab", "gitee"}, {r["platform"] for r in rows})
        n = self.conn.execute("SELECT count(*) FROM objects WHERE id='repo:fsi'").fetchone()[0]
        self.assertEqual(3, n)

    def test_node_mika_unique(self):
        rows = resolver.resolve(self.conn, "node:mika")
        self.assertEqual(1, len(rows))
        self.assertEqual("mika", rows[0]["native_id"])

    def test_scan_is_idempotent_and_fast_for_50_repos(self):
        t0 = time.monotonic()
        stats = scanner.scan_fixture(self.conn, repo_count=50)
        self.assertLess(time.monotonic() - t0, 60)
        total_ins = sum(v["inserted"] for v in stats.values())
        total_upd = sum(v["updated"] for v in stats.values())
        self.assertEqual(0, total_ins)
        # fixture: 50 logical repos = fsi x3 platforms + repo-00..48 (49) = 52 rows, all updated
        self.assertEqual(52, total_upd)
        n = self.conn.execute("SELECT count(*) FROM objects WHERE kind='repo'").fetchone()[0]
        self.assertEqual(52, n)

    def test_short_id_stable(self):
        self.assertEqual("repo:fsi", db.short_id("repo", "StablyAI/FSI"))
        self.assertEqual("node:mika", db.short_id("node", "MIKA"))

    def test_resolve_unknown_is_empty(self):
        self.assertEqual([], resolver.resolve(self.conn, "repo:nope"))
        self.assertIn("not found", resolver.format_result("repo:nope", []))

    def test_scan_commits_each_platform_before_later_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "scan.db"
            conn = db.connect(db_path)
            first = {
                "kind": "repo",
                "platform": "github",
                "native_id": "acme/one",
                "name": "one",
                "url": "",
                "payload": {},
            }

            def github_adapter(owner):
                return [first]

            def gitlab_adapter(owner):
                raise adapters.FetchError("gitlab down")

            with mock.patch.dict(
                scanner.adapters.ADAPTERS,
                {"github": github_adapter, "gitlab": gitlab_adapter},
            ):
                with self.assertRaises(adapters.FetchError):
                    scanner.scan(conn, ["github", "gitlab"], owner="acme", mode="online")
            conn.close()

            # Open a fresh connection: earlier platform rows must have been committed,
            # not left in an uncommitted transaction that the failed scan discards.
            verify = db.connect(db_path)
            try:
                rows = verify.execute(
                    "SELECT platform, native_id FROM objects WHERE kind='repo'"
                ).fetchall()
                self.assertEqual(
                    [("github", "acme/one")],
                    [(row["platform"], row["native_id"]) for row in rows],
                )
                runs = verify.execute(
                    "SELECT platform FROM scan_runs ORDER BY id"
                ).fetchall()
                self.assertEqual(["github"], [row["platform"] for row in runs])
            finally:
                verify.close()


if __name__ == "__main__":
    unittest.main()
