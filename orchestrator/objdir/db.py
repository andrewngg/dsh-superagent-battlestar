import json, sqlite3
from datetime import datetime, timezone
from pathlib import Path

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

def short_id(kind, native):
    """Stable short id: repo name (after last '/') or hostname, lower-cased."""
    tail = str(native).rstrip("/").split("/")[-1].split(":")[-1].strip().lower()
    return f"{kind}:{tail}"

def upsert(conn, kind, platform, native_id, name="", url="", payload=None):
    """Insert or update one object. Returns 'inserted' or 'updated' (idempotency)."""
    now = utcnow()
    sid = short_id(kind, native_id)
    exists = conn.execute(
        "SELECT 1 FROM objects WHERE platform=? AND kind=? AND native_id=?",
        (platform, kind, native_id)).fetchone()
    conn.execute(
        """INSERT INTO objects(id,kind,platform,native_id,name,url,payload,first_seen,last_seen)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(platform,kind,native_id) DO UPDATE SET
             id=excluded.id, name=excluded.name, url=excluded.url,
             payload=excluded.payload, last_seen=excluded.last_seen""",
        (sid, kind, platform, str(native_id), name, url,
         json.dumps(payload or {}, ensure_ascii=False, sort_keys=True), now, now))
    return "updated" if exists else "inserted"

def record_run(conn, platform, owner, mode, inserted, updated, duration_ms, started, finished):
    conn.execute(
        "INSERT INTO scan_runs(platform,owner,mode,inserted,updated,duration_ms,started_at,finished_at) VALUES(?,?,?,?,?,?,?,?)",
        (platform, owner, mode, inserted, updated, duration_ms, started, finished))
