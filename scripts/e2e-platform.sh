#!/usr/bin/env bash
# End-to-end test of the full platform (control plane + gateway + node).
#   ADMIN_API_KEY=... CONTROLPLANE_URL=http://127.0.0.1:8080 scripts/e2e-platform.sh
# Creates an org, a sandbox, runs the sandbox smoke test through the gateway,
# checks previews, tokens, pause/wake, audit and usage, then cleans up.
set -euo pipefail
CP="${CONTROLPLANE_URL:-http://127.0.0.1:8080}"
here="$(cd "$(dirname "$0")" && pwd)"
pass() { printf '  \033[32mok\033[0m  %s\n' "$1"; }
A="Authorization: Bearer ${ADMIN_API_KEY:?}"

for _ in $(seq 1 60); do
  curl -fsS -H "$A" "$CP/v1/admin/nodes" 2>/dev/null | jq -e '[.nodes[]|select(.online)]|length>0' >/dev/null && break; sleep 1
done
pass "node online"
org=$(curl -fsS -H "$A" -X POST "$CP/v1/admin/orgs" -d '{"name":"e2e","max_sandboxes":2,"with_api_key":true}')
K="Authorization: Bearer $(echo "$org" | jq -r .api_key)"
pass "org + API key"

# A node that just restarted may still be listed from its last heartbeat.
for i in 1 2 3 4 5; do
  sb=$(curl -fsS -H "$K" -X POST "$CP/v1/sandboxes" -d '{"metadata":{"suite":"e2e"}}') && break
  [ "$i" = 5 ] && exit 1; sleep 5
done
id=$(echo "$sb" | jq -r .id); tok=$(echo "$sb" | jq -r .access_token); api=$(echo "$sb" | jq -r .urls.api)
trap 'curl -fsS -H "$K" -X DELETE "$CP/v1/sandboxes/$id" >/dev/null 2>&1 || true' EXIT
pass "sandbox $id created ($(echo "$sb" | jq -r .runtime))"

SANDBOX_URL="$api" SANDBOX_TOKEN="$tok" "$here/smoke-test.sh" | sed 's/^/    /'

T="Authorization: Bearer $tok"
curl -fsS -H "$T" -X POST "$api/files/write?path=e2e/index.html" --data-binary '<h1>e2e preview</h1>' >/dev/null
curl -fsS -H "$T" -X POST "$api/process/start" -d '{"cmd":"python3 -m http.server 4173","cwd":"e2e"}' >/dev/null
preview=$(echo "$sb" | jq -r .urls.preview | sed 's/{port}/4173/')
for _ in $(seq 1 20); do curl -fsS "$preview" 2>/dev/null | grep -q "e2e preview" && break; sleep 0.5; done
curl -fsS "$preview" | grep -q "e2e preview" && pass "preview with access token"
[ "$(curl -s -o /dev/null -w '%{http_code}' "${preview%%\?*}")" = 401 ] && pass "preview without token is refused"

curl -fsS -H "$K" -X POST "$CP/v1/sandboxes/$id/pause" | jq -e '.state=="paused"' >/dev/null && pass "paused"
[ "$(curl -fsS -H "$T" -X POST "$api/process/run" -d '{"cmd":"echo awake"}' | jq -r .stdout)" = "awake" ] && pass "woken by gateway traffic"
curl -fsS -H "$K" "$CP/v1/sandboxes/$id" | jq -e '.state=="running"' >/dev/null && pass "running again"

curl -fsS -H "$K" -X POST "$CP/v1/sandboxes/$id/access-token" -d '{"ttl_s":60}' | jq -e '.access_token|startswith("sbx1.")' >/dev/null && pass "new access token"
sleep 2
curl -fsS -H "$K" "$CP/v1/audit?sandbox_id=$id" | jq -e '[.events[].action]|index("sandbox.create") and index("sandbox.api")' >/dev/null && pass "audit log"
curl -fsS -H "$K" "$CP/v1/usage" | jq -e '.sandbox_seconds>0' >/dev/null && pass "usage metering"

curl -fsS -H "$K" -X DELETE "$CP/v1/sandboxes/$id" >/dev/null && pass "deleted"
[ "$(curl -s -o /dev/null -w '%{http_code}' -H "$T" "$api/health")" = 404 ] && pass "gateway route removed"
trap - EXIT
# Prometheus metrics (compose default addresses).
if m=$(curl -fsS "${CONTROLPLANE_METRICS:-http://127.0.0.1:9101}/metrics" 2>/dev/null); then
  echo "$m" | grep -c '^sandbox_create_duration_seconds_count{outcome="ok"} [1-9]' >/dev/null && pass "control plane metrics: create latency" || { echo "FAIL control plane metrics"; exit 1; }
  curl -fsS "${GATEWAY_METRICS:-http://127.0.0.1:9102}/metrics" | grep -c '^sandbox_wake_duration_seconds_count{outcome="ok"} [1-9]' >/dev/null && pass "gateway metrics: wake latency" || { echo "FAIL gateway metrics"; exit 1; }
  curl -fsS "${NODE_METRICS:-http://127.0.0.1:9103}/metrics" | grep -c '^sandbox_resume_duration_seconds_count{from="paused"} [1-9]' >/dev/null && pass "node metrics: resume latency" || { echo "FAIL node metrics"; exit 1; }
fi
echo "platform e2e passed"
