"""READ-only adapters for GitHub / GitLab / Gitee. Stdlib only, tokens from env."""
import json, os, urllib.error, urllib.parse, urllib.request

MAX_PAGES = 50  # hard cap per platform per scan (50 * per_page objects)

class FetchError(RuntimeError):
    def __init__(self, msg, status=None):
        super().__init__(msg)
        self.status = status

def _redact(url, token=None):
    """Drop query values (access_token etc.) from a URL before it reaches an error message."""
    try:
        parts = urllib.parse.urlsplit(url)
        q = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
        if q:
            safe = [(k, "***" if k.lower() in ("access_token", "token", "private_token") else v)
                    for k, v in q]
            url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path,
                                           urllib.parse.urlencode(safe), ""))
        else:
            url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
    except Exception:
        url = "<unparseable url>"
    if token:
        url = url.replace(token, "***")
    return url

def _get_json(url, token=None, headers=None):
    req = urllib.request.Request(url, headers={
        "Accept": "application/json", "User-Agent": "battlestar-orchestrator/1",
        **({"Authorization": f"Bearer {token}"} if token else {}),
        **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception as e:  # surface as FetchError, never silently swallow
        status = e.code if isinstance(e, urllib.error.HTTPError) else None
        msg = str(e)
        if token:
            msg = msg.replace(token, "***")
        raise FetchError(f"GET {_redact(url, token)} failed: {msg}", status=status) from None

def _check_batch(batch, platform, page):
    if not isinstance(batch, list):
        raise FetchError(f"{platform} page {page}: unexpected response type {type(batch).__name__}")
    return batch

def _norm(repo, platform):
    full = repo.get("full_name") or repo.get("path_with_namespace") or repo.get("name") or ""
    return {"kind": "repo", "platform": platform, "native_id": full,
            "name": repo.get("name") or full.rsplit("/", 1)[-1],
            "url": repo.get("html_url") or repo.get("web_url") or repo.get("url") or "",
            "payload": {k: repo.get(k) for k in ("id", "description", "default_branch", "private", "updated_at") if k in repo}}

def github_repos(owner, token=None, per_page=100):
    token = token or os.environ.get("GITHUB_TOKEN")
    if owner:
        base = f"https://api.github.com/orgs/{urllib.parse.quote(owner)}/repos"
        fallback = f"https://api.github.com/users/{urllib.parse.quote(owner)}/repos"
    else:
        base, fallback = "https://api.github.com/user/repos", None
    q = urllib.parse.urlencode({"per_page": per_page, "type": "owner"})
    out = []
    for page in range(1, MAX_PAGES + 1):
        try:
            batch = _get_json(f"{base}?{q}&page={page}", token)
        except FetchError as e:
            if page == 1 and fallback and e.status == 404:
                base = fallback
                batch = _get_json(f"{base}?{q}&page={page}", token)
            else:
                raise
        batch = _check_batch(batch, "github", page)
        out += [_norm(r, "github") for r in batch]
        if len(batch) < per_page:
            return out
    raise FetchError(f"github: pagination exceeded MAX_PAGES={MAX_PAGES}")

def gitlab_repos(owner, token=None, per_page=100):
    token = token or os.environ.get("GITLAB_TOKEN")
    group_base = (f"https://gitlab.com/api/v4/groups/{urllib.parse.quote(owner, safe='')}/projects"
                  if owner else "https://gitlab.com/api/v4/projects")
    base = group_base
    # GitLab personal tokens: send only PRIVATE-TOKEN (never both auth headers).
    headers = {"PRIVATE-TOKEN": token} if token else None

    def _user_projects_base(username):
        """Personal namespaces are not groups: look up the user id, then list their projects."""
        q = urllib.parse.urlencode({"username": username})
        users = _check_batch(
            _get_json(f"https://gitlab.com/api/v4/users?{q}", None, headers), "gitlab", 0)
        for u in users:
            if str(u.get("username", "")).lower() == username.lower() and u.get("id") is not None:
                return f"https://gitlab.com/api/v4/users/{u['id']}/projects"
        return None

    out = []
    for page in range(1, MAX_PAGES + 1):
        params = {"per_page": per_page, "page": page}
        if not owner:
            params["membership"] = "true"
        q = urllib.parse.urlencode(params)
        try:
            batch = _get_json(f"{base}?{q}", None, headers)
        except FetchError as e:
            if page == 1 and base == group_base and owner and e.status == 404:
                base = _user_projects_base(owner)
                if not base:
                    raise
                batch = _get_json(f"{base}?{q}", None, headers)
            else:
                raise
        batch = _check_batch(batch, "gitlab", page)
        out += [_norm(r, "gitlab") for r in batch]
        if len(batch) < per_page:
            return out
    raise FetchError(f"gitlab: pagination exceeded MAX_PAGES={MAX_PAGES}")

def gitee_repos(owner, token=None, per_page=100):
    token = token or os.environ.get("GITEE_TOKEN")
    if not owner:
        raise FetchError("gitee scan requires --owner (no unauthenticated user listing)")
    base = f"https://gitee.com/api/v5/orgs/{urllib.parse.quote(owner)}/repos"
    fallback = f"https://gitee.com/api/v5/users/{urllib.parse.quote(owner)}/repos"
    out = []
    for page in range(1, MAX_PAGES + 1):
        params = {"per_page": per_page, "page": page}
        if token:
            params["access_token"] = token
        url = f"{base}?{urllib.parse.urlencode(params)}"
        try:
            batch = _get_json(url)
        except FetchError as e:
            if page == 1 and e.status == 404:
                base = fallback
                batch = _get_json(f"{base}?{urllib.parse.urlencode(params)}")
            else:
                raise
        batch = _check_batch(batch, "gitee", page)
        out += [_norm(r, "gitee") for r in batch]
        if len(batch) < per_page:
            return out
    raise FetchError(f"gitee: pagination exceeded MAX_PAGES={MAX_PAGES}")

ADAPTERS = {"github": github_repos, "gitlab": gitlab_repos, "gitee": gitee_repos}

def fixture_repos(platforms=("github", "gitlab", "gitee"), owner="stablyai", count=1):
    """Offline fixture: same short name on every platform (acceptance data)."""
    platforms = list(platforms)
    if not platforms:
        return []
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
