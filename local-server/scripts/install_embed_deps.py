"""Install the plugin's embedding runtime and turn semantic recall on.

Does what upstream's `hivemind embeddings install` does, without the npm
global CLI, on macOS, Linux and Windows:

1. Writes ~/.hivemind/embed-deps/package.json declaring
   @huggingface/transformers (merged: any dependency already declared there,
   such as the code-graph parsers, is kept) and runs `npm install` in it.
   onnxruntime-node ships prebuilt binaries for darwin, linux and win32
   (x64 and arm64), so nothing is compiled.
2. Sets `embeddings.enabled = true` in ~/.deeplake/config.json (merged).

The plugin's capture and recall hooks then link their node_modules to the
shared install (a symlink on POSIX, a directory junction on Windows) and start
the embed daemon on first use. Needs Node.js and npm on PATH (Claude Code
users already have them). Safe to re-run.

    python scripts/install_embed_deps.py [--home DIR] [--skip-npm]
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

# The version upstream's lockfile resolves for v0.7.148 (package-lock.json).
TRANSFORMERS = ("@huggingface/transformers", "3.8.1")


def _merge_json(path: Path, patch_fn) -> dict:
    data: dict = {}
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except ValueError as exc:
            raise SystemExit(f"{path} is not valid JSON ({exc}); fix or move it first")
        if not isinstance(data, dict):
            raise SystemExit(f"{path} does not hold a JSON object; fix or move it first")
    patch_fn(data)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return data


def write_package_json(shared: Path) -> dict:
    def patch(pkg: dict) -> None:
        pkg.setdefault("name", "hivemind-embed-deps")
        pkg.setdefault("version", "1.0.0")
        pkg["private"] = True
        deps = pkg.setdefault("dependencies", {})
        deps[TRANSFORMERS[0]] = TRANSFORMERS[1]
    return _merge_json(shared / "package.json", patch)


def enable_embeddings(home: Path) -> dict:
    def patch(cfg: dict) -> None:
        emb = cfg.get("embeddings") if isinstance(cfg.get("embeddings"), dict) else {}
        emb["enabled"] = True
        cfg["embeddings"] = emb
    return _merge_json(home / ".deeplake" / "config.json", patch)


def npm_install(shared: Path) -> None:
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm") or shutil.which("npm")
    if not npm:
        raise SystemExit("npm not found on PATH; install Node.js (https://nodejs.org) first")
    subprocess.run(
        [npm, "install", "--omit=dev", "--no-package-lock", "--no-audit", "--no-fund"],
        cwd=shared, check=True,
    )
    marker = shared / "node_modules" / "@huggingface" / "transformers" / "package.json"
    if not marker.exists():
        raise SystemExit(f"npm finished but {marker} is missing")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--home", type=Path, default=Path.home())
    parser.add_argument("--skip-npm", action="store_true", help="only write the config files")
    args = parser.parse_args(argv)
    shared = args.home / ".hivemind" / "embed-deps"
    shared.mkdir(parents=True, exist_ok=True)
    write_package_json(shared)
    if not args.skip_npm:
        print(f"installing {TRANSFORMERS[0]}@{TRANSFORMERS[1]} into {shared} (several hundred MB, first time only)")
        npm_install(shared)
    enable_embeddings(args.home)
    print(f"embeddings enabled ({args.home / '.deeplake' / 'config.json'})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
