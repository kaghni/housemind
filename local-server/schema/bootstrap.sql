-- Everything hivemind's SQL needs that stock Postgres doesn't already provide.
--
-- Postgres natively handles float4[], ARRAY[...]::float4[], array_length(),
-- information_schema, ::jsonb casts, ILIKE and parenthesised UNION operands --
-- which is the whole reason this file is short. Only the similarity operator
-- comes from pgvector, and the BM25 ranking function comes from Activeloop's
-- pg_deeplake index; both are defined here so neither extension is required.

-- ---------------------------------------------------------------------------
-- Vector similarity
-- ---------------------------------------------------------------------------

-- Cosine similarity over float4[]. Higher is better: hivemind orders by this
-- DESC and thresholds on it, so we return similarity rather than pgvector's
-- negative-inner-product convention.
CREATE OR REPLACE FUNCTION hivemind_cosine_sim(a float4[], b float4[])
RETURNS double precision
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT CASE
        WHEN a IS NULL OR b IS NULL THEN 0::double precision
        WHEN array_length(a, 1) IS DISTINCT FROM array_length(b, 1) THEN 0::double precision
        WHEN array_length(a, 1) IS NULL THEN 0::double precision
        ELSE COALESCE(
            (SELECT SUM(x.v::double precision * y.v::double precision)
                  / NULLIF(SQRT(SUM(x.v::double precision * x.v::double precision))
                         * SQRT(SUM(y.v::double precision * y.v::double precision)), 0)
             FROM unnest(a) WITH ORDINALITY AS x(v, i)
             JOIN unnest(b) WITH ORDINALITY AS y(v, i) USING (i)),
            0::double precision)
    END
$$;

-- pgvector spells the similarity operator `<#>`; hivemind's recall query emits
-- `(summary_embedding <#> ARRAY[...]::float4[]) AS score` verbatim.
DROP OPERATOR IF EXISTS <#> (float4[], float4[]);
CREATE OPERATOR <#> (
    LEFTARG   = float4[],
    RIGHTARG  = float4[],
    FUNCTION  = hivemind_cosine_sim,
    COMMUTATOR = <#>
);

-- ---------------------------------------------------------------------------
-- BM25 lexical ranking
-- ---------------------------------------------------------------------------

-- Real BM25 needs corpus statistics (document count, average length, and per
-- term document frequency) which a two-argument scoring function cannot derive
-- from its inputs. They are materialised here and refreshed by the shim.

-- Columns hivemind asked to BM25-index, captured from
-- `CREATE INDEX ... USING deeplake_index ("col")`.
CREATE TABLE IF NOT EXISTS hivemind_bm25_columns (
    schema_name text NOT NULL,
    table_name  text NOT NULL,
    column_name text NOT NULL,
    PRIMARY KEY (schema_name, table_name, column_name)
);

