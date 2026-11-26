#!/usr/bin/env bash
# Install the Housemind local server on macOS:
#   1. create the Python venv and install psycopg
#   2. create the Postgres database (if missing) and load schema/bootstrap.sql
#   3. write ~/Library/LaunchAgents/io.housemind.local.plist from the template
#      and start it with launchd
#   4. point the plugin at the server (merges into ~/.deeplake/credentials.json)
#
# Re-running is safe: every step is idempotent.
#
#   ./macos/install.sh                  # db "housemind", port 8787
#   HOUSEMIND_DB=mydb HOUSEMIND_PORT=8790 ./macos/install.sh
#   ./macos/install.sh --print-plist    # only print the rendered plist
set -euo pipefail

SERVER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB="${HOUSEMIND_DB:-housemind}"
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
      -e "s|@@DSN@@|dbname=$DB|g" \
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

echo "==> database $DB"
if ! psql -lqt | cut -d'|' -f1 | tr -d ' ' | grep -qx "$DB"; then
  createdb "$DB"
fi
psql -q -v ON_ERROR_STOP=1 -f "$SERVER_DIR/schema/bootstrap.sql" "$DB"

echo "==> launchd agent $LABEL on port $PORT"
mkdir -p "$HOME/Library/LaunchAgents"
render_plist > "$PLIST.tmp"
plutil -lint "$PLIST.tmp" >/dev/null
mv "$PLIST.tmp" "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

echo "==> waiting for the server"
for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:$PORT/workspaces/default/tables" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
curl -fsS "http://127.0.0.1:$PORT/workspaces/default/tables" >/dev/null || { echo "server did not answer; see $LOG" >&2; exit 1; }

echo "==> pointing the plugin at http://127.0.0.1:$PORT"
"$PYTHON" "$SERVER_DIR/scripts/configure_plugin.py" --api-url "http://127.0.0.1:$PORT"

echo "Done. Start a new Claude Code session; memory lands in database '$DB'."
