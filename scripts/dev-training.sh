#!/usr/bin/env bash
# Daftar training instance for Tadreeb: its own database (daftar_training), API :8098, web :8088.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env.training ]] || { echo "missing .env.training (see README → Training instance)"; exit 1; }
set -a; source .env.training; set +a

bash scripts/db-local.sh start
pnpm db:setup

echo "Training API http://127.0.0.1:${API_PORT} · Web http://127.0.0.1:8088"
pnpm dev:api &
api_pid=$!
pnpm --filter web exec ng serve web --port 8088 --proxy-config proxy.training.json &
web_pid=$!
trap 'kill "$api_pid" "$web_pid" 2>/dev/null || true' EXIT INT TERM
wait "$api_pid" "$web_pid"
