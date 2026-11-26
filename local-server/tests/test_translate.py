"""The two storage-engine clauses, and proof we leave everything else alone.

Each literal here was copied from the hivemind bundle or captured from a live
run against the shim, so a passing test means we handle the real statements.
"""

import unittest

from hivemind_local.translate import is_write, translate


class TranslateTest(unittest.TestCase):
    def test_create_table_using_deeplake_is_stripped(self):
        # Captured live: hivemind appends the table access method clause.
        sql = (
            'CREATE TABLE IF NOT EXISTS "memory" (id TEXT NOT NULL DEFAULT \'\', '
            "summary_embedding FLOAT4[], size_bytes BIGINT NOT NULL DEFAULT 0) USING deeplake"
        )
        out = translate(sql).sql
        self.assertNotIn("USING", out.upper())
        self.assertTrue(out.rstrip().endswith(")"), out[-40:])
        # The column types are stock Postgres and must survive untouched.
        self.assertIn("summary_embedding FLOAT4[]", out)
        self.assertIn("size_bytes BIGINT", out)

    def test_deeplake_index_is_a_noop(self):
        sql = (
            'CREATE INDEX IF NOT EXISTS idx_content_bm25 ON "memory" '
            'USING deeplake_index ("content")'
        )
        self.assertTrue(translate(sql).is_noop)

    def test_ordinary_index_still_executes(self):
        sql = 'CREATE INDEX IF NOT EXISTS "idx_path" ON "memory" (path)'
        plan = translate(sql)
        self.assertFalse(plan.is_noop)
        self.assertIn("CREATE INDEX", plan.sql)

    def test_postgres_native_syntax_passes_through_untouched(self):
        """Anything already valid Postgres must reach the server verbatim.

        These are the shapes an earlier SQLite-backed attempt had to rewrite;
        on Postgres each one is native, and rewriting them would be a bug.
        """
        for sql in [
            "SELECT path, (summary_embedding <#> ARRAY[0.1,0.2]::float4[]) AS score "
            'FROM "memory" WHERE ARRAY_LENGTH(summary_embedding, 1) > 0',
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'memory' AND table_schema = 'demo'",
            "INSERT INTO \"sessions\" (message) SELECT '{\"a\":1}'::jsonb",
            'SELECT * FROM ((SELECT 1 AS a) UNION ALL (SELECT 2 AS a)) AS combined',
            "SELECT path FROM \"memory\" WHERE path ILIKE '/summaries/%'",
        ]:
            self.assertEqual(translate(sql).sql, sql, sql[:60])

    def test_using_deeplake_inside_a_literal_survives(self):
        """The strip is anchored to end-of-statement, not applied blindly."""
        sql = "INSERT INTO \"sessions\" (message) VALUES ('CREATE TABLE x USING deeplake')"
        self.assertEqual(translate(sql).sql, sql)

    def test_is_write_covers_both_branches(self):
        for sql in ['INSERT INTO "t" (a) VALUES (1)', 'UPDATE "t" SET a=1',
                    'DELETE FROM "t"', 'CREATE TABLE "t" (a TEXT)',
                    'ALTER TABLE "t" ADD COLUMN b TEXT']:
            self.assertTrue(is_write(sql), sql)
        for sql in ['SELECT 1', '  select * from "t"', '']:
            self.assertFalse(is_write(sql), sql)

    def test_raw_jsonb_literal_gets_its_backslashes_doubled(self):
        # capture.ts builds the message as `line.replace(/'/g, "''")` and
        # casts it to jsonb -- backslashes are NOT doubled, unlike sqlStr().
        raw = r"""'{"t":"say \"hi\" in C:\\x, it''s"}'::jsonb"""
        out = translate(f"INSERT INTO \"sessions\" (message) SELECT {raw}").sql
        self.assertIn(r"""'{"t":"say \\"hi\\" in C:\\\\x, it''s"}'::jsonb""", out)

    def test_sqlstr_literals_are_left_alone(self):
        # Every other literal already went through sqlStr(), which doubled
        # its backslashes. Doubling again would corrupt it.
        sql = r"""INSERT INTO "snaps" (id, blob) VALUES ('s1', 'C:\\Users\\x')"""
        self.assertEqual(translate(sql).sql, sql)

    def test_only_the_jsonb_literal_changes_in_a_session_insert(self):
        sql = (
            r"""INSERT INTO "sessions" (id, path, message) SELECT 'a\\b', """
            r"""'/p/someone''s', '{"q":"\""}'::jsonb, 'x\\y' WHERE NOT EXISTS """
            r"""(SELECT 1 FROM "sessions" WHERE id = 'a\\b')"""
        )
        out = translate(sql).sql
        self.assertEqual(out, sql.replace(r"""'{"q":"\""}'""", r"""'{"q":"\\""}'"""))
        self.assertEqual(out.count(r"'a\\b'"), 2)


if __name__ == "__main__":
    unittest.main()
