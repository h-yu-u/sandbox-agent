#!/usr/bin/env bash
# Egress control end to end, on a platform started with the egress proxy
# (the compose default) and deploy/host-firewall.sh applied.
#   ADMIN_API_KEY=... scripts/e2e-egress.sh
# ALLOWED_URL must be reachable and is put on the org's allowlist;
# DENIED_URL must not be on it.
set -euo pipefail
CP="${CONTROLPLANE_URL:-http://127.0.0.1:8080}"
ALLOWED_URL="${ALLOWED_URL:-https://pypi.org/simple/}"
DENIED_URL="${DENIED_URL:-https://example.com/}"
host() { echo "$1" | sed -E 's#^[a-z]+://([^/:]+).*#\1#'; }
pass() { printf '  \033[32mok\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
A="Authorization: Bearer ${ADMIN_API_KEY:?}"

org=$(curl -fsS -H "$A" -X POST "$CP/v1/admin/orgs" -d '{"name":"egress-e2e","max_sandboxes":2,"with_api_key":true}')
oid=$(echo "$org" | jq -r .org.id); K="Authorization: Bearer $(echo "$org" | jq -r .api_key)"
curl -fsS -H "$A" -X PATCH "$CP/v1/admin/orgs/$oid" -d "$(jq -nc --arg h "$(host "$ALLOWED_URL")" '{egress_allow:[$h]}')" >/dev/null
[ "$(curl -fsS -H "$K" "$CP/v1/egress" | jq -c .egress_allow)" = "[\"$(host "$ALLOWED_URL")\"]" ] && pass "org allowlist set"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "$K" -X POST "$CP/v1/sandboxes" -d '{"egress_allow":["evil.example"]}')
[ "$code" = 400 ] && pass "sandbox cannot widen the org allowlist"

sb=$(curl -fsS -H "$K" -X POST "$CP/v1/sandboxes" -d '{"metadata":{"suite":"egress"}}')
id=$(echo "$sb" | jq -r .id); tok=$(echo "$sb" | jq -r .access_token); api=$(echo "$sb" | jq -r .urls.api)
trap 'curl -fsS -H "$K" -X DELETE "$CP/v1/sandboxes/$id" >/dev/null 2>&1 || true' EXIT
run() { curl -fsS -H "Authorization: Bearer $tok" -X POST "$api/process/run" -d "$(jq -nc --arg c "$1" '{cmd:$c,timeout_ms:30000}')"; }

r=$(run "curl -sS -m 20 -o /dev/null -w '%{http_code}' '$ALLOWED_URL'")
[ "$(echo "$r" | jq -r .stdout)" = 200 ] && pass "allowed host via proxy" || fail "allowed host: $r"
r=$(run "curl -sS -m 20 -o /dev/null -w '%{http_code}' '$DENIED_URL'")
echo "$r" | jq -r '.stdout + .stderr' | grep -q 403 && pass "host off the allowlist is refused (403)" || fail "denied host: $r"
r=$(run "curl -sS -m 10 http://169.254.169.254/latest/meta-data/")
echo "$r" | jq -r '.stdout + .stderr' | grep -q "egress denied" && pass "metadata address refused" || fail "metadata: $r"
r=$(run "curl --noproxy '*' -sS -m 5 http://1.1.1.1/")
[ "$(echo "$r" | jq .exit_code)" != 0 ] && pass "no direct route out" || fail "direct egress worked: $r"
gw=$(docker network inspect sandbox-egress --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || echo 10.250.0.1)
r=$(run "curl --noproxy '*' -sS -m 5 http://$gw:8080/healthz")
[ "$(echo "$r" | jq .exit_code)" != 0 ] && pass "host services unreachable from the sandbox" || fail "sandbox reached the host: $r"
r=$(run "env | grep -c '^HTTPS_PROXY=http://$id:'")
[ "$(echo "$r" | jq -r .stdout)" = 1 ] && pass "sandbox has its own proxy credentials"

curl -fsS -H "$K" -X PUT "$CP/v1/credentials/model" -d '{"upstream":"https://api.example.com","headers":{"x-api-key":"e2e-secret-value"}}' >/dev/null
curl -fsS -H "$K" "$CP/v1/credentials" | grep -q e2e-secret-value && fail "credential value returned by the API"
curl -fsS -H "$K" "$CP/v1/credentials" | jq -e '.credentials[0].url=="http://model.cred" and .credentials[0].header_names==["X-Api-Key"]' >/dev/null && pass "credential stored; API shows names only"
curl -fsS -H "Authorization: Bearer $INTERNAL_SECRET" "$CP/internal/sandboxes/$id/egress" | jq -e '.credentials[0].headers["x-api-key"]=="e2e-secret-value"' >/dev/null && pass "egress proxy gets the decrypted header"
r=$(run "env; cat /proc/1/environ 2>/dev/null | tr '\\0' '\\n'")
echo "$r" | grep -q e2e-secret-value && fail "credential visible inside the sandbox" || pass "credential never enters the sandbox"

sleep 2
curl -fsS -H "$K" "$CP/v1/audit?limit=50" | jq -e '[.events[]|select(.action=="egress.denied")]|length>0' >/dev/null && pass "denials are in the audit log"

# A sandbox's own list follows the org when the org tightens it later.
sb2=$(curl -fsS -H "$K" -X POST "$CP/v1/sandboxes" -d "$(jq -nc --arg h "$(host "$ALLOWED_URL")" '{egress_allow:[$h],metadata:{suite:"egress"}}')")
id2=$(echo "$sb2" | jq -r .id); tok2=$(echo "$sb2" | jq -r .access_token); api2=$(echo "$sb2" | jq -r .urls.api)
trap 'curl -fsS -H "$K" -X DELETE "$CP/v1/sandboxes/$id" >/dev/null 2>&1 || true; curl -fsS -H "$K" -X DELETE "$CP/v1/sandboxes/$id2" >/dev/null 2>&1 || true' EXIT
run2() { curl -fsS -H "Authorization: Bearer $tok2" -X POST "$api2/process/run" -d "$(jq -nc --arg c "$1" '{cmd:$c,timeout_ms:30000}')"; }
[ "$(run2 "curl -sS -m 20 -o /dev/null -w '%{http_code}' '$ALLOWED_URL'" | jq -r .stdout)" = 200 ] && pass "sandbox with its own allowlist reaches the host"
curl -fsS -H "$A" -X PATCH "$CP/v1/admin/orgs/$oid" -d '{"egress_allow":[]}' >/dev/null
curl -fsS -H "Authorization: Bearer $INTERNAL_SECRET" "$CP/internal/sandboxes/$id2/egress" | jq -e '.allow==[]' >/dev/null && pass "org tightened: the sandbox's list is cut to it"
sleep 16 # the proxy caches policies for 15 s
r=$(run2 "curl -sS -m 20 -o /dev/null -w '%{http_code}' '$ALLOWED_URL'")
echo "$r" | jq -r '.stdout + .stderr' | grep -q 403 && pass "proxy enforces the tightened list" || fail "after tightening: $r"
echo "egress e2e passed"
