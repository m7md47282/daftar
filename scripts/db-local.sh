#!/usr/bin/env bash
# Local Postgres on :5438 — Docker Compose when available, else Homebrew postgresql@16.
set -euo pipefail
cd "$(dirname "$0")/.."

PG16_BIN="${PG16_BIN:-/opt/homebrew/opt/postgresql@16/bin}"
PG16_DATA="${PG16_DATA:-/opt/homebrew/var/postgresql@16}"
PG16_LOG="${PG16_LOG:-/tmp/daftar-pg16.log}"
PORT="${PG_PORT:-5438}"

ready() {
  if command -v pg_isready >/dev/null 2>&1; then
    pg_isready -h 127.0.0.1 -p "$PORT" -q 2>/dev/null
    return
  fi
  [[ -x "$PG16_BIN/pg_isready" ]] && "$PG16_BIN/pg_isready" -h 127.0.0.1 -p "$PORT" -q 2>/dev/null
}

start() {
  if ready; then
    echo "postgres already listening on :$PORT"
    return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    if docker compose up -d 2>/dev/null; then
      echo "waiting for docker postgres on :$PORT"
      for _ in $(seq 1 40); do ready && { echo "docker postgres ready"; return 0; }; sleep 1; done
      echo "docker compose started but :$PORT not ready" >&2
    fi
  fi
  if [[ ! -x "$PG16_BIN/pg_ctl" ]]; then
    echo "No database on :$PORT. Start Docker Desktop and run pnpm db:up, or: brew install postgresql@16" >&2
    exit 1
  fi
  if [[ ! -d "$PG16_DATA" ]]; then
    echo "Missing cluster $PG16_DATA — run: brew install postgresql@16" >&2
    exit 1
  fi
  echo "starting Homebrew PostgreSQL 16 on :$PORT"
  "$PG16_BIN/pg_ctl" -D "$PG16_DATA" -o "-p $PORT" -l "$PG16_LOG" start
  for _ in $(seq 1 20); do ready && { echo "brew postgres ready (log: $PG16_LOG)"; return 0; }; sleep 1; done
  echo "postgres failed to become ready" >&2
  exit 1
}

stop() {
  if [[ -x "$PG16_BIN/pg_ctl" ]] && "$PG16_BIN/pg_isready" -h 127.0.0.1 -p "$PORT" -q 2>/dev/null; then
    if ! docker ps --format '{{.Ports}}' 2>/dev/null | grep -q "$PORT"; then
      "$PG16_BIN/pg_ctl" -D "$PG16_DATA" stop -m fast || true
      echo "stopped brew postgres on :$PORT"
      return 0
    fi
  fi
  docker compose stop 2>/dev/null || true
  echo "stopped docker compose db (if it was running)"
}

cmd="${1:-start}"
case "$cmd" in
  start) start ;;
  stop) stop ;;
  *) echo "usage: $0 start|stop" >&2; exit 1 ;;
esac
