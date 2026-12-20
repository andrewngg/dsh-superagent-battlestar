import time
from . import adapters, db

def scan(conn, platforms, owner="", mode="online", repos=None):
    """Scan platforms (or use supplied repos) and upsert. Returns per-platform stats.
    Idempotent: re-scanning the same native ids updates instead of duplicating."""
    stats = {}
    for platform in platforms:
        started = db.utcnow(); t0 = time.monotonic()
        ins = upd = 0
        try:
            if repos is not None:
                items = [r for r in repos if r["platform"] == platform]
            else:
                items = adapters.ADAPTERS[platform](owner)
            for it in items:
                r = db.upsert(conn, it["kind"], it["platform"], it["native_id"],
                              it.get("name", ""), it.get("url", ""), it.get("payload"))
                ins += r == "inserted"; upd += r == "updated"
        except Exception:
            # Do not leave a half-scanned platform pending in the caller's transaction.
            conn.rollback()
            raise
        dur = int((time.monotonic() - t0) * 1000)
        db.record_run(conn, platform, owner, mode, ins, upd, dur, started, db.utcnow())
        # Commit per platform so a later platform's FetchError does not roll back
        # rows and scan_runs already collected for earlier platforms.
        conn.commit()
        stats[platform] = {"inserted": ins, "updated": upd, "duration_ms": dur}
    return stats

def scan_fixture(conn, platforms=("github", "gitlab", "gitee"), owner="stablyai", repo_count=50):
    repos = adapters.fixture_repos(platforms, owner, repo_count)
    stats = scan(conn, list(platforms), owner=owner, mode="fixture", repos=repos)
    node = adapters.fixture_node()
    db.upsert(conn, node["kind"], node["platform"], node["native_id"], node["name"], "", node["payload"])
    conn.commit()
    return stats