-- Statistics are per workspace schema. Pooling them globally would let one
-- workspace's vocabulary distort another's IDF -- and since the shim sets
-- search_path per query, current_schema() identifies the workspace for free.
CREATE TABLE IF NOT EXISTS hivemind_bm25_corpus (
    schema_name text PRIMARY KEY,
    n_docs      bigint NOT NULL DEFAULT 0,
    avgdl       double precision NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hivemind_bm25_df (
    schema_name text NOT NULL,
    term        text NOT NULL,
    df          bigint NOT NULL,
    PRIMARY KEY (schema_name, term)
);

-- Transcripts run to megabytes; scoring and statistics both truncate to the
-- same bound so document length stays consistent between them and a refresh
-- stays cheap.
CREATE OR REPLACE FUNCTION hivemind_bm25_tokens(doc text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT COALESCE(
        array_agg(tok) FILTER (WHERE tok <> '' AND length(tok) <= 40),
        ARRAY[]::text[])
    FROM unnest(regexp_split_to_array(lower(left(COALESCE(doc, ''), 20000)), '[^a-z0-9]+')) AS tok
$$;

-- Parameter names are part of a function's identity in Postgres, so an older
-- definition must be dropped rather than replaced. Keeps re-running this file
-- idempotent, which the shim relies on at every start.
DROP FUNCTION IF EXISTS bm25_similarity(text, text);

-- Okapi BM25 with the standard k1 = 1.2, b = 0.75. Deep Lake's own constants
-- are not in its OSS tree (only the inverted-index interface header is
-- published), and hivemind uses this for ordering only.
-- Falls back to length-normalised term frequency when no statistics exist yet,
-- so ranking still works on a cold corpus.
CREATE OR REPLACE FUNCTION bm25_similarity(doc text, query text)
RETURNS double precision
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
AS $$
DECLARE
    k1       constant double precision := 1.2;
    b        constant double precision := 0.75;
    doc_toks text[];
    q_toks   text[];
    dl       double precision;
    n_docs   bigint;
    avgdl    double precision;
    score    double precision := 0;
    -- Not named `term`: that would be ambiguous against hivemind_bm25_df.term
    -- inside the lookup below, which Postgres rejects at run time.
    q_term   text;
    uniq     text[];
    tf       double precision;
    term_df  bigint;
    idf      double precision;
BEGIN
    IF doc IS NULL OR query IS NULL THEN
        RETURN 0;
    END IF;

    doc_toks := hivemind_bm25_tokens(doc);
    q_toks   := hivemind_bm25_tokens(query);
    dl       := COALESCE(array_length(doc_toks, 1), 0);

    IF dl = 0 OR COALESCE(array_length(q_toks, 1), 0) = 0 THEN
        RETURN 0;
    END IF;

    SELECT c.n_docs, c.avgdl INTO n_docs, avgdl
      FROM hivemind_bm25_corpus c
     WHERE c.schema_name = current_schema();

    SELECT array_agg(DISTINCT t) INTO uniq FROM unnest(q_toks) AS t;

    FOREACH q_term IN ARRAY uniq
    LOOP
        SELECT count(*) INTO tf FROM unnest(doc_toks) AS d WHERE d = q_term;
        CONTINUE WHEN tf = 0;

        IF COALESCE(n_docs, 0) = 0 OR COALESCE(avgdl, 0) = 0 THEN
            -- Cold corpus: term frequency, length-normalised.
            score := score + tf / SQRT(dl);
            CONTINUE;
        END IF;

        SELECT s.df INTO term_df FROM hivemind_bm25_df s
         WHERE s.schema_name = current_schema() AND s.term = q_term;
        term_df := COALESCE(term_df, 0);
        idf     := ln(1 + (n_docs - term_df + 0.5) / (term_df + 0.5));
        score   := score + idf * (tf * (k1 + 1))
                               / (tf + k1 * (1 - b + b * dl / avgdl));
    END LOOP;

    RETURN score;
END;
$$;

-- Register a column for BM25 statistics. Called by the shim when hivemind
-- issues its `USING deeplake_index` DDL.
CREATE OR REPLACE FUNCTION hivemind_bm25_register(
    p_schema text, p_table text, p_column text)
RETURNS void
LANGUAGE sql
AS $$
    INSERT INTO hivemind_bm25_columns (schema_name, table_name, column_name)
    VALUES (p_schema, p_table, p_column)
    ON CONFLICT DO NOTHING
$$;

-- Recompute corpus statistics over every registered column.
CREATE OR REPLACE FUNCTION hivemind_bm25_refresh()
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
    ws         text;
    col        record;
    total_docs bigint := 0;
    total_len  double precision := 0;
    grand      bigint := 0;
BEGIN
    CREATE TEMP TABLE IF NOT EXISTS _bm25_docs (
        doc_id bigserial, toks text[]
    ) ON COMMIT DROP;

    FOR ws IN SELECT DISTINCT c.schema_name FROM hivemind_bm25_columns c
    LOOP
        DELETE FROM _bm25_docs;

        FOR col IN
            SELECT c.table_name, c.column_name
              FROM hivemind_bm25_columns c
             WHERE c.schema_name = ws
               AND EXISTS (
                   SELECT 1 FROM information_schema.columns ic
                    WHERE ic.table_schema = c.schema_name
                      AND ic.table_name   = c.table_name
                      AND ic.column_name  = c.column_name)
        LOOP
            EXECUTE format(
                'INSERT INTO _bm25_docs (toks)
                 SELECT hivemind_bm25_tokens(%I::text) FROM %I.%I',
                col.column_name, ws, col.table_name);
        END LOOP;

        SELECT count(*), COALESCE(AVG(COALESCE(array_length(toks, 1), 0)), 0)
          INTO total_docs, total_len
          FROM _bm25_docs
         WHERE COALESCE(array_length(toks, 1), 0) > 0;

        DELETE FROM hivemind_bm25_df WHERE schema_name = ws;
        INSERT INTO hivemind_bm25_df (schema_name, term, df)
        SELECT ws, u.tok, count(DISTINCT u.doc_id)
          FROM (SELECT doc_id, unnest(toks) AS tok FROM _bm25_docs) u
         GROUP BY u.tok;

        INSERT INTO hivemind_bm25_corpus (schema_name, n_docs, avgdl)
        VALUES (ws, total_docs, total_len)
        ON CONFLICT (schema_name)
        DO UPDATE SET n_docs = EXCLUDED.n_docs, avgdl = EXCLUDED.avgdl;

        grand := grand + total_docs;
    END LOOP;

    RETURN grand;
END;
$$;
