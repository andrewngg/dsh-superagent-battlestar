import sqlite3, sys, tempfile, time, unittest, urllib.error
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


class AdapterHardeningTest(unittest.TestCase):
    def test_gitee_token_redacted_in_fetch_error(self):
        err = urllib.error.HTTPError("https://gitee.com/x", 500, "boom", {}, None)
        with mock.patch("urllib.request.urlopen", side_effect=err):
            with self.assertRaises(adapters.FetchError) as ctx:
                adapters.gitee_repos("acme", token="SECRET_TOKEN_123")
        self.assertNotIn("SECRET_TOKEN_123", str(ctx.exception))

    def test_github_owner_falls_back_to_user_on_404(self):
        calls = []

        def fake(url, token=None, headers=None):
            calls.append(url)
            if "/orgs/" in url:
                raise adapters.FetchError("404", status=404)
            return []

        with mock.patch.object(adapters, "_get_json", side_effect=fake):
            self.assertEqual([], adapters.github_repos("someone", token="t"))
        self.assertIn("/orgs/", calls[0])
        self.assertIn("/users/someone/repos", calls[1])

    def test_gitee_owner_falls_back_to_user_on_404(self):
        calls = []

        def fake(url, token=None, headers=None):
            calls.append(url)
            if "/orgs/" in url:
                raise adapters.FetchError("404", status=404)
            return []

        with mock.patch.object(adapters, "_get_json", side_effect=fake):
            self.assertEqual([], adapters.gitee_repos("someone", token="t"))
        self.assertIn("/orgs/", calls[0])
        self.assertIn("/users/someone/repos", calls[1])

    def test_gitlab_sends_only_private_token_header(self):
        seen = {}

        class Resp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return b"[]"

        def fake_urlopen(req, timeout=30):
            seen.update({k.lower(): v for k, v in req.header_items()})
            return Resp()

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            self.assertEqual([], adapters.gitlab_repos("acme", token="GLT"))
        self.assertNotIn("authorization", seen)
        self.assertEqual("GLT", seen.get("private-token"))

    def test_pagination_has_hard_cap(self):
        def fake(url, token=None, headers=None):
            return [{"full_name": f"acme/r{i}"} for i in range(100)]

        with mock.patch.object(adapters, "_get_json", side_effect=fake):
            with self.assertRaises(adapters.FetchError):
                adapters.github_repos("acme", token="t")

    def test_non_list_batch_rejected(self):
        with mock.patch.object(adapters, "_get_json", return_value={"message": "weird"}):
            with self.assertRaises(adapters.FetchError):
                adapters.github_repos("acme", token="t")

    def test_empty_platforms_fixture_is_empty(self):
        self.assertEqual([], adapters.fixture_repos([], count=10))


class ShortIdCollisionTest(unittest.TestCase):
    def test_same_name_different_owner_does_not_collide(self):
        conn = db.connect(":memory:")
        try:
            db.upsert(conn, "repo", "github", "stablyai/fsi", "fsi")
            db.upsert(conn, "repo", "github", "someoneelse/fsi", "fsi")
            conn.commit()
            ids = {r["native_id"]: r["id"] for r in conn.execute(
                "SELECT id, native_id FROM objects WHERE kind='repo'")}
            self.assertEqual("repo:stablyai--fsi", ids["stablyai/fsi"])
            self.assertEqual("repo:someoneelse--fsi", ids["someoneelse/fsi"])
            self.assertNotEqual(ids["stablyai/fsi"], ids["someoneelse/fsi"])
            # re-scan stays idempotent and stable
            self.assertEqual("updated", db.upsert(conn, "repo", "github", "stablyai/fsi", "fsi"))
            self.assertEqual("updated", db.upsert(conn, "repo", "github", "someoneelse/fsi", "fsi"))
            self.assertEqual(2, conn.execute(
                "SELECT count(*) FROM objects WHERE kind='repo'").fetchone()[0])
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
