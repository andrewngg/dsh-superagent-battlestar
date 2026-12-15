import json

def resolve(conn, short_id):
    """Resolve a stable short id (repo:fsi / node:mika) to all platform instances."""
    rows = conn.execute(
        "SELECT * FROM objects WHERE id=? ORDER BY platform, native_id",
        (short_id,)).fetchall()
    return [dict(r, payload=json.loads(r["payload"] or "{}")) for r in rows]

def format_result(short_id, rows):
    if not rows:
        return f"{short_id}: not found"
    kind = rows[0]["kind"]
    platforms = ", ".join(sorted({r["platform"] for r in rows}))
    lines = [f"{short_id} ({kind}, {len(rows)} instance(s) on {platforms})"]
    for r in rows:
        extra = ""
        if kind == "node":
            extra = f"  ip={r['payload'].get('ip','')} status={r['payload'].get('status','')}"
        lines.append(f"  - {r['platform']}  {r['native_id']}{extra}")
    return "\n".join(lines)
