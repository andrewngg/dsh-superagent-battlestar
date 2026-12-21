import json, sqlite3
from datetime import datetime, timezone
from pathlib import Path

from .ids import qualified_id, short_id

SCHEMA = Path(__file__).resolve().parent.parent / "schema.sql"

def utcnow():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")

def connect(db_path):
    db_path = str(db_path)
    if db_path != ":memory:":
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA.read_text(encoding="utf-8"))
    return conn

def upsert(conn, kind, platform, native_id, name="", url="", payload=None):
    """Insert or update one object. Returns 'inserted' or 'updated' (idempotency)."""
    now = utcnow()
    native_id = str(native_id)
    sid = short_id(kind, native_id)
    # Group every known native id of this kind sharing the same short name. Detecting
    # clashes by short name (not by whichever row currently holds the bare id) keeps
    # 3+ same-name repos from drifting back to the bare id on partial rescans.
    same_name = {native_id}
    for r in conn.execute("SELECT DISTINCT native_id FROM objects WHERE kind=?", (kind,)):
        if short_id(kind, r["native_id"]) == sid:
            same_name.add(r["native_id"])
    if len(same_name) > 1:
        target = qualified_id(kind, native_id)
        for other in same_name:
            other_target = qualified_id(kind, other)
            conn.execute(
                "UPDATE objects SET id=? WHERE kind=? AND native_id=? AND id<>?",
                (other_target, kind, other, other_target))
    else:
        target = sid
    exists = conn.execute(
        "SELECT 1 FROM objects WHERE platform=? AND kind=? AND native_id=?",
        (platform, kind, native_id)).fetchone()
    conn.execute(
        """INSERT INTO objects(id,kind,platform,native_id,name,url,payload,first_seen,last_seen)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(platform,kind,native_id) DO UPDATE SET
             id=excluded.id, name=excluded.name, url=excluded.url,
             payload=excluded.payload, last_seen=excluded.last_seen""",
        (target, kind, platform, native_id, name, url,
         json.dumps(payload or {}, ensure_ascii=False, sort_keys=True), now, now))
    return "updated" if exists else "inserted"

def record_run(conn, platform, owner, mode, inserted, updated, duration_ms, started, finished):
    conn.execute(
        "INSERT INTO scan_runs(platform,owner,mode,inserted,updated,duration_ms,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?)",
        (platform, owner, mode, inserted, updated, duration_ms, started, finished))
