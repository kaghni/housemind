"""Embed memory summaries that have no vector yet, so recall can find them.

Rows without a vector are invisible to semantic recall. Uses the plugin's own
embed daemon, so vectors match what the wiki worker writes. Only ever sets
summary_embedding on rows where it is empty. Safe to re-run.

    ./.venv/bin/python scripts/backfill_memory_embeddings.py <workspace-schema>

The schema is your workspace id as the server names it (lower-cased, anything
outside [a-z0-9_] replaced by `_`); `psql -c '\\dn' housemind` lists them.
Needs the plugin's embed daemon running (macOS/Linux: a Unix socket in ~/.hivemind/run).
"""
import json
import os
import socket
import sys

import psycopg

# Housemind keeps the daemon socket in a private per-user dir, not /tmp.
SOCKET = os.path.join(os.path.expanduser("~"), ".hivemind", "run", f"hivemind-embed-{os.getuid()}.sock")
DSN = os.environ.get("HIVEMIND_LOCAL_DSN", "dbname=housemind user=housemind")


def embed(text: str, request_id: int) -> list[float]:
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(120)
        sock.connect(SOCKET)
        sock.sendall(json.dumps({"op": "embed", "id": str(request_id), "kind": "document", "text": text}).encode() + b"\n")
        buffer = b""
        while not buffer.endswith(b"\n"):
            chunk = sock.recv(1 << 20)
            if not chunk:
                raise ConnectionError("embed daemon closed the connection")
            buffer += chunk
    response = json.loads(buffer)
    if not response.get("embedding"):
        raise RuntimeError(response.get("error", "no embedding"))
    return response["embedding"]


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    schema = sys.argv[1]
    with psycopg.connect(DSN) as conn:
        rows = conn.execute(
            f'SELECT id, summary FROM "{schema}".memory '
            "WHERE COALESCE(array_length(summary_embedding, 1), 0) = 0 AND length(summary) > 0"
        ).fetchall()
        done = 0
        for request_id, (row_id, summary) in enumerate(rows):
            vector = embed(summary, request_id)
            conn.execute(f'UPDATE "{schema}".memory SET summary_embedding = %s::float4[] WHERE id = %s', (vector, row_id))
            conn.commit()
            done += 1
    print(f"embedded {done} of {len(rows)}")
    return 0 if done == len(rows) else 1


if __name__ == "__main__":
    sys.exit(main())
