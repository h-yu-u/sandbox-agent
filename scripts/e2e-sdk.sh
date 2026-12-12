#!/usr/bin/env bash
# Runs the MCP server, TypeScript SDK and Python SDK tests against a running
# platform. Creates its own org.
#   ADMIN_API_KEY=... CONTROLPLANE_URL=http://127.0.0.1:8080 scripts/e2e-sdk.sh
set -euo pipefail
CP="${CONTROLPLANE_URL:-http://127.0.0.1:8080}"
root="$(cd "$(dirname "$0")/.." && pwd)"
org=$(curl -fsS -H "Authorization: Bearer ${ADMIN_API_KEY:?}" -X POST "$CP/v1/admin/orgs" \
  -d '{"name":"sdk-e2e","max_sandboxes":3,"with_api_key":true}')
export SANDBOX_API_URL="$CP" SANDBOX_API_KEY="$(echo "$org" | jq -r .api_key)"

echo "== MCP server (Go client)"
(cd "$root" && SANDBOX_E2E_API_URL="$SANDBOX_API_URL" SANDBOX_E2E_API_KEY="$SANDBOX_API_KEY" \
  go test -count=1 -run PlatformE2E -v ./cmd/sandbox-mcp/)

echo "== TypeScript SDK"
(cd "$root/sdk/typescript" && { [ -d node_modules ] || npm ci --no-audit --no-fund; } && npm test)

echo "== Python SDK"
venv="${PY_VENV:-$root/sdk/python/.venv}"
[ -x "$venv/bin/pytest" ] || { python3 -m venv "$venv" && "$venv/bin/pip" install -q -e "$root/sdk/python[test]"; }
"$venv/bin/pytest" -q "$root/sdk/python/tests"
