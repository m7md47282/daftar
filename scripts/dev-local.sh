#!/usr/bin/env bash
# One command local stack: database → setup → API + web (http://127.0.0.1:8085).
set -euo pipefail
cd "$(dirname "$0")/.."

bash scripts/db-local.sh start

# Docker Postgres uses postgres from .env; Homebrew cluster uses the OS user (trust auth).
admin=()
if ! docker ps --format '{{.Ports}}' 2>/dev/null | grep -q "${PG_PORT:-5438}"; then
  admin=(env "PG_ADMIN_USER=${PG_ADMIN_USER:-$(whoami)}" "PG_ADMIN_PASSWORD=${PG_ADMIN_PASSWORD:-local}")
fi

# bash 3.2 + set -u errors on an empty "${array[@]}".
if [[ ${#admin[@]} -gt 0 ]]; then
  "${admin[@]}" pnpm db:setup
else
  pnpm db:setup
fi

echo "API http://127.0.0.1:${API_PORT:-8094} · Web http://127.0.0.1:8085"
if [[ ${#admin[@]} -gt 0 ]]; then
  "${admin[@]}" pnpm dev:api &
else
  pnpm dev:api &
fi
api_pid=$!
pnpm dev:web &
web_pid=$!

cleanup() {
  kill "$api_pid" "$web_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

wait "$api_pid" "$web_pid"
