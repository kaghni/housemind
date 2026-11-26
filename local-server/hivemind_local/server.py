"""A local stand-in for api.deeplake.ai, speaking hivemind's three routes.

    POST /workspaces/{ws}/tables/query   {"query": "<sql>"} -> {columns, rows, row_count}
    GET  /workspaces/{ws}/tables         -> {"tables": [{"table_name": ...}]}
    GET  /orgs                           -> [{"id", "name"}]   (used only by login)

Bearer tokens are accepted and ignored: this binds to loopback and serves a
single user. Run with `python3 -m hivemind_local.server`.
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from datetime import date, datetime
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import UUID

from .store import Store

DEFAULT_PORT = 8787
MAX_BODY_BYTES = 32 * 1024 * 1024

_QUERY_ROUTE = re.compile(r"^/workspaces/(?P<ws>[^/]+)/tables/query$")
_TABLES_ROUTE = re.compile(r"^/workspaces/(?P<ws>[^/]+)/tables$")

STORE = Store()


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

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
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
    port = int(os.environ.get("HIVEMIND_LOCAL_PORT", DEFAULT_PORT))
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
