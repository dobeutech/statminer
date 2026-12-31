#!/usr/bin/env bash
# Runs the auth integration suite against a disposable PostgreSQL 16 container.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
case $endpoint in
  unix://*) ;;
  *) echo 'Refusing non-local Docker endpoint' >&2; exit 1 ;;
esac
unset DOCKER_CONTEXT
export DOCKER_HOST="$endpoint"

work=$(mktemp -d "${TMPDIR:-/tmp}/statminer-auth.XXXXXX")
cleanup() {
  if [ -s "$work/cid" ]; then
    docker stop "$(<"$work/cid")" >/dev/null
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

mkdir "$work/socket"
docker run -d --rm --cidfile "$work/cid" --pull never --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=statminer_auth_test \
  --tmpfs /var/lib/postgresql/data \
  --mount "type=bind,source=$work/socket,target=/var/run/postgresql" postgres:16 >/dev/null
container=$(<"$work/cid")

ready=
for _ in $(seq 1 120); do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres; then
    ready=1
    break
  fi
  sleep 0.5
done
[ -n "$ready" ] || { echo 'PostgreSQL did not become ready' >&2; exit 1; }

export PGHOST="$work/socket" PGPORT=5432 PGUSER=postgres PGDATABASE=statminer_auth_test
unset PGSERVICE PGSERVICEFILE
bash "$root/scripts/db/migrate.sh" -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE"
export STATMINER_AUTH_TEST_DATABASE_URL="postgresql://postgres@localhost/statminer_auth_test?host=$PGHOST"
cd "$root"
npm test -- --runInBand "$@"
