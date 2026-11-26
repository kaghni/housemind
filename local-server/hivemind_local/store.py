"""Postgres-backed store standing in for the Deeplake managed tables.

One schema per workspace inside a single database, so `table_schema` in
hivemind's `information_schema` introspection resolves naturally and two
workspaces can share a server without colliding.

Connections are pooled per thread; several Claude sessions and their hooks
write concurrently, and Postgres handles that natively.
"""

from __future__ import annotations

import os
import re
import threading
from pathlib import Path

import psycopg

from .translate import Translated, is_write, translate

BOOTSTRAP_SQL = Path(__file__).resolve().parent.parent / "schema" / "bootstrap.sql"

_SAFE_SCHEMA_RE = re.compile(r"[^A-Za-z0-9_]")


def dsn() -> str:
    return os.environ.get("HIVEMIND_LOCAL_DSN", "dbname=housemind user=housemind")


def safe_schema(workspace: str) -> str:
    """Postgres schema name for a workspace id."""
    cleaned = _SAFE_SCHEMA_RE.sub("_", workspace).lower().strip("_")
    return cleaned or "default_ws"


class Store:
    def __init__(self, conninfo: str | None = None) -> None:
        self._dsn = conninfo or dsn()
        self._local = threading.local()
        self._bootstrapped: set[str] = set()
        self._lock = threading.Lock()
        # Set when rows or registrations have changed since the last refresh.
        self._stats_stale = True

    def _connection(self) -> psycopg.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is not None and not conn.closed:
            return conn
        conn = psycopg.connect(self._dsn, autocommit=True)
        # Hivemind's sqlStr() escapes every backslash as `\\` (src/utils/sql.ts)
        # because its endpoint has no parameterised queries. That round-trips
        # only if the server collapses backslash escapes inside literals.
        # Postgres defaults standard_conforming_strings to on, which would
        # store `\\` verbatim and double every backslash -- silently corrupting
        # any stored code, regex or JSON. Turning it off restores the escaping
        # rules the client was written against.
        conn.execute("SET standard_conforming_strings = off")
        # That escaping is intended, so don't log a WARNING + HINT for every
        # backslash: on transcript inserts that grew the server log by GBs.
        conn.execute("SET escape_string_warning = off")
        self._local.conn = conn
        return conn

    def ensure_workspace(self, workspace: str) -> str:
        """Create the workspace schema and install the SQL shims once."""
        schema = safe_schema(workspace)
        with self._lock:
            if schema in self._bootstrapped:
                return schema
            conn = self._connection()
            conn.execute(f'CREATE SCHEMA IF NOT EXISTS "{schema}"')
            # Functions and operators live in the shared public schema so a
            # single definition serves every workspace.
            conn.execute(BOOTSTRAP_SQL.read_text())
            self._bootstrapped.add(schema)
            return schema

    def register_bm25(self, schema: str, table: str, column: str) -> None:
        """Record a BM25-indexed column and mark statistics as stale."""
        conn = self._connection()
        conn.execute(
            "SELECT hivemind_bm25_register(%s, %s, %s)", (schema, table, column)
        )
        with self._lock:
            self._stats_stale = True

    def refresh_bm25(self) -> int:
        """Recompute BM25 corpus statistics. Safe to call on a timer."""
        conn = self._connection()
        row = conn.execute("SELECT hivemind_bm25_refresh()").fetchone()
        with self._lock:
            self._stats_stale = False
        return int(row[0]) if row else 0

    def stats_are_stale(self) -> bool:
        with self._lock:
            return self._stats_stale

    def list_tables(self, workspace: str) -> list[str]:
        schema = self.ensure_workspace(workspace)
        conn = self._connection()
        rows = conn.execute(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = %s",
            (schema,),
        ).fetchall()
        return [r[0] for r in rows]

    def execute(self, workspace: str, sql: str) -> tuple[list[str], list[list[object]]]:
        """Run one hivemind statement; return (columns, rows)."""
        schema = self.ensure_workspace(workspace)
        plan: Translated = translate(sql)
        if plan.is_noop:
            if plan.bm25_target is not None:
                table, column = plan.bm25_target
                self.register_bm25(schema, table, column)
            return [], []

        if is_write(plan.sql):
            with self._lock:
                self._stats_stale = True

        conn = self._connection()
        with conn.cursor() as cursor:
            # search_path scopes unqualified table names to this workspace and
            # still exposes public for <#> and bm25_similarity.
            cursor.execute(f'SET search_path TO "{schema}", public')
            cursor.execute(plan.sql)
            if cursor.description is None:
                return [], []
            columns = [d.name for d in cursor.description]
            rows = [list(r) for r in cursor.fetchall()]
        return columns, rows
