"""Adapt the SQL hivemind emits so stock Postgres accepts it.

Hivemind's backend is Postgres running Activeloop's `pg_deeplake` table access
method (see `cpp/deeplake_pg/extension_init.cpp` in activeloopai/deeplake:
`PG_MODULE_MAGIC`, `_PG_init`, `deeplake_tableam_handler`). Everything else it
sends -- `::jsonb` casts, `information_schema`, `ARRAY[...]::float4[]`,
`array_length()`, `ILIKE`, parenthesised UNION operands -- is ordinary
Postgres and runs untouched.

So only the two storage-engine clauses need handling, and `<#>` /
`BM25_SIMILARITY` are supplied by schema/bootstrap.sql rather than rewritten.

One literal is rewritten: the `'...'::jsonb` transcript line. Every other
literal goes through sqlStr(), which doubles backslashes, and the store runs
with standard_conforming_strings off to collapse them. The capture hooks
instead embed the line raw, doubling only `'` (capture.ts,
session-insert-sql.ts), so with that setting `\"` collapsed to `"` and the
insert failed. Doubling backslashes in exactly those literals gives them the
same escaping as everything else.
"""

from __future__ import annotations

import re
from typing import NamedTuple

# `CREATE TABLE (...) USING deeplake` -- selects the pg_deeplake table access
# method. Without the extension built, tables use Postgres' default heap.
_USING_ENGINE_RE = re.compile(
    r"\s+using\s+deeplake\s*$", re.IGNORECASE
)

# `CREATE INDEX ... USING deeplake_index ("col")` -- the BM25/vector index is
# a pg_deeplake access method with no stock-Postgres equivalent.
_DEEPLAKE_INDEX_RE = re.compile(
    r"create\s+index\b.*?\busing\s+deeplake_index\b.*", re.IGNORECASE | re.DOTALL
)


# Pulls the table and column out of the BM25 index DDL so the store can
# register them for corpus statistics:
#   CREATE INDEX IF NOT EXISTS idx_content_bm25 ON "memory" USING deeplake_index ("content")
_INDEX_TARGET_RE = re.compile(
    r"""\bon\s+"?(?P<table>[A-Za-z_][A-Za-z0-9_]*)"?\s+
        using\s+deeplake_index\s*\(\s*"?(?P<column>[A-Za-z_][A-Za-z0-9_]*)"?\s*\)""",
    re.IGNORECASE | re.VERBOSE,
)


# Every single-quoted literal, left to right, so a quote inside one literal is
# never mistaken for the start of another; `''` is an escaped quote. Group 2 is
# set when the literal is cast to jsonb -- the only raw-escaped literal.
_LITERAL_RE = re.compile(r"'((?:[^']|'')*)'(\s*::\s*jsonb\b)?", re.IGNORECASE)


def _escape_raw_jsonb(match: re.Match) -> str:
    if match.group(2) is None:
        return match.group(0)
    return "'" + match.group(1).replace("\\", "\\\\") + "'" + match.group(2)


# `LIKE ... ESCAPE '\'`: the plugin writes the escape character as `'\'`
# (one backslash, standard-conforming syntax). With standard_conforming_strings
# off, which every other literal needs, that backslash escapes the closing
# quote and the statement is a syntax error, so the memory shell's grep, find
# and ls over /sessions and /summaries failed. Spell it `'\\'` (still one
# backslash under that setting).
_ESCAPE_BACKSLASH_RE = re.compile(r"(\bESCAPE\s*)'\\'(?!')", re.IGNORECASE)


class Translated(NamedTuple):
    """A statement ready to run, or a directive the store answers itself."""

    sql: str
    is_noop: bool = False
    # (table, column) when this was a BM25 index request.
    bm25_target: tuple[str, str] | None = None


def translate(sql: str) -> Translated:
    """Convert one hivemind statement into something stock Postgres accepts."""
    stripped = sql.strip().rstrip(";")

    if _DEEPLAKE_INDEX_RE.match(stripped):
        target = _INDEX_TARGET_RE.search(stripped)
        return Translated(
            sql=stripped,
            is_noop=True,
            bm25_target=(target.group("table"), target.group("column")) if target else None,
        )

    # Only ever touches the tail of a CREATE TABLE, never a literal: the
    # regex is anchored to end-of-statement.
    sql = _USING_ENGINE_RE.sub("", stripped)
    if "escape" in sql.lower():
        sql = _ESCAPE_BACKSLASH_RE.sub(lambda m: m.group(1) + "'\\\\'", sql)
    if "jsonb" in sql.lower():
        sql = _LITERAL_RE.sub(_escape_raw_jsonb, sql)
    return Translated(sql=sql)


def is_write(sql: str) -> bool:
    """True when the statement mutates data or schema."""
    head = sql.lstrip().split(None, 1)
    if not head:
        return False
    return head[0].upper() in {"INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP"}
