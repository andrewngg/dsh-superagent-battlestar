CREATE TABLE IF NOT EXISTS objects (
  id          TEXT NOT NULL,          -- stable short id, e.g. repo:fsi / node:mika
  kind        TEXT NOT NULL,          -- repo | node
  platform    TEXT NOT NULL,          -- github | gitlab | gitee | battlestar
  native_id   TEXT NOT NULL,          -- platform-native identifier (full_name / deviceId)
  name        TEXT NOT NULL DEFAULT '',
  url         TEXT NOT NULL DEFAULT '',
  payload     TEXT NOT NULL DEFAULT '{}',
  first_seen  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  UNIQUE (platform, kind, native_id)
);
CREATE INDEX IF NOT EXISTS idx_objects_id ON objects(id);
CREATE INDEX IF NOT EXISTS idx_objects_kind ON objects(kind);
CREATE TABLE IF NOT EXISTS scan_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'online',
  inserted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);
