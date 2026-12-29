#!/usr/bin/env bash
# Applies db/migrations/*.sql to one PostgreSQL database in a single transaction.
# Usage: bash scripts/db/migrate.sh [psql connection options]
# Semantics and file rules: db/README.md.
set -euo pipefail

die() {
  echo "migrate: $*" >&2
  exit 1
}

dir=${STATMINER_MIGRATIONS_DIR:-"$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/db/migrations"}

if command -v sha256sum >/dev/null; then
  hasher=(sha256sum)
elif command -v shasum >/dev/null; then
  hasher=(shasum -a 256)
else
  die "need sha256sum or shasum"
fi

shopt -s nullglob
files=("$dir"/*.sql)
[ "${#files[@]}" -gt 0 ] || die "no migrations in $dir"

work=$(mktemp -d "${TMPDIR:-/tmp}/statminer-migrate.XXXXXX")
trap 'rm -rf "$work"' EXIT

# READ COMMITTED is required: under a stricter database default, the snapshot
# would predate the lock wait and the ledger read would be stale.
cat >"$work/run.sql" <<'SQL'
\encoding UTF8
BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE;
SELECT pg_advisory_xact_lock(1930000019);

SET LOCAL client_min_messages = warning;
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version integer PRIMARY KEY CHECK (version > 0),
  name text NOT NULL,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SET LOCAL client_min_messages = notice;

CREATE FUNCTION pg_temp.require_applied_files(p_last integer)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(name, ', ' ORDER BY version) INTO missing
    FROM public.schema_migrations WHERE version > p_last;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'applied migrations missing from disk: %', missing;
  END IF;
END
$fn$;

-- EXECUTE makes the server reject BEGIN, COMMIT and ROLLBACK in a migration, so
-- a file cannot end the transaction or release the lock early.
CREATE FUNCTION pg_temp.apply_migration(p_version integer, p_name text, p_checksum text, p_sql text)
RETURNS void LANGUAGE plpgsql SET search_path = public AS $fn$
DECLARE
  applied public.schema_migrations%ROWTYPE;
BEGIN
  SELECT * INTO applied FROM public.schema_migrations WHERE version = p_version;
  IF FOUND THEN
    IF applied.name <> p_name OR applied.checksum <> p_checksum THEN
      RAISE EXCEPTION 'migration drift at version %: applied % (%), on disk % (%)',
        p_version, applied.name, applied.checksum, p_name, p_checksum;
    END IF;
    RETURN;
  END IF;
  EXECUTE p_sql;
  INSERT INTO public.schema_migrations (version, name, checksum)
    VALUES (p_version, p_name, p_checksum);
END
$fn$;
SQL

printf 'SELECT pg_temp.require_applied_files(%d);\n' "${#files[@]}" >>"$work/run.sql"

expected=1
for file in "${files[@]}"; do
  name=${file##*/}
  [[ $name =~ ^([0-9]{4})_[a-z0-9_]+\.sql$ ]] ||
    die "bad migration name: $name (want NNNN_lower_snake_case.sql)"
  version=$((10#${BASH_REMATCH[1]}))
  [ "$version" -eq "$expected" ] ||
    die "migrations must be numbered 0001, 0002, ... with no gaps or duplicates; found $name, expected number $expected"

  # Checksum and send the same copy of the bytes.
  cat "$file" >"$work/body.sql"
  if LC_ALL=C grep -q $'\r' "$work/body.sql"; then
    die "migration must use LF line endings: $name"
  fi
  checksum=$("${hasher[@]}" <"$work/body.sql")
  checksum=${checksum%% *}
  quote="\$statminer_${checksum:0:32}\$"
  {
    printf "SELECT pg_temp.apply_migration(%d, '%s', '%s', %s\n" "$version" "$name" "$checksum" "$quote"
    cat "$work/body.sql"
    printf '\n%s);\n' "$quote"
  } >>"$work/run.sql"
  expected=$((expected + 1))
done

printf 'COMMIT;\n\\echo migrations committed\n' >>"$work/run.sql"

# Runner options come last so caller options cannot turn off ON_ERROR_STOP.
psql "$@" -X -q -v ON_ERROR_STOP=1 -o /dev/null -f - <"$work/run.sql"
