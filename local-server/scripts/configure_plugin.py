"""Point the Hivemind plugin at this local server, and give both a shared token.

1. The server token lives in ~/.housemind/server.json (mode 0600), which only
   the server reads. It is generated once with secrets.token_urlsafe(32) and
   reused on every later run, so re-running setup never locks the plugin out.

2. ~/.deeplake/credentials.json (on Windows %USERPROFILE%\\.deeplake\\...) is
   merged, never replaced; every key not listed here is kept:

   - `token` is set to the server token. The plugin sends it as
     `Authorization: Bearer <token>` on every request; the server refuses
     requests without it.
   - `apiUrl` is set to the local server.
   - `autoupdate` is set to false, so the plugin never replaces itself with
     upstream's npm release (which would drop Housemind's patches).
   - `orgId` is filled with `local` and `workspaceId` with `default`, only when
     missing. The plugin refuses to start without an orgId.

If credentials.json already pointed somewhere else (for example the Deeplake
cloud), it is copied to credentials.json.cloud-backup first, once. Restore that
file to go back.

    python scripts/configure_plugin.py [--api-url URL] [--path FILE] [--server-config FILE]
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import sys
from pathlib import Path

DEFAULT_API_URL = "http://127.0.0.1:8787"


def default_credentials_path() -> Path:
    return Path.home() / ".deeplake" / "credentials.json"


def default_server_config_path() -> Path:
    override = os.environ.get("HOUSEMIND_SERVER_CONFIG")
    return Path(override) if override else Path.home() / ".housemind" / "server.json"


def _write_private(path: Path, data: dict) -> None:
    """Write JSON atomically, readable by the owner only (0600 on POSIX).

    The temp file is created with mode 0600 from the start, so the secret is
    never briefly readable by others. Windows ignores POSIX modes; files under
    the user's profile are private to that user by default ACLs.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(data, indent=2) + "\n")
    os.replace(tmp, path)


def ensure_server_token(path: Path) -> str:
    """Return the server's token, generating and saving one if none exists."""
    if path.exists():
        try:
            token = json.loads(path.read_text(encoding="utf-8")).get("token")
        except (ValueError, AttributeError) as exc:
            raise SystemExit(f"{path} is not valid JSON ({exc}); fix or move it first")
        if isinstance(token, str) and len(token) >= 16:
            return token
    token = secrets.token_urlsafe(32)
    _write_private(path, {"token": token})
    return token


def configure(path: Path, api_url: str, token: str) -> dict:
    existing: dict = {}
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except ValueError as exc:
            # Never overwrite a file we cannot read: it may hold a real token.
            raise SystemExit(f"{path} is not valid JSON ({exc}); fix or move it first")
        if not isinstance(existing, dict):
            raise SystemExit(f"{path} does not hold a JSON object; fix or move it first")

        backup = path.with_name(path.name + ".cloud-backup")
        if existing.get("apiUrl") != api_url and not backup.exists():
            shutil.copy2(path, backup)

    merged = dict(existing)
    merged["apiUrl"] = api_url
    merged["token"] = token
    merged["autoupdate"] = False
    merged.setdefault("orgId", "local")
    merged.setdefault("workspaceId", "default")
    _write_private(path, merged)
    return merged


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--api-url", default=DEFAULT_API_URL)
    parser.add_argument("--path", type=Path, default=None,
                        help="credentials file (default: ~/.deeplake/credentials.json)")
    parser.add_argument("--server-config", type=Path, default=None,
                        help="server token file (default: ~/.housemind/server.json)")
    args = parser.parse_args(argv)
    token = ensure_server_token(args.server_config or default_server_config_path())
    path = args.path or default_credentials_path()
    merged = configure(path, args.api_url, token)
    print(f"{path}: apiUrl={merged['apiUrl']} workspaceId={merged['workspaceId']} autoupdate=false token=set")
    return 0


if __name__ == "__main__":
    sys.exit(main())
