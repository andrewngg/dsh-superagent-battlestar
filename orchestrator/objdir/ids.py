"""Short-id helpers for the Object Directory (pure functions, stdlib only)."""


def short_id(kind, native):
    """Stable short id: repo name (after last '/') or hostname, lower-cased."""
    tail = str(native).rstrip("/").split("/")[-1].split(":")[-1].strip().lower()
    return f"{kind}:{tail}"


def qualified_id(kind, native):
    """Disambiguated id for repos whose short name collides across owners: kind:owner--name."""
    parts = str(native).strip("/").split("/")
    if len(parts) < 2:
        return short_id(kind, native)
    prefix = "--".join(p.strip().lower() for p in parts[:-1] if p.strip())
    tail = parts[-1].strip().lower()
    return f"{kind}:{prefix}--{tail}"


def choose_id(kind, native, sibling_ids=(), has_clash=False):
    """Decide the id an upsert for (kind, native) should use.

    sibling_ids: ids already held by rows with the same (kind, native) on other platforms.
    has_clash: another native id currently occupies the bare short id.
    """
    sid = short_id(kind, native)
    for sib in sibling_ids:
        if sib != sid:
            return sib
    if has_clash:
        return qualified_id(kind, native)
    return sid
