#!/usr/bin/env python3
"""CLI: scan (online READ or --fixture) and resolve stable short ids."""
import argparse, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from objdir import db, scanner, resolver
from objdir.adapters import FetchError

def main(argv=None):
    p = argparse.ArgumentParser(description="Object Directory + multi-platform repo registry")
    p.add_argument("--db", default=str(Path(__file__).parent / "db" / "orch.db"))
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("scan", help="READ-scan GitHub/GitLab/Gitee (or offline fixture)")
    s.add_argument("--platforms", default="github,gitlab,gitee")
    s.add_argument("--owner", default="")
    s.add_argument("--fixture", action="store_true", help="offline fixture data (no tokens/network)")
    s.add_argument("--repo-count", type=int, default=50, help="fixture repo count (incl. fsi x3)")
    r = sub.add_parser("resolve", help="resolve short id, e.g. repo:fsi / node:mika")
    r.add_argument("short_id")
    sub.add_parser("list").add_argument("--kind", default="")
    a = p.parse_args(argv)
    platforms = []
    if a.cmd == "scan":
        platforms = [x.strip() for x in a.platforms.split(",") if x.strip()]
        if not platforms:
            p.error("no platforms selected")
        bad = set(platforms) - {"github", "gitlab", "gitee"}
        if bad:
            p.error(f"unknown platforms: {sorted(bad)}")
        if not a.fixture and "gitee" in platforms and not a.owner:
            p.error("gitee online scan requires --owner")
    conn = db.connect(a.db)
    if a.cmd == "scan":
        try:
            if a.fixture:
                stats = scanner.scan_fixture(conn, platforms, a.owner or "stablyai", a.repo_count)
            else:
                stats = scanner.scan(conn, platforms, owner=a.owner)
        except FetchError as e:
            print(f"scan failed: {e}", file=sys.stderr)
            return 2
        print(json.dumps(stats, indent=2))
    elif a.cmd == "resolve":
        try:
            rows = resolver.resolve(conn, a.short_id)
        except resolver.AmbiguousIdError as e:
            print(f"resolve failed: {e}", file=sys.stderr)
            return 2
        print(resolver.format_result(a.short_id, rows))
    else:
        q = "SELECT id,kind,platform,native_id FROM objects WHERE (?='' OR kind=?) ORDER BY id,platform"
        for row in conn.execute(q, (a.kind, a.kind)):
            print(f"{row['id']:<16} {row['platform']:<10} {row['native_id']}")
    conn.close()
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
