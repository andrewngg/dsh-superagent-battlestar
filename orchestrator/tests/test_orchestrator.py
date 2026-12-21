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

    def test_gitlab_owner_falls_back_to_user_on_404(self):
        calls = []

        def fake(url, token=None, headers=None):
            calls.append(url)
            if "/groups/" in url:
                raise adapters.FetchError("404", status=404)
            if "/users?" in url:
                return [{"id": 42, "username": "someone"}]
            if "/users/42/projects" in url:
                return []
            raise AssertionError(f"unexpected url {url}")

        with mock.patch.object(adapters, "_get_json", side_effect=fake):
            self.assertEqual([], adapters.gitlab_repos("someone", token="t"))
        self.assertIn("/groups/someone/projects", calls[0])
        self.assertIn("/users?username=someone", calls[1])
        self.assertIn("/users/42/projects", calls[2])

    def test_gitlab_owner_404_without_user_raises(self):
        def fake(url, token=None, headers=None):
            if "/groups/" in url:
                raise adapters.FetchError("404", status=404)
            return []

        with mock.patch.object(adapters, "_get_json", side_effect=fake):
            with self.assertRaises(adapters.FetchError):
                adapters.gitlab_repos("nobody", token="t")

    def test_fetch_error_does_not_keep_token_in_cause(self):
        err = urllib.error.HTTPError(
            "https://gitee.com/x?access_token=SECRET", 500, "boom", {}, None)
        with mock.patch("urllib.request.urlopen", side_effect=err):
            with self.assertRaises(adapters.FetchError) as ctx:
                adapters.gitee_repos("acme", token="SECRET")
        self.assertIsNone(ctx.exception.__cause__)
        self.assertNotIn("SECRET", str(ctx.exception))

    def test_empty_platforms_fixture_is_empty(self):
        self.assertEqual([], adapters.fixture_repos([], count=10))


class ShortIdCollisionTest(unittest.TestCase):
    def _ids(self, conn):
        return {r["native_id"]: r["id"] for r in conn.execute(
            "SELECT id, native_id FROM objects WHERE kind='repo'")}

    def test_same_name_different_owner_does_not_collide(self):
        conn = db.connect(":memory:")
        try:
            db.upsert(conn, "repo", "github", "stablyai/fsi", "fsi")
            db.upsert(conn, "repo", "github", "someoneelse/fsi", "fsi")
            conn.commit()
            ids = self._ids(conn)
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

    def test_rescan_keeps_qualified_ids_in_any_order(self):
        conn = db.connect(":memory:")
        try:
            db.upsert(conn, "repo", "github", "stablyai/fsi", "fsi")
            db.upsert(conn, "repo", "github", "someoneelse/fsi", "fsi")
            conn.commit()
            expected = {"stablyai/fsi": "repo:stablyai--fsi",
                        "someoneelse/fsi": "repo:someoneelse--fsi"}
            self.assertEqual(expected, self._ids(conn))
            for order in (("stablyai/fsi", "someoneelse/fsi"),
                          ("someoneelse/fsi", "stablyai/fsi"),
                          ("stablyai/fsi", "someoneelse/fsi")):
                for native in order:
                    self.assertEqual("updated", db.upsert(conn, "repo", "github", native, "fsi"))
                    self.assertEqual(expected, self._ids(conn))
        finally:
            conn.close()

    def test_same_native_on_three_platforms_stays_grouped_after_collision(self):
        conn = db.connect(":memory:")
        try:
            for platform in ("github", "gitlab", "gitee"):
                db.upsert(conn, "repo", platform, "stablyai/fsi", "fsi")
            self.assertEqual(3, len(resolver.resolve(conn, "repo:fsi")))
            db.upsert(conn, "repo", "github", "someoneelse/fsi", "fsi")
            conn.commit()
            self.assertEqual(
                {"github", "gitlab", "gitee"},
                {r["platform"] for r in resolver.resolve(conn, "repo:stablyai--fsi")})
            self.assertEqual(1, len(resolver.resolve(conn, "repo:someoneelse--fsi")))
            self.assertEqual([], resolver.resolve(conn, "repo:fsi"))
            # rescanning one platform must not pull the other two back to the bare short id
            self.assertEqual("updated", db.upsert(conn, "repo", "gitlab", "stablyai/fsi", "fsi"))
            self.assertEqual(3, len(resolver.resolve(conn, "repo:stablyai--fsi")))
            self.assertEqual([], resolver.resolve(conn, "repo:fsi"))
        finally:
            conn.close()

    def test_three_same_name_owners_stay_stable_on_partial_rescan(self):
        import itertools
        conn = db.connect(":memory:")
        try:
            natives = ("stablyai/fsi", "someoneelse/fsi", "third/fsi")
            expected = {n: f"repo:{n.split('/')[0]}--fsi" for n in natives}
            for native in natives:
                db.upsert(conn, "repo", "github", native, "fsi")
            conn.commit()
            self.assertEqual(expected, self._ids(conn))
            for order in itertools.permutations(natives):
                for native in order:
                    self.assertEqual("updated", db.upsert(conn, "repo", "github", native, "fsi"))
                    self.assertEqual(expected, self._ids(conn))
            self.assertEqual([], resolver.resolve(conn, "repo:fsi"))
        finally:
            conn.close()

    def test_choose_id_pure(self):
        from objdir import ids
        self.assertEqual("repo:acme--fsi",
                         ids.choose_id("repo", "acme/fsi", ["repo:fsi", "repo:acme--fsi"]))
        self.assertEqual("repo:acme--fsi", ids.choose_id("repo", "acme/fsi", ["repo:acme--fsi"]))
        self.assertEqual("repo:fsi", ids.choose_id("repo", "acme/fsi", ["repo:fsi"]))
        self.assertEqual("repo:acme--fsi", ids.choose_id("repo", "acme/fsi", [], has_clash=True))
        self.assertEqual("repo:fsi", ids.choose_id("repo", "acme/fsi", []))
        self.assertEqual("node:mika", ids.choose_id("node", "mika", [], has_clash=False))
        self.assertEqual("repo:fsi", ids.choose_id("repo", "StablyAI/FSI"))


class ResolverAmbiguityTest(unittest.TestCase):
    def test_duplicate_short_id_on_same_platform_raises(self):
        conn = db.connect(":memory:")
        try:
            db.upsert(conn, "repo", "github", "acme/a", "a")
            db.upsert(conn, "repo", "github", "acme/b", "b")
            conn.execute("UPDATE objects SET id='repo:a' WHERE native_id='acme/b'")
            conn.commit()
            with self.assertRaises(resolver.AmbiguousIdError):
                resolver.resolve(conn, "repo:a")
        finally:
            conn.close()


class CliValidationTest(unittest.TestCase):
    def test_invalid_platform_does_not_create_db_file(self):
        import orch
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "sub" / "x.db"
            with self.assertRaises(SystemExit):
                orch.main(["--db", str(db_path), "scan", "--platforms", "nope"])
            self.assertFalse(db_path.exists())


if __name__ == "__main__":
    unittest.main()
