# PostgreSQL migrations

Numbered plain SQL files in `db/migrations/`, applied by `scripts/db/migrate.sh` through `psql`. Nothing here depends on a database provider, and the application does not run migrations.

## Run

Needs Bash, `psql`, and `sha256sum` or `shasum`. Choose the database with `psql` connection options or the standard `PG*` variables:

```sh
bash scripts/db/migrate.sh -d statminer_dev
```

The runner connects to whatever `psql` resolves, so check the target first. It is meant for local databases; applying to a shared database has no defined procedure yet. Keep passwords out of command arguments and out of this repository.

The runner reads `db/migrations/` by default. Set `STATMINER_MIGRATIONS_DIR` to use a temporary copy, for example when testing a migration failure.

The role needs `TEMPORARY` on the database, `CREATE` on the database (for schemas) and `CREATE` on schema `public` (for the ledger).

## What one run does

Each run is one `psql` session and one `READ COMMITTED` transaction:

1. Take the advisory transaction lock `1930000019`. A second runner waits here. Do not use this key for anything else.
2. Create the ledger `public.schema_migrations` (version, name, checksum, applied time) if it is missing.
3. Stop if the ledger records a version that has no file.
4. In version order: for an applied version, require the same file name and SHA-256 checksum; for a new one, run the file and add its ledger row.
5. Commit. The lock is released only now.

Any error stops `psql` (`ON_ERROR_STOP`) and rolls back the whole run: every pending migration, their ledger rows, and on a first run the ledger itself. There is no partly applied run to clean up. `migrations committed` is printed only after a successful commit.

## Writing a migration

- Name it `NNNN_lower_snake_case.sql`, using the next free number and LF line endings. Numbers start at `0001` with no gaps or duplicates.
- Create application objects in the `statminer` schema and qualify them (`statminer.example`). Each file runs with `search_path = public`.
- The file is sent to the server as one string and run with PL/pgSQL `EXECUTE`. So it cannot use:
  - `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` (the server rejects them);
  - statements that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`, `VACUUM` or `CREATE DATABASE`;
  - `psql` meta-commands (`\i`, `\copy`) or `COPY ... FROM STDIN`.
- All pending files share one transaction. A later file sees earlier DDL, but locks are held until the final commit, and an enum value added with `ALTER TYPE ... ADD VALUE` cannot be used until a later run.
- Restore any session or transaction settings changed within a file before it ends. Later files in the same run inherit those settings.
- For a change to a table that is in use, expand first (add), move readers and writers, and contract (drop) in a later release.

## Append-only ordering

A migration that has been applied to any database you keep is immutable. Do not edit (comments and whitespace count), rename, renumber or delete it; fix it with a new migration. A migration that only ever failed was never recorded and can be edited.

If two branches take the same number, the one that merges second renumbers its file before merging. A database that already applied the renumbered file will report drift; recreate it if it is disposable.

Running an older checkout against a newer database fails with `applied migrations missing from disk`. Do not edit the ledger by hand to get past either error.

## Adding account, evidence and job schemas

This foundation creates only the `statminer` schema. The account, saved-evidence and durable-job owners each design their own tables and add them as they build their features:

1. Rebase on `main`, then add `db/migrations/NNNN_<area>_<change>.sql`, for example `0002_account_tables.sql`.
2. Keep one owner's change per file. If it references another owner's table, that table's migration must have a lower number.
3. Run the checks below, then apply to your local database.
4. Before merging, rebase again and renumber if `main` took your number.

## Test

```sh
bash scripts/db/test-migrations.sh
```

Needs a local Docker Unix socket and a pulled `postgres:16` image (the script never pulls). It starts a container with no network or published ports, removes it on exit, and checks fresh apply, rerun, two overlapping runs, rollback after failed DDL, rejected transaction commands, drift and file naming.
