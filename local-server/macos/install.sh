#!/usr/bin/env bash
# Install the Housemind local server on macOS:
#   1. create the Python venv and install psycopg
#   2. create a dedicated non-superuser Postgres role and a database it owns
#      (if missing), and load schema/bootstrap.sql as that role. The server
#      connects as this role, so even a request that got past its guards
#      cannot use superuser features such as COPY ... TO PROGRAM.
#   3. generate the server's bearer token (~/.housemind/server.json, 0600) and
#      point the plugin at the server with it (merges into
#      ~/.deeplake/credentials.json, keeping every other key)
#   4. install the embedding runtime into ~/.hivemind/embed-deps and turn
#      semantic recall on (skip with HOUSEMIND_SKIP_EMBEDDINGS=1)
#   5. write ~/Library/LaunchAgents/io.housemind.local.plist from the template
#      and start it with launchd
#
# Re-running is safe: every step is idempotent.
#
#   ./macos/install.sh                  # db "housemind", port 8787
#   HOUSEMIND_DB=mydb HOUSEMIND_PORT=8790 ./macos/install.sh
#   ./macos/install.sh --print-plist    # only print the rendered plist
set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB="${HOUSEMIND_DB:-housemind}"
ROLE="${HOUSEMIND_DB_ROLE:-housemind}"
PORT="${HOUSEMIND_PORT:-8787}"
LABEL="io.housemind.local"
PYTHON="$SERVER_DIR/.venv/bin/python"
LOG="$SERVER_DIR/housemind-server.log"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PG_PATH="$(dirname "$(command -v psql || echo /opt/homebrew/bin/psql)")"

render_plist() {
  # Paths are substituted literally; a path holding '|' or '&' would need
  # escaping, which no default macOS home directory does.
  sed -e "s|@@PYTHON@@|$PYTHON|g" \
      -e "s|@@SERVER_DIR@@|$SERVER_DIR|g" \
      -e "s|@@PORT@@|$PORT|g" \
      -e "s|@@DSN@@|dbname=$DB user=$ROLE|g" \
      -e "s|@@PATH@@|$PG_PATH:/usr/bin:/bin|g" \
      -e "s|@@LOG@@|$LOG|g" \
      "$SERVER_DIR/macos/$LABEL.plist.template"
}

if [[ "${1:-}" == "--print-plist" ]]; then
  render_plist
  exit 0
fi

command -v psql >/dev/null || { echo "psql not found: brew install postgresql@16 && brew services start postgresql@16" >&2; exit 1; }

echo "==> venv"
[[ -x "$PYTHON" ]] || python3 -m venv "$SERVER_DIR/.venv"
"$PYTHON" -m pip install --quiet -r "$SERVER_DIR/requirements.txt"

echo "==> role $ROLE and database $DB"
# Run as the Postgres superuser Homebrew created for you (your login name).
if [[ "$(psql -d postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname = '$ROLE'")" != "1" ]]; then
  psql -q -v ON_ERROR_STOP=1 -d postgres -c \
    "CREATE ROLE \"$ROLE\" LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS"
fi
if [[ "$(psql -d postgres -tAc "SELECT rolsuper FROM pg_roles WHERE rolname = '$ROLE'")" != "f" ]]; then
  echo "role $ROLE is a superuser; pick another HOUSEMIND_DB_ROLE" >&2; exit 1
fi
if [[ "$(psql -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$DB'")" != "1" ]]; then
  createdb -O "$ROLE" "$DB"
  psql -q -v ON_ERROR_STOP=1 -d postgres -c "REVOKE ALL ON DATABASE \"$DB\" FROM PUBLIC"
fi
if [[ "$(psql -d postgres -tAc "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$DB'")" != "$ROLE" ]]; then
  echo "database $DB exists but is not owned by $ROLE; pick another HOUSEMIND_DB" >&2; exit 1
fi
psql -q -v ON_ERROR_STOP=1 -U "$ROLE" -f "$SERVER_DIR/schema/bootstrap.sql" "$DB"

echo "==> server token, and pointing the plugin at http://127.0.0.1:$PORT"
"$PYTHON" "$SERVER_DIR/scripts/configure_plugin.py" --api-url "http://127.0.0.1:$PORT"

echo "==> embedding runtime (semantic recall)"
if [[ "${HOUSEMIND_SKIP_EMBEDDINGS:-}" == "1" ]]; then
  echo "skipped (HOUSEMIND_SKIP_EMBEDDINGS=1); recall will not inject context until it is installed"
else
  "$PYTHON" "$SERVER_DIR/scripts/install_embed_deps.py"
fi

if [[ "${HOUSEMIND_NO_LAUNCHD:-}" == "1" ]]; then
  # CI: no login session to own a launchd agent; run for this job only.
  echo "==> starting the server in the background (HOUSEMIND_NO_LAUNCHD=1)"
  (cd "$SERVER_DIR" && HIVEMIND_LOCAL_PORT="$PORT" HIVEMIND_LOCAL_DSN="dbname=$DB user=$ROLE" \
    nohup "$PYTHON" -m hivemind_local.server >>"$LOG" 2>&1 &)
else
  echo "==> launchd agent $LABEL on port $PORT"
  mkdir -p "$HOME/Library/LaunchAgents"
  render_plist > "$PLIST.tmp"
  plutil -lint "$PLIST.tmp" >/dev/null
  mv "$PLIST.tmp" "$PLIST"
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
fi

echo "==> waiting for the server"
# A 401 still proves the server is up; this probe deliberately sends no token
# so the token never appears in a process list.
for _ in $(seq 1 50); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/workspaces/default/tables" || true)"
  [[ "$code" == "401" ]] && break
  sleep 0.2
done
[[ "$code" == "401" ]] || { echo "server did not answer (got '$code'); see $LOG" >&2; exit 1; }

echo "Done. Start a new Claude Code session; memory lands in database '$DB'."
