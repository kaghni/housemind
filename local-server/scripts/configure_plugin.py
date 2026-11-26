"""Point the Hivemind plugin at this local server.

Merges into ~/.deeplake/credentials.json (on Windows
%USERPROFILE%\\.deeplake\\credentials.json) without dropping any key that is
already there:

- `apiUrl` is set to the local server.
- `autoupdate` is set to false, so the plugin never replaces itself with
  upstream's npm release (which would drop Housemind's patches).
- `token` and `orgId` are filled with `local` only when missing. The plugin
  refuses to start without them; the local server ignores their values.
- `workspaceId` defaults to `default` when missing.

If the file already points somewhere else (for example the Deeplake cloud),
it is copied to credentials.json.cloud-backup first, once. Restore that file
to go back.

    python scripts/configure_plugin.py [--api-url URL] [--path FILE]
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

DEFAULT_API_URL = "http://127.0.0.1:8787"


def default_path() -> Path:
    return Path.home() / ".deeplake" / "credentials.json"


def configure(path: Path, api_url: str) -> dict:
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
    merged["autoupdate"] = False
    merged.setdefault("token", "local")
    merged.setdefault("orgId", "local")
    merged.setdefault("workspaceId", "default")

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass  # Windows ignores POSIX modes; the file lives in the user's profile.
    os.replace(tmp, path)
    return merged


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--api-url", default=DEFAULT_API_URL)
    parser.add_argument("--path", type=Path, default=None,
                        help="credentials file (default: ~/.deeplake/credentials.json)")
    args = parser.parse_args(argv)
    path = args.path or default_path()
    merged = configure(path, args.api_url)
    print(f"{path}: apiUrl={merged['apiUrl']} workspaceId={merged['workspaceId']} autoupdate=false")
    return 0


if __name__ == "__main__":
    sys.exit(main())
