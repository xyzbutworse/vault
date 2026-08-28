#!/usr/bin/env bash
# Run the deterministic VAULT multiplayer integration test against a local Postgres.
#
# Usage:  supabase/tests/run.sh
#
# Bootstraps a disposable database (vault_test), applies the migration, and
# drives the full 3-player flow plus every negative scenario through the RPCs.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TESTS="$ROOT/supabase/tests"

DB="${PGDATABASE:-vault_test}"
PG_USER="${PGUSER:-$(whoami)}"

echo "==> Ensuring local Postgres is running"
pg_isready -q || brew services start postgresql@16 2>/dev/null || true
for i in 1 2 3 4 5; do pg_isready -q && break; sleep 1; done
pg_isready -q || { echo "Postgres is not reachable on :5432"; exit 1; }

echo "==> Creating database '${DB}'"
dropdb --if-exists "${DB}"
createdb "${DB}"
psql -d "${DB}" -q -c "create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;" 2>/dev/null || true

echo "==> Applying migrations"
for m in 0001_init.sql 0002_breach_manifest.sql 0003_blackbox.sql 0004_nim_incentive.sql; do
  psql -d "${DB}" -v ON_ERROR_STOP=1 -q -f "${ROOT}/supabase/migrations/${m}"
done

echo "==> Installing test deps (pg, @nimiq/core) if needed"
if [ ! -d "$TESTS/node_modules" ]; then
  (cd "$TESTS" && npm install --no-audit --no-fund >/dev/null)
fi

echo "==> Running multiplayer integration test"
DATABASE_URL="postgres://${PG_USER}@localhost:5432/${DB}" node "$TESTS/multiplayer-flow.test.mjs"

echo "==> Running Nimiq breach-authorization test"
DATABASE_URL="postgres://${PG_USER}@localhost:5432/${DB}" node "$TESTS/nimiq-fixtures.test.mjs"

echo "==> Running NIM incentive test"
DATABASE_URL="postgres://${PG_USER}@localhost:5432/${DB}" node "$TESTS/nim-incentive.test.mjs"

echo "==> Running adversarial security matrix"
DATABASE_URL="postgres://${PG_USER}@localhost:5432/${DB}" node "$TESTS/security.test.mjs"

echo "==> Generating reviewer proof (proof/proof.json)"
DATABASE_URL="postgres://${PG_USER}@localhost:5432/${DB}" node "$TESTS/generate-proof.mjs"