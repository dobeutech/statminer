#!/usr/bin/env bash
# Runs migrate.sh against a disposable PostgreSQL 16 container.
# Needs a local Docker Unix socket and an already pulled postgres:16 image.
# The container has no network and no published ports, and is removed on exit.
# Usage: bash scripts/db/test-migrations.sh
set -euo pipefail

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
case $endpoint in
  unix://*) ;;
  *) fail "refusing non-local Docker endpoint" ;;
esac
# Pin every Docker call, including the psql wrapper, to the inspected socket.
unset DOCKER_CONTEXT
export DOCKER_HOST="$endpoint"

work=$(mktemp -d "${TMPDIR:-/tmp}/statminer-migrate.XXXXXX")
cleanup() {
  if [ -s "$work/cid" ]; then
    local cid
    cid=$(<"$work/cid")
    docker rm -f -v "$cid" >/dev/null || echo "Could not remove the disposable PostgreSQL container" >&2
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# trust auth avoids any password; nothing outside the container can connect.
docker run -d --rm --cidfile "$work/cid" --pull never --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  --tmpfs /var/lib/postgresql/data \
  postgres:16 >/dev/null
container=$(<"$work/cid")

# The image's init server listens on the Unix socket only, so probe loopback TCP
# to wait for the final server.
ready=
for _ in $(seq 1 120); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres; then
    ready=1
    break
  fi
  sleep 0.5
done
[ -n "$ready" ] || fail "PostgreSQL did not become ready"

# migrate.sh calls `psql`; route it to the container's psql and Unix socket.
mkdir "$work/bin"
printf '#!/bin/sh\nexec docker exec -i %s psql -U postgres "$@"\n' "$container" >"$work/bin/psql"
chmod +x "$work/bin/psql"

sql() {
  docker exec "$container" psql -U postgres -X -q -A -t -v ON_ERROR_STOP=1 -d "$1" -c "$2"
}
newdb() {
  sql postgres "CREATE DATABASE $1"
}
migrate() {
  PATH="$work/bin:$PATH" STATMINER_MIGRATIONS_DIR=$2 bash "$root/scripts/db/migrate.sh" -d "$1"
}
assert_sql() {
  local got
  got=$(sql "$1" "$2")
  [ "$got" = "$3" ] || fail "$4: expected '$3', got '$got'"
}
expect_failure() {
  local pattern=$1
  shift
  if "$@" >"$work/out" 2>&1; then
    fail "expected failure containing: $pattern"
  fi
  grep -q -- "$pattern" "$work/out" || {
    cat "$work/out" >&2
    fail "failure did not contain: $pattern"
  }
}
wait_until() {
  for _ in $(seq 1 200); do
    [ "$(sql "$1" "$2")" = t ] && return 0
    sleep 0.1
  done
  fail "timed out waiting for $3"
}

real=$root/db/migrations
shopt -s nullglob
real_files=("$real"/*.sql)
count=${#real_files[@]}
next=$(printf '%04d' $((count + 1)))
after=$(printf '%04d' $((count + 2)))

# Copies the real migrations so that each case can change its own set.
fixture() {
  mkdir "$work/$1"
  cp "$real"/*.sql "$work/$1/"
  echo "$work/$1"
}

ledger_rows="SELECT count(*) FROM public.schema_migrations"
ledger_state="SELECT string_agg(concat_ws(':', version, name, checksum, applied_at, xmin), ',' ORDER BY version) FROM public.schema_migrations"

# Fresh apply
newdb fresh
migrate fresh "$real" >/dev/null
assert_sql fresh "$ledger_rows" "$count" "fresh apply ledger rows"
assert_sql fresh "SELECT to_regnamespace('statminer') IS NOT NULL" t "foundation schema"
for file in "${real_files[@]}"; do
  if command -v sha256sum >/dev/null; then
    checksum=$(sha256sum <"$file")
  else
    checksum=$(shasum -a 256 <"$file")
  fi
  assert_sql fresh "SELECT checksum FROM public.schema_migrations WHERE name = '${file##*/}'" \
    "${checksum%% *}" "ledger checksum for ${file##*/}"
done
echo "ok fresh apply"

# No-op rerun
before=$(sql fresh "$ledger_state")
migrate fresh "$real" >/dev/null
assert_sql fresh "$ledger_state" "$before" "rerun changed the ledger"
echo "ok no-op rerun"

# Overlap: a barrier lock stops runner A inside its last migration, then runner B
# must be seen waiting on the migration lock before A is released. The stricter
# database default checks that the runner's READ COMMITTED override holds.
dir=$(fixture overlap)
chmod a-w "$dir"/0001_*.sql
cat >"$dir/${next}_overlap_probe.sql" <<'SQL'
SELECT pg_advisory_xact_lock(1930000020);
CREATE TABLE statminer.overlap_probe (id integer PRIMARY KEY);
INSERT INTO statminer.overlap_probe VALUES (1);
SQL
newdb overlap
sql postgres "ALTER DATABASE overlap SET default_transaction_isolation = 'serializable'"

lock_count="SELECT count(*) = 1 FROM pg_locks WHERE locktype = 'advisory' AND objid"
sql overlap "SELECT pg_advisory_lock(1930000020); SELECT pg_sleep(120);" >/dev/null 2>&1 &
holder=$!
wait_until overlap "$lock_count = 1930000020 AND granted" "the barrier lock"

migrate overlap "$dir" >"$work/a.log" 2>&1 &
runner_a=$!
wait_until overlap "$lock_count = 1930000020 AND NOT granted" "runner A at the barrier"
migrate overlap "$dir" >"$work/b.log" 2>&1 &
runner_b=$!
wait_until overlap "$lock_count = 1930000019 AND NOT granted" "runner B on the migration lock"
assert_sql overlap "$lock_count = 1930000019 AND granted" t "runner A holds the migration lock"
assert_sql overlap "SELECT to_regclass('public.schema_migrations') IS NULL" t "ledger visible before commit"

sql overlap "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = 1930000020 AND granted" >/dev/null
wait "$runner_a" || {
  cat "$work/a.log" >&2
  fail "runner A failed"
}
wait "$runner_b" || {
  cat "$work/b.log" >&2
  fail "runner B failed"
}
wait "$holder" || true
assert_sql overlap "$ledger_rows" $((count + 1)) "one ledger row per version after overlap"
assert_sql overlap "SELECT count(*) FROM statminer.overlap_probe" 1 "migration applied once"
echo "ok overlapping runs"

# Failure after DDL: a fresh database keeps nothing, not even the ledger.
failing=$(fixture failing)
printf 'CREATE TABLE statminer.partial (id integer);\nSELECT 1 / 0;\n' >"$failing/${next}_partial.sql"
newdb atomic_fresh
expect_failure "division by zero" migrate atomic_fresh "$failing"
assert_sql atomic_fresh "SELECT to_regnamespace('statminer') IS NULL AND to_regclass('public.schema_migrations') IS NULL" t "fresh database left partial objects"

# An already migrated database keeps only what it had, and recovers on rerun.
newdb atomic_applied
migrate atomic_applied "$real" >/dev/null
before=$(sql atomic_applied "$ledger_state")
expect_failure "division by zero" migrate atomic_applied "$failing"
assert_sql atomic_applied "$ledger_state" "$before" "failed run changed the ledger"
assert_sql atomic_applied "SELECT to_regclass('statminer.partial') IS NULL" t "failed DDL persisted"
echo "ok failure rolls back"

# Transaction control inside a migration is rejected.
committing=$(fixture committing)
printf 'CREATE TABLE statminer.partial (id integer);\nCOMMIT;\n' >"$committing/${next}_commits.sql"
expect_failure "transaction commands" migrate atomic_applied "$committing"
assert_sql atomic_applied "$ledger_state" "$before" "COMMIT case changed the ledger"
assert_sql atomic_applied "SELECT to_regclass('statminer.partial') IS NULL" t "DDL before COMMIT persisted"
echo "ok transaction control rejected"

fixed=$(fixture fixed)
printf 'CREATE TABLE statminer.partial (id integer);\n' >"$fixed/${next}_partial.sql"
migrate atomic_applied "$fixed" >/dev/null
assert_sql atomic_applied "$ledger_rows" $((count + 1)) "rerun after fixing a failed migration"
echo "ok recovery rerun"

# Drift: edited, renamed and removed applied migrations are all rejected.
newdb drift
migrate drift "$real" >/dev/null
before=$(sql drift "$ledger_state")

edited=$(fixture edited)
first=("$edited"/0001_*.sql)
echo '-- edited after apply' >>"${first[0]}"
echo 'CREATE TABLE statminer.pending (id integer);' >"$edited/${next}_pending.sql"
expect_failure "migration drift at version 1" migrate drift "$edited"

renamed=$(fixture renamed)
first=("$renamed"/0001_*.sql)
mv "${first[0]}" "$renamed/0001_renamed.sql"
expect_failure "migration drift at version 1" migrate drift "$renamed"

assert_sql drift "$ledger_state" "$before" "drift run changed the ledger"
assert_sql drift "SELECT to_regclass('statminer.pending') IS NULL" t "pending migration ran despite drift"
expect_failure "applied migrations missing from disk" migrate atomic_applied "$real"
echo "ok drift rejected"

# Layout errors stop before any database connection.
gap=$(fixture gap)
echo 'SELECT 1;' >"$gap/${after}_gap.sql"
expect_failure "no gaps or duplicates" migrate drift "$gap"
duplicate=$(fixture duplicate)
echo 'SELECT 1;' >"$duplicate/${next}_one.sql"
echo 'SELECT 1;' >"$duplicate/${next}_two.sql"
expect_failure "no gaps or duplicates" migrate drift "$duplicate"
misnamed=$(fixture misnamed)
echo 'SELECT 1;' >"$misnamed/${next}-Bad.sql"
expect_failure "bad migration name" migrate drift "$misnamed"
crlf=$(fixture crlf)
printf 'SELECT 1;\r\n' >"$crlf/${next}_crlf.sql"
expect_failure "migration must use LF line endings" migrate drift "$crlf"
echo "ok layout rules"

echo "PASS: all migration checks"
