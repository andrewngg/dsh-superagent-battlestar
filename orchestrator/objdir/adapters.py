"""READ-only adapters for GitHub / GitLab / Gitee. Stdlib only, tokens from env."""
import json, os, urllib.parse, urllib.request

class FetchError(RuntimeError):
    pass

def _get_json(url, token=None, headers=None):
    req = urllib.request.Request(url, headers={
        "Accept": "application/json", "User-Agent": "battlestar-orchestrator/1",
        **({"Authorization": f"Bearer {token}"} if token else {}),
        **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception as e:  # surface as FetchError, never silently swallow
        raise FetchError(f"GET {url} failed: {e}") from e

def _norm(repo, platform):
    full = repo.get("full_name") or repo.get("path_with_namespace") or repo.get("name") or ""
    return {"kind": "repo", "platform": platform, "native_id": full,
            "name": repo.get("name") or full.rsplit("/", 1)[-1],
            "url": repo.get("html_url") or repo.get("web_url") or repo.get("url") or "",
            "payload": {k: repo.get(k) for k in ("id", "description", "default_branch", "private", "updated_at") if k in repo}}

def github_repos(owner, token=None, per_page=100):
    token = token or os.environ.get("GITHUB_TOKEN")
    out, page = [], 1
    while True:
        q = urllib.parse.urlencode({"per_page": per_page, "page": page, "type": "owner"})
        kind = "orgs" if owner else "user"
        base = f"https://api.github.com/{kind}/{urllib.parse.quote(owner)}/repos" if owner else "https://api.github.com/user/repos"
        batch = _get_json(f"{base}?{q}", token)
        out += [_norm(r, "github") for r in batch]
        if len(batch) < per_page:
            return out
        page += 1

def gitlab_repos(owner, token=None, per_page=100):
    token = token or os.environ.get("GITLAB_TOKEN")
    out, page = [], 1
    while True:
        q = urllib.parse.urlencode({"per_page": per_page, "page": page, "membership": "true"})
        base = (f"https://gitlab.com/api/v4/groups/{urllib.parse.quote(owner, safe='')}/projects"
                if owner else "https://gitlab.com/api/v4/projects")
        batch = _get_json(f"{base}?{q}", token, {"PRIVATE-TOKEN": token} if token else None)
        out += [_norm(r, "gitlab") for r in batch]
        if len(batch) < per_page:
            return out
        page += 1

def gitee_repos(owner, token=None, per_page=100):
    token = token or os.environ.get("GITEE_TOKEN")
    out, page = [], 1
    while True:
        params = {"per_page": per_page, "page": page}
        if token:
            params["access_token"] = token
        q = urllib.parse.urlencode(params)
        if not owner:
            raise FetchError("gitee scan requires --owner (no unauthenticated user listing)")
        batch = _get_json(f"https://gitee.com/api/v5/orgs/{urllib.parse.quote(owner)}/repos?{q}")
        out += [_norm(r, "gitee") for r in batch]
        if len(batch) < per_page:
            return out
        page += 1

ADAPTERS = {"github": github_repos, "gitlab": gitlab_repos, "gitee": gitee_repos}

def fixture_repos(platforms=("github", "gitlab", "gitee"), owner="stablyai", count=1):
    """Offline fixture: same short name on every platform (acceptance data)."""
    return [ {"kind": "repo", "platform": p, "native_id": f"{owner}/fsi",
              "name": "fsi", "url": "", "payload": {"fixture": True}}
             for p in platforms] + [
            {"kind": "repo", "platform": platforms[i % len(platforms)],
             "native_id": f"{owner}/repo-{i:02d}", "name": f"repo-{i:02d}",
             "url": "", "payload": {"fixture": True}}
            for i in range(max(0, count - 1))]

def fixture_node():
    return {"kind": "node", "platform": "battlestar", "native_id": "mika",
            "name": "mika", "url": "",
            "payload": {"hostname": "mika", "ip": "100.101.102.103", "status": "offline"}}
