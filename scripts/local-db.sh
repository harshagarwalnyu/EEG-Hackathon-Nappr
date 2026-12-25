#!/bin/sh
# Project-local Postgres 15 for development and tests (no Docker / Supabase CLI needed).
# Usage: scripts/local-db.sh start | stop | status
# Data lives in .localdb/ (gitignored). Port 54329, trust auth, localhost only.
set -e
PGBIN="${PGBIN:-/opt/homebrew/opt/postgresql@15/bin}"
DIR="$(cd "$(dirname "$0")/.." && pwd)/.localdb"
PORT="${LOCAL_PG_PORT:-54329}"
case "$1" in
  start)
    [ -d "$DIR/data" ] || "$PGBIN/initdb" -D "$DIR/data" -U postgres -A trust -E UTF8 >/dev/null
    "$PGBIN/pg_isready" -h localhost -p "$PORT" >/dev/null 2>&1 || \
      "$PGBIN/pg_ctl" -D "$DIR/data" -l "$DIR/pg.log" -o "-p $PORT -c listen_addresses=localhost -k $DIR" -w start >/dev/null
    for db in nappr_dev nappr_test nappr_e2e; do
      "$PGBIN/psql" -h localhost -p "$PORT" -U postgres -Atc "select 1 from pg_database where datname='$db'" | grep -q 1 || \
        "$PGBIN/createdb" -h localhost -p "$PORT" -U postgres "$db"
    done
    echo "postgres://postgres@localhost:$PORT/nappr_dev"
    ;;
  stop) "$PGBIN/pg_ctl" -D "$DIR/data" -m fast stop ;;
  status) "$PGBIN/pg_isready" -h localhost -p "$PORT" ;;
  *) echo "usage: $0 start|stop|status"; exit 1 ;;
esac
