"""End-to-end: a real server subprocess, driven over HTTP.

This replays hivemind's actual startup-and-write sequence rather than calling
Store directly, because the contract we must satisfy is the HTTP one — the
response envelope, the introspection reply shape, and the retry-triggering
status codes all live at that boundary.

The suite drops and recreates its own schema, so point it at a scratch
database (default `dbname=housemind_test`, override with
HIVEMIND_LOCAL_TEST_DSN). It never touches the database your plugin uses
unless you point it there yourself.
"""

import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
# The interpreter running the tests is the venv's, on every platform
# (.venv/bin/python on macOS, .venv\Scripts\python.exe on Windows).
PYTHON = sys.executable
DSN = os.environ.get("HIVEMIND_LOCAL_TEST_DSN", "dbname=housemind_test")
# A dedicated workspace so a run can never touch real memory data, and so the
# suite starts from a known-clean schema every time.
WS = "hivemind_local_test"
TOKEN = "test-token-" + "x" * 32


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Drop the test schema first: a suite that passes only because of a
        # previous run's rows is not testing anything.
        subprocess.run(
            ["psql", "-q", "-c", f'DROP SCHEMA IF EXISTS "{WS}" CASCADE', DSN],
            check=True, capture_output=True,
        )
        cls.port = _free_port()
        cls._cfgdir = tempfile.TemporaryDirectory()
        cfg = Path(cls._cfgdir.name) / "server.json"
        cfg.write_text(json.dumps({"token": TOKEN}), encoding="utf-8")
        env = {**os.environ, "HIVEMIND_LOCAL_DSN": DSN,
               "HIVEMIND_LOCAL_PORT": str(cls.port),
               "HOUSEMIND_SERVER_CONFIG": str(cfg)}
        # Spawn the real process: in-process calls would not exercise the
        # HTTP envelope, the JSON coercion, or per-connection search_path.
        cls.proc = subprocess.Popen(
            [PYTHON, "-m", "hivemind_local.server"],
            cwd=REPO_ROOT, env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", cls.port), timeout=0.5):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("server did not start")

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(timeout=10)
        cls._cfgdir.cleanup()
        subprocess.run(
            ["psql", "-q", "-c", f'DROP SCHEMA IF EXISTS "{WS}" CASCADE', DSN],
            check=False, capture_output=True,
        )

    def query(self, sql: str):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/workspaces/{WS}/tables/query",
            data=json.dumps({"query": sql}).encode(),
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {TOKEN}"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = json.loads(resp.read())
        # Match hivemind's own row mapping: columns + positional rows.
        return [dict(zip(body["columns"], row)) for row in body.get("rows", [])]

    def list_tables(self):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/workspaces/{WS}/tables",
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            return [t["table_name"] for t in json.loads(resp.read())["tables"]]

    def test_01_create_then_introspect_then_heal(self):
        self.query(
            'CREATE TABLE IF NOT EXISTS "memory" ('
            "id TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '', "
            "content TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', "
            "last_update_date TEXT NOT NULL DEFAULT '') USING deeplake"
        )
        self.assertIn("memory", self.list_tables())

        cols = self.query(
            "SELECT column_name FROM information_schema.columns "
            f"WHERE table_name = 'memory' AND table_schema = '{WS}'"
        )
        names = {c["column_name"] for c in cols}
        self.assertIn("path", names)
        # The healing branch: summary_embedding is genuinely missing.
        self.assertNotIn("summary_embedding", names)

        self.query('ALTER TABLE "memory" ADD COLUMN summary_embedding FLOAT4[]')
        cols = self.query(
            "SELECT column_name FROM information_schema.columns "
            f"WHERE table_name = 'memory' AND table_schema = '{WS}'"
        )
        self.assertIn("summary_embedding", {c["column_name"] for c in cols})

    def test_02_bm25_index_is_accepted_and_harmless(self):
        self.query(
            'CREATE INDEX IF NOT EXISTS idx_content_bm25 ON "memory" '
            'USING deeplake_index ("content")'
        )
        self.assertIn("memory", self.list_tables())

    def test_03_insert_update_and_exact_row_count(self):
        self.query(
            'INSERT INTO "memory" (id, path, content, project, last_update_date, summary_embedding) '
            "VALUES ('1', '/summaries/a.md', 'windows installer notes', 'demo', "
            "'2026-08-09', ARRAY[1.0,0.0,0.0]::float4[])"
        )
        self.query(
            'INSERT INTO "memory" (id, path, content, project, last_update_date, summary_embedding) '
            "VALUES ('2', '/summaries/b.md', 'classifier tuning', 'demo', "
            "'2026-08-08', ARRAY[0.0,1.0,0.0]::float4[])"
        )
        # A non-summary row must never be eligible for recall.
        self.query(
            'INSERT INTO "memory" (id, path, content, project, last_update_date) '
            "VALUES ('3', '/notes/c.md', 'unrelated', 'demo', '2026-08-07')"
        )

        rows = self.query('SELECT path FROM "memory" WHERE path = \'/summaries/a.md\' LIMIT 1')
        self.assertEqual(len(rows), 1)

        self.query('UPDATE "memory" SET content = \'updated notes\' '
                   "WHERE path = '/summaries/a.md'")
        rows = self.query('SELECT content FROM "memory" WHERE path = \'/summaries/a.md\'')
        self.assertEqual(len(rows), 1, "update must not duplicate rows")
        self.assertEqual(rows[0]["content"], "updated notes")

    def test_03_like_escape_backslash_runs(self):
        r"""The memory shell sends `LIKE '/x/%' ESCAPE '\'` (one backslash in
        standard-conforming syntax). Under standard_conforming_strings off it
        was a syntax error, so grep/find/ls over the memory folder failed."""
        rows = self.query(
            'SELECT path FROM "memory" WHERE (path = \'/summaries\' OR '
            "path LIKE '/summaries/%' ESCAPE '\\') ORDER BY path"
        )
        self.assertEqual([r["path"] for r in rows], ["/summaries/a.md", "/summaries/b.md"])
        # The escape must still work: `\_` matches a literal underscore only.
        rows = self.query(
            "SELECT path FROM \"memory\" WHERE path LIKE '/summaries/a\\\\_%' ESCAPE '\\'"
        )
        self.assertEqual(rows, [])

    def test_04_recall_ranks_by_cosine_and_excludes_unembedded(self):
        rows = self.query(
            "SELECT path, project, last_update_date, "
            "(summary_embedding <#> ARRAY[0.99,0.01,0.0]::float4[]) AS score "
            'FROM "memory" '
            "WHERE path LIKE '/summaries/%' AND ARRAY_LENGTH(summary_embedding, 1) > 0 "
            "ORDER BY score DESC, last_update_date DESC, path ASC LIMIT 3"
        )
        self.assertEqual(len(rows), 2, "the un-embedded note must be filtered out")
        self.assertEqual(rows[0]["path"], "/summaries/a.md")
        self.assertGreater(rows[0]["score"], rows[1]["score"])
        self.assertGreater(rows[0]["score"], 0.9)

    def test_05_bm25_ranking_orders_by_relevance(self):
        rows = self.query(
            'SELECT path FROM "memory" '
            "ORDER BY BM25_SIMILARITY(content, 'classifier') DESC LIMIT 1"
        )
        self.assertEqual(rows[0]["path"], "/summaries/b.md")

    def test_055_jsonb_and_compound_select_are_native(self):
        """The exact shapes captured from a live hivemind session."""
        self.query(
            'CREATE TABLE IF NOT EXISTS "sessions" (id TEXT NOT NULL DEFAULT \'\', '
            "path TEXT NOT NULL DEFAULT '', message JSONB, "
            "creation_date TEXT NOT NULL DEFAULT '') USING deeplake"
        )
        self.query(
            'INSERT INTO "sessions" (id, path, message, creation_date) '
            "SELECT 's1', '/sessions/someone''s Organization_x.jsonl', "
            "'{\"tool\":\"Bash\"}'::jsonb, '2026-08-10' "
            'WHERE NOT EXISTS (SELECT 1 FROM "sessions" WHERE id = \'s1\')'
        )
        # The escaped quote must round-trip byte-for-byte.
        rows = self.query('SELECT path FROM "sessions" WHERE id = \'s1\'')
        self.assertEqual(rows[0]["path"], "/sessions/someone's Organization_x.jsonl")

        # Hivemind's VFS read: a parenthesised UNION ALL across both tables.
        rows = self.query(
            "SELECT path, content, source_order FROM ("
            "(SELECT path, content::text AS content, 0 AS source_order FROM \"memory\" "
            "WHERE path IN ('/summaries/a.md')) UNION ALL "
            "(SELECT path, message::text AS content, 1 AS source_order FROM \"sessions\" "
            "WHERE path IN ('/summaries/a.md'))) AS combined "
            "ORDER BY path, source_order"
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["source_order"], 0)

    def test_058_bm25_is_idf_weighted_after_refresh(self):
        """A rare term must outrank a term that appears in every document.

        This is the property that separates real BM25 from a term-frequency
        count: without IDF, the common term scores at least as high.
        """
        self.query(
            'CREATE TABLE IF NOT EXISTS "docs" (id TEXT NOT NULL DEFAULT \'\', '
            "body TEXT NOT NULL DEFAULT '') USING deeplake"
        )
        # 'common' is in every document; 'kubernetes' is in exactly one.
        for i in range(10):
            self.query(
                f"INSERT INTO \"docs\" (id, body) VALUES ('d{i}', 'common filler text here')"
            )
        self.query("INSERT INTO \"docs\" (id, body) VALUES ('rare', 'common kubernetes text here')")

        self.query(
            'CREATE INDEX IF NOT EXISTS idx_body_bm25 ON "docs" USING deeplake_index ("body")'
        )
        # The shim registers the column; force the refresh rather than waiting
        # for the timer.
        subprocess.run(
            ["psql", "-q", "-c", "SELECT hivemind_bm25_refresh()", DSN],
            check=True, capture_output=True,
        )

        rare = self.query(
            "SELECT id, BM25_SIMILARITY(body, 'kubernetes') AS s FROM \"docs\" "
            "ORDER BY s DESC LIMIT 1"
        )
        common = self.query(
            "SELECT id, BM25_SIMILARITY(body, 'common') AS s FROM \"docs\" "
            "ORDER BY s DESC LIMIT 1"
        )
        self.assertEqual(rare[0]["id"], "rare")
        # Assert the ratio, not an absolute score: other tests register their
        # own columns into this workspace's corpus, so N and avgdl shift. The
        # IDF property is what must hold, and it is scale-free.
        self.assertGreater(
            rare[0]["s"], 5 * common[0]["s"],
            "a near-unique term must dominate one present in almost every doc",
        )

    def test_059_backslashes_round_trip_exactly(self):
        r"""Hivemind doubles every backslash before sending (sqlStr()).

        The server must collapse them back. Caught live: the code-graph push
        stored `re.compile(r\\"...")` instead of `re.compile(r\"...")`, which
        made the snapshot unparseable JSON on pull.
        """
        original = r'{"src":"re.compile(r\"^/ws/(?P<x>[^/]+)$\")","win":"C:\\Users\\x"}'
        escaped = original.replace("\\", "\\\\").replace("'", "''")
        self.query(
            'CREATE TABLE IF NOT EXISTS "snaps" (id TEXT, blob TEXT) USING deeplake'
        )
        self.query(f"INSERT INTO \"snaps\" (id, blob) VALUES ('s1', '{escaped}')")

        rows = self.query('SELECT blob FROM "snaps" WHERE id = \'s1\'')
        self.assertEqual(rows[0]["blob"], original)
        # The payload must still parse as JSON -- the actual failure mode.
        self.assertEqual(json.loads(rows[0]["blob"])["win"], r"C:\Users\x")

    def test_060_captured_session_message_round_trips(self):
        r"""The capture hooks embed the transcript line raw: only `'` is
        doubled, backslashes are not (capture.ts, session-insert-sql.ts).

        Caught live: any line holding nested JSON (`\"`) failed with
        "invalid input syntax for type json", ~700k times since 2026-08-10,
        and those transcript lines were never stored.
        """
        line = json.dumps({
            "type": "tool_result",
            "content": json.dumps({"url": "https://x", "note": "it's"}),
            "path": "C:\\Users\\x",
        })
        self.assertIn('\\"', line)
        json_for_sql = line.replace("'", "''")
        self.query(
            'CREATE TABLE IF NOT EXISTS "sessions" (id TEXT NOT NULL DEFAULT \'\', '
            "path TEXT NOT NULL DEFAULT '', message JSONB, "
            "creation_date TEXT NOT NULL DEFAULT '') USING deeplake"
        )
        self.query(
            'INSERT INTO "sessions" (id, path, message, creation_date) '
            f"SELECT 'cap1', '/sessions/someone''s Organization_x.jsonl', "
            f"'{json_for_sql}'::jsonb, '2026-10-07' "
            'WHERE NOT EXISTS (SELECT 1 FROM "sessions" WHERE id = \'cap1\')'
        )
        rows = self.query('SELECT message::text AS m FROM "sessions" WHERE id = \'cap1\'')
        self.assertEqual(len(rows), 1)
        self.assertEqual(json.loads(rows[0]["m"]), json.loads(line))

    def test_06_bad_sql_returns_500_not_a_silent_empty(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.query('SELECT nope FROM "does_not_exist"')
        self.assertEqual(ctx.exception.code, 500)

    def test_07_concurrent_writers_all_land(self):
        """Several sessions write at once — the real condition with worktrees."""
        script = (
            "import json,sys,urllib.request\n"
            f"port={self.port}\n"
            "tag=sys.argv[1]\n"
            "for i in range(20):\n"
            "    sql=\"INSERT INTO \\\"memory\\\" (id, path, content) VALUES ('%s-%d','/c/%s-%d.md','x')\" % (tag,i,tag,i)\n"
            f"    req=urllib.request.Request('http://127.0.0.1:{self.port}/workspaces/{WS}/tables/query',"
            "        data=json.dumps({'query':sql}).encode(),"
            f"        headers={{'Content-Type':'application/json','Authorization':'Bearer {TOKEN}'}},method='POST')\n"
            "    urllib.request.urlopen(req,timeout=30).read()\n"
        )
        procs = [subprocess.Popen([sys.executable, "-c", script, tag])
                 for tag in ("w1", "w2", "w3")]
        for p in procs:
            self.assertEqual(p.wait(timeout=120), 0, "a concurrent writer failed")

        rows = self.query("SELECT COUNT(*) AS n FROM \"memory\" WHERE path LIKE '/c/%'")
        self.assertEqual(rows[0]["n"], 60, "every concurrent insert must be durable")


class RequestGuardTest(unittest.TestCase):
    """Every route refuses what a browser or a rebinding attack could send.

    The plugin (Node fetch) sends Host 127.0.0.1:<port>, no Origin, a bearer
    token and Content-Type application/json; anything else is refused before
    any SQL runs.
    """

    # Same real server subprocess as ServerTest, without its storage tests.
    @classmethod
    def setUpClass(cls):
        ServerTest.setUpClass.__func__(cls)
        cls.probe_table = "guard_probe"

    @classmethod
    def tearDownClass(cls):
        ServerTest.tearDownClass.__func__(cls)

    list_tables = ServerTest.list_tables

    def raw(self, method, path, headers, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        # skip_host so the test controls the Host header exactly.
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for k, v in headers.items():
            conn.putheader(k, v)
        data = body.encode() if body is not None else b""
        if body is not None:
            conn.putheader("Content-Length", str(len(data)))
        conn.endheaders()
        if body is not None:
            conn.send(data)
        resp = conn.getresponse()
        status = resp.status
        resp.read()
        conn.close()
        return status

    def good_headers(self, **overrides):
        h = {"Host": f"127.0.0.1:{self.port}",
             "Authorization": f"Bearer {TOKEN}",
             "Content-Type": "application/json"}
        h.update(overrides)
        return {k: v for k, v in h.items() if v is not None}

    def post(self, headers, sql="SELECT 1 AS one"):
        return self.raw("POST", f"/workspaces/{WS}/tables/query", headers,
                        json.dumps({"query": sql}))

    def get(self, headers):
        return self.raw("GET", f"/workspaces/{WS}/tables", headers)

    def test_accepts_the_plugins_request_shape(self):
        self.assertEqual(self.post(self.good_headers()), 200)
        self.assertEqual(self.post(self.good_headers(Host=f"localhost:{self.port}")), 200)
        self.assertEqual(self.post(self.good_headers(
            **{"Content-Type": "application/json; charset=utf-8"})), 200)
        self.assertEqual(self.get(self.good_headers(**{"Content-Type": None})), 200)

    def test_wrong_host_is_refused(self):
        for host in ("evil.example:%d" % self.port, "127.0.0.1", "127.0.0.1:1", ""):
            self.assertEqual(self.post(self.good_headers(Host=host)), 403, host)
            self.assertEqual(self.get(self.good_headers(Host=host)), 403, host)

    def test_origin_or_cross_site_fetch_is_refused(self):
        for extra in ({"Origin": "https://evil.example"},
                      {"Origin": "null"},
                      {"Origin": f"http://127.0.0.1:{self.port}"},
                      {"Sec-Fetch-Site": "cross-site"},
                      {"Sec-Fetch-Site": "same-site"}):
            self.assertEqual(self.post(self.good_headers(**extra)), 403, extra)
            self.assertEqual(self.get(self.good_headers(**extra)), 403, extra)
        # A navigation the user typed sends Sec-Fetch-Site: none; still needs the token.
        self.assertEqual(self.get(self.good_headers(**{"Sec-Fetch-Site": "none"})), 200)

    def test_missing_or_wrong_token_is_refused(self):
        for auth in (None, "Bearer", "Bearer wrong", f"Basic {TOKEN}", f"Bearer {TOKEN}x"):
            self.assertEqual(self.post(self.good_headers(Authorization=auth)), 401, auth)
            self.assertEqual(self.get(self.good_headers(Authorization=auth)), 401, auth)

    def test_text_plain_body_is_refused_and_runs_no_sql(self):
        # The no-preflight browser POST: text/plain carrying a JSON body.
        sql = f'CREATE TABLE "{self.probe_table}" (a TEXT)'
        for ctype in ("text/plain", "application/x-www-form-urlencoded", None):
            self.assertEqual(self.post(self.good_headers(**{"Content-Type": ctype}), sql), 415, ctype)
        self.assertNotIn(self.probe_table, self.list_tables())


if __name__ == "__main__":
    unittest.main()
