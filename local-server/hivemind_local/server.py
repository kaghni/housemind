"""A local stand-in for api.deeplake.ai, speaking hivemind's three routes.

    POST /workspaces/{ws}/tables/query   {"query": "<sql>"} -> {columns, rows, row_count}
    GET  /workspaces/{ws}/tables         -> {"tables": [{"table_name": ...}]}
    GET  /orgs                           -> [{"id", "name"}]   (used only by login)

Every request must pass `_reject_reason()` first. Binding to loopback is not
enough on its own: any web page the user opens can send a no-preflight POST to
127.0.0.1, and DNS rebinding can make one look same-origin. So the server
requires, on every route:

- a Host header naming this server exactly (127.0.0.1:<port> or
  localhost:<port>), which defeats DNS rebinding;
- no Origin header and no cross-site Sec-Fetch-Site, which no browser request
  can omit and the plugin (Node fetch) never sends;
- `Authorization: Bearer <token>` matching the token in the server config file
  (see `load_token()`), compared in constant time;
- for POST, `Content-Type: application/json`, which a browser cannot send
  cross-origin without a CORS preflight this server never answers.

Run with `python3 -m hivemind_local.server`.
"""

from __future__ import annotations

import hmac
import json
import os
import re
import sys
import threading
import time
from datetime import date, datetime
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import UUID

from .store import Store

DEFAULT_PORT = 8787
MAX_BODY_BYTES = 32 * 1024 * 1024

_QUERY_ROUTE = re.compile(r"^/workspaces/(?P<ws>[^/]+)/tables/query$")
_TABLES_ROUTE = re.compile(r"^/workspaces/(?P<ws>[^/]+)/tables$")

STORE = Store()

# Set by main() before the server accepts connections.
PORT: int = DEFAULT_PORT
TOKEN: str = ""


def server_config_path() -> Path:
    """The file holding the server's bearer token (written by setup, mode 0600)."""
    override = os.environ.get("HOUSEMIND_SERVER_CONFIG")
    if override:
        return Path(override)
    return Path.home() / ".housemind" / "server.json"


def load_token(path: Path) -> str:
    """Read the bearer token; refuse to run without one (fail closed)."""
    try:
        token = json.loads(path.read_text(encoding="utf-8")).get("token")
    except (OSError, ValueError, AttributeError) as exc:
        raise SystemExit(f"cannot read the server token from {path}: {exc}. Run the setup script.")
    if not isinstance(token, str) or len(token) < 16:
        raise SystemExit(f"{path} has no usable \"token\". Run the setup script.")
    return token


def _json_safe(value: object) -> object:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).decode("utf-8", "replace")
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    return str(value)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "hivemind-local"

    def log_message(self, fmt: str, *args: object) -> None:
        if os.environ.get("HIVEMIND_LOCAL_DEBUG"):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send(self, status: int, payload: object) -> None:
        # Postgres hands back Decimal, datetime, memoryview and friends; the
        # wire format hivemind parses is plain JSON, so coerce the stragglers.
        body = json.dumps(payload, default=_json_safe).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _reject_reason(self, require_json: bool) -> tuple[int, str] | None:
        """Why this request must be refused, or None when it may proceed."""
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}:
            return 403, "bad host"
        if self.headers.get("Origin") is not None:
            return 403, "cross-origin requests are refused"
        fetch_site = self.headers.get("Sec-Fetch-Site")
        if fetch_site is not None and fetch_site.strip().lower() != "none":
            return 403, "cross-site requests are refused"
        auth = self.headers.get("Authorization") or ""
        scheme, _, presented = auth.partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(
            presented.strip().encode("utf-8"), TOKEN.encode("utf-8")
        ):
            return 401, "missing or wrong bearer token"
        if require_json:
            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if ctype != "application/json":
                return 415, "Content-Type must be application/json"
        return None

    def _refused(self, require_json: bool) -> bool:
        reason = self._reject_reason(require_json)
        if reason is None:
            return False
        status, message = reason
        self.log_message("refused %s %s: %s", self.command, self.path, message)
        # The body was never read; close rather than leave it in the stream.
        self.close_connection = True
        self._send(status, {"error": message})
        return True

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if self._refused(require_json=False):
            return
        tables = _TABLES_ROUTE.match(self.path)
        if tables:
            names = STORE.list_tables(tables.group("ws"))
            self._send(200, {"tables": [{"table_name": n} for n in names]})
            return
        if self.path.rstrip("/") == "/orgs":
            self._send(200, [{"id": "local", "name": "local"}])
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        if self._refused(require_json=True):
            return
        query = _QUERY_ROUTE.match(self.path)
        if not query:
            self._send(404, {"error": "not found"})
            return

        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY_BYTES:
            self._send(413, {"error": "body too large"})
            return
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            self._send(400, {"error": "invalid JSON"})
            return

        sql = (payload or {}).get("query")
        if not isinstance(sql, str) or not sql.strip():
            self._send(400, {"error": "missing query"})
            return

        try:
            columns, rows = STORE.execute(query.group("ws"), sql)
        except Exception as exc:  # surfaced to hivemind as a query error
            self.log_message("query failed: %s :: %s", exc, sql)
            self._send(500, {"error": str(exc)})
            return

        self._send(200, {"columns": columns, "rows": rows, "row_count": len(rows)})


def _stats_refresher(interval_seconds: float) -> None:
    """Keep BM25 corpus statistics current without blocking any query.

    Refreshing on every write would be far too costly (it re-tokenises every
    indexed document), and never refreshing leaves IDF stuck at the cold-start
    fallback, so this trails writes on a timer.
    """
    while True:
        time.sleep(interval_seconds)
        try:
            if STORE.stats_are_stale():
                STORE.refresh_bm25()
        except Exception as exc:  # never take the server down for statistics
            if os.environ.get("HIVEMIND_LOCAL_DEBUG"):
                sys.stderr.write(f"bm25 refresh failed: {exc}\n")


def main() -> None:
    global PORT, TOKEN
    port = int(os.environ.get("HIVEMIND_LOCAL_PORT", DEFAULT_PORT))
    PORT = port
    TOKEN = load_token(server_config_path())
    interval = float(os.environ.get("HIVEMIND_LOCAL_STATS_INTERVAL", 600))
    threading.Thread(
        target=_stats_refresher, args=(interval,), daemon=True
    ).start()
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    sys.stderr.write(f"hivemind-local listening on http://127.0.0.1:{port}\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
