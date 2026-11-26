# Housemind

Housemind is [Hivemind](https://github.com/activeloopai/hivemind), the Claude Code
memory plugin by Activeloop, with one difference: your memory is stored in a
Postgres database on your own machine instead of the Activeloop cloud.

- Same plugin, same features: session capture, recall, the `~/.deeplake/memory`
  virtual filesystem, wiki summaries, goals, the code graph.
- Free. No account, no API key, no usage billing.
- Single user. It runs on your machine for you.

This release is **housemind-0.7.148**: Hivemind v0.7.148 (upstream commit
`a2b92dec`) plus the changes listed below. All credit for Hivemind goes to
Activeloop. Upstream's own README is kept as [UPSTREAM-README.md](UPSTREAM-README.md).
Licensed Apache-2.0, like upstream; see [LICENSE](LICENSE) and [NOTICE](NOTICE).

## How it works

Hivemind talks to its backend through three HTTP routes and sends ordinary
Postgres SQL (Activeloop's backend is Postgres with their `pg_deeplake`
extension). `local-server/` is a small Python server that answers those routes
against a local Postgres database:

    POST /workspaces/{ws}/tables/query   {"query": "<sql>"} -> {columns, rows, row_count}
    GET  /workspaces/{ws}/tables         -> {"tables": [{"table_name": ...}]}
    GET  /orgs                           -> [{"id", "name"}]

Stock Postgres runs the plugin's SQL almost as is. The server handles what it
cannot:

| Plugin sends | Handled by |
|---|---|
| `CREATE TABLE (...) USING deeplake` | `translate.py` drops the clause; tables use the default heap |
| `CREATE INDEX ... USING deeplake_index (...)` | `translate.py` makes it a no-op and registers the column for BM25 |
| `<#>` similarity operator | `schema/bootstrap.sql` defines it over `float4[]` (cosine) |
| `BM25_SIMILARITY(text, query)` | `schema/bootstrap.sql` defines it (Okapi BM25, k1 = 1.2, b = 0.75) |
| Backslash escaping | connections set `standard_conforming_strings = off`; raw `'...'::jsonb` transcript literals get their backslashes doubled |

The plugin has no parameterised queries: `sqlStr()` doubles every backslash
before putting a value in a literal, which only round-trips with
`standard_conforming_strings` off. The capture hooks instead embed the
transcript line raw, doubling only `'`, so `translate.py` doubles the
backslashes in exactly those `::jsonb` literals.

Each workspace is one Postgres schema in one database.

## What changed from upstream

Plugin (TypeScript source, bundle rebuilt with upstream's `npm run build`):

1. **Capture embeds at most 4,000 characters of a transcript line**
   (`src/hooks/capture.ts`). A very large tool result took the embed daemon
   longer than the hook's timeout, the hook was killed, and the row was never
   written. The full line is still stored.
2. **The embed daemon runs one embed at a time, queries first**
   (`src/embeddings/daemon.ts`). Bursts of capture embeds used to starve
   recall's 2-second query embed.
3. **Memory goes to the local server only.** The default API URL is
   `http://127.0.0.1:8787`, and the plugin refuses to send memory to any
   non-loopback host (one stderr line says so) unless `HOUSEMIND_ALLOW_REMOTE=1`
   (`src/utils/api-url.ts`, `src/config.ts`, `src/notifications/index.ts`).
4. **The wiki summary call no longer bypasses permissions.** Upstream runs
   `claude -p --permission-mode bypassPermissions` over transcript text, so an
   instruction injected into a transcript got every tool. Housemind runs it with
   only Read/Edit on its own two temp files, no MCP servers, none of your
   settings, in `dontAsk` mode (`src/hooks/wiki-worker-spawn.ts`). The codex
   variant runs sandboxed instead of `--dangerously-bypass-approvals-and-sandbox`.
5. **The embed daemon's socket and pidfile live in `~/.hivemind/run`** (mode
   0700; `/tmp/hivemind-run-<uid>`, also 0700 and owner-checked, when the home
   path is too long for a Unix socket) instead of world-writable `/tmp`, and
   the pidfile is written without following symlinks
   (`src/embeddings/protocol.ts`, `src/embeddings/daemon.ts`).
6. **Semantic recall works on Windows**: named-pipe transport, junction link,
   Windows-safe user id and npm call (`src/embeddings/*`, `src/cli/embeddings.ts`).
7. **The marketplace points at this repository** (`.claude-plugin/marketplace.json`,
   source `./harnesses/claude-code`), and the built bundle is committed so the
   plugin installs straight from it. The marketplace keeps the name `hivemind`,
   so the plugin id stays `hivemind@hivemind`, which the plugin's own cache
   cleanup and enabled-check expect.

Added: `local-server/` (server, schema, tests, macOS and Windows setup,
embedding-runtime installer, end-to-end recall script) and
`.github/workflows/windows-e2e.yml`.

## Setup on macOS

The server and plugin are tested on macOS with Homebrew Postgres 14. `install.sh` itself
has not yet been run end to end on a fresh Mac (its role, database and token
steps were exercised by hand).

1. Postgres and Python:

       brew install postgresql@16 python
       brew services start postgresql@16

2. The server. This creates the venv, a Postgres role `housemind` (not a
   superuser) and a database `housemind` it owns, generates the server's token,
   points the plugin at the server, installs the embedding runtime that
   automatic recall needs (`~/.hivemind/embed-deps`, several hundred MB; skip
   with `HOUSEMIND_SKIP_EMBEDDINGS=1`), and starts the server at login with
   launchd (`~/Library/LaunchAgents/io.housemind.local.plist`):

       git clone https://github.com/OWNER/housemind
       cd housemind/local-server
       ./macos/install.sh

   `HOUSEMIND_DB`, `HOUSEMIND_DB_ROLE` and `HOUSEMIND_PORT` change the database,
   role and port (defaults `housemind`, `housemind`, `8787`). If you change the
   port, the installer writes it into `apiUrl` for you.

3. The plugin. If you have upstream Hivemind installed, remove it first; both
   marketplaces are named `hivemind`:

       claude plugin uninstall hivemind@hivemind
       claude plugin marketplace remove hivemind

   Then install Housemind (replace `OWNER` with the GitHub account that hosts
   this repository):

       claude plugin marketplace add OWNER/housemind
       claude plugin install hivemind@hivemind

   Start a new Claude Code session. Do not run `/hivemind:login`; it signs in
   to the Activeloop cloud, which Housemind does not use.

4. Check it works:

       ls ~/.deeplake/memory/                                    # index.md, sessions, ...
       psql -U housemind -c 'select count(*) from "default".sessions' housemind   # grows as you work

### Pointing the plugin at the server by hand

The installer runs `local-server/scripts/configure_plugin.py`, which merges into
`~/.deeplake/credentials.json` (other keys are kept):

    {"apiUrl": "http://127.0.0.1:8787", "token": "<server token>", "orgId": "local",
     "workspaceId": "default", "autoupdate": false}

`HIVEMIND_API_URL` overrides `apiUrl` too. `autoupdate: false` stops the plugin
replacing itself with upstream's npm release. If the file pointed at the cloud
before, it is first copied to `credentials.json.cloud-backup`.

## Setup on Windows (untested on a real Windows machine)

**`local-server/windows/setup.ps1` has not been run on Windows yet.** It is
written against the documented PowerShell, Task Scheduler and libpq behaviour,
but expect to debug it. Reports welcome.

1. Install [PostgreSQL](https://www.postgresql.org/download/windows/) (the EDB
   installer; remember the `postgres` password) and
   [Python 3.10+](https://www.python.org/downloads/windows/), and
   [Git for Windows](https://git-scm.com/download/win) (Claude Code uses its Bash).
2. In PowerShell:

       git clone https://github.com/OWNER/housemind
       cd housemind\local-server
       powershell -ExecutionPolicy Bypass -File .\windows\setup.ps1

   It asks for the `postgres` password once and stores it in
   `%APPDATA%\postgresql\pgpass.conf`. It creates the venv, a `housemind` role
   (NOSUPERUSER, random password, also stored in pgpass.conf) and a `housemind`
   database it owns, generates the server token
   (`%USERPROFILE%\.housemind\server.json`), merges `apiUrl`, `token` and
   `autoupdate=false` into `%USERPROFILE%\.deeplake\credentials.json`, and
   registers a Task Scheduler task "Housemind local server" that starts the
   server at logon without a console window. Options: `-Database`, `-Role`,
   `-Port`, `-PgUser`, `-PgHost`, `-PgPort`.
3. Install the plugin as in macOS step 3.

Semantic recall on Windows: upstream's embed daemon listened on a Unix socket
path, which Windows does not have, so it never started and automatic recall
never injected anything. Housemind uses a named pipe on Windows
(`\\.\pipe\hivemind-embed-<user>-<hash>`), names the user without `$USER`,
links the plugin's `node_modules` to the shared runtime with a directory
junction (no admin rights needed), and installs that runtime with
`scripts/install_embed_deps.py` (onnxruntime-node ships win32-x64 binaries).
`.github/workflows/windows-e2e.yml` runs the setup script and a capture, embed
and recall round trip on `windows-latest`; it has not run yet.

Still open on Windows (upstream behaviour):

- **Absolute Windows paths to the memory folder are not intercepted.** The
  virtual filesystem catches `~/.deeplake/memory/...` (the form the plugin
  tells Claude to use) but not `C:\Users\you\.deeplake\memory\...` or
  `/c/Users/you/.deeplake/memory/...`; the Read tool with a backslash path maps
  to the wrong virtual path.
- The summary worker's permission rules use `//c/...` paths on Windows; that
  spelling is documented but untested here.
- The named pipe uses Node's default pipe security; another account on the
  same Windows machine could connect to it.

## Security

The server binds to 127.0.0.1 only, and on every route it refuses:

- a `Host` header other than `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding);
- any request with an `Origin` header or a cross-site `Sec-Fetch-Site` (web pages);
- a missing or wrong `Authorization: Bearer <token>` (compared in constant time);
- a POST whose `Content-Type` is not `application/json` (the no-preflight browser POST).

The token lives in `~/.housemind/server.json` (0600) and in
`~/.deeplake/credentials.json`; the installers generate it. The server connects
to Postgres as the `housemind` role, which is not a superuser, so even a request
that got past these checks could not use `COPY ... TO PROGRAM` or similar.

## Tests

End to end, as Claude Code runs the hooks (capture, embed daemon, automatic
recall; needs the server, credentials and embedding runtime set up):

    node local-server/scripts/e2e_recall.mjs harnesses/claude-code

Server:

    cd local-server
    createdb housemind_test
    HIVEMIND_LOCAL_TEST_DSN=dbname=housemind_test ./.venv/bin/python -m unittest discover -s tests -t .
    dropdb housemind_test

The end-to-end suite spawns the real server, drops and recreates its own
schema, and must point at a scratch database; it defaults to `housemind_test`.
Plugin tests: `npm ci && npm test` at the repository root.

## Configuration (server)

| Variable | Default |
|---|---|
| `HIVEMIND_LOCAL_DSN` | `dbname=housemind user=housemind` |
| `HIVEMIND_LOCAL_PORT` | `8787` |
| `HOUSEMIND_SERVER_CONFIG` | `~/.housemind/server.json` (holds the token) |
| `HIVEMIND_LOCAL_DEBUG` | unset (set to log every failing statement and refused request) |
| `HIVEMIND_LOCAL_STATS_INTERVAL` | `600` (seconds between BM25 statistics refreshes) |

## Known limits

- **Single user.** Org features (`hivemind invite`, members, team skill
  sharing) and login need Activeloop's multi-tenant backend and do not work.
- **BM25 statistics trail writes** by up to `HIVEMIND_LOCAL_STATS_INTERVAL`
  seconds; before the first refresh, ranking uses length-normalised term
  frequency.
- **Vectors are `float4[]` and `<#>` is a SQL function**, so semantic recall is
  a sequential scan: fine for thousands of summaries. Past that, install
  pgvector and switch the column to `vector`.
- **Tokenisation is `[^a-z0-9]+`**, so BM25 ignores non-ASCII words.
- If the server is down, session-start notifications wait on retries and can
  hit their 8-second hook timeout; the session still starts.
- `scripts/backfill_memory_embeddings.py` embeds memory rows that have no
  vector, through the plugin's embed daemon (macOS/Linux only).

---

Upstream's README: [UPSTREAM-README.md](UPSTREAM-README.md)
