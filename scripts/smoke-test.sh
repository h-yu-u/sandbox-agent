#!/usr/bin/env bash
# End-to-end smoke test against a running sandbox.
#   SANDBOX_URL=http://127.0.0.1:49983 SANDBOX_TOKEN=... scripts/smoke-test.sh
# Exercises files, processes, ports, preview proxy, browser and VNC.
set -euo pipefail
B="${SANDBOX_URL:-http://127.0.0.1:49983}"
H="Authorization: Bearer ${SANDBOX_TOKEN:-}"
pass() { printf '  \033[32mok\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }
api() { curl -fsS -H "$H" "$@"; }

for _ in $(seq 1 60); do curl -fsS "$B/health" >/dev/null 2>&1 && break; sleep 1; done
api "$B/health" | jq -e '.status=="ok"' >/dev/null && pass health

api -X POST "$B/files/write?path=smoke/index.html" --data-binary \
  '<title>Smoke</title><h1>Smoke test</h1><input id=q aria-label=Query><button onclick="out.textContent=`got:`+q.value">Go</button><p id=out></p>' >/dev/null
[ "$(api "$B/files/read?path=smoke/index.html" | head -c 20)" = "<title>Smoke</title>" ] && pass "files write/read"

out=$(api -X POST "$B/process/run" -d '{"cmd":"node -v && python3 --version && whoami"}')
echo "$out" | jq -e '.exit_code==0' >/dev/null && pass "process run ($(echo "$out" | jq -r .stdout | tr '\n' ' '))"

api -X POST "$B/process/start" -d '{"cmd":"python3 -m http.server 3999","cwd":"smoke","name":"smoke-web"}' >/dev/null
for _ in $(seq 1 30); do api "$B/ports" | jq -e '.ports[]|select(.port==3999)' >/dev/null 2>&1 && break; sleep 0.3; done
api "$B/ports" | jq -e '.ports[]|select(.port==3999)' >/dev/null && pass "port 3999 detected"
api "$B/proxy/3999/index.html" | grep -q "Smoke test" && pass "path preview proxy"
# Direct to sandboxd only: the gateway serves previews on {port}-{id} hosts instead.
if curl -fsS -H "$H" -H "X-Sandbox-Port: 3999" "$B/index.html" 2>/dev/null | grep -q "Smoke test"; then
  pass "header preview proxy"
else
  printf '  skip header preview proxy (not direct to sandboxd)\n'
fi

api -X POST "$B/browser/goto" -d '{"url":"http://localhost:3999/"}' | jq -e '.title=="Smoke"' >/dev/null && pass "browser goto"
snap=$(api "$B/browser/snapshot?format=text")
ref=$(echo "$snap" | grep 'textbox "Query"' | grep -o 'ref=e[0-9]*' | cut -d= -f2)
btn=$(echo "$snap" | grep 'button "Go"' | grep -o 'ref=e[0-9]*' | cut -d= -f2)
[ -n "$ref" ] && [ -n "$btn" ] && pass "accessibility snapshot (textbox $ref, button $btn)"
api -X POST "$B/browser/type" -d "{\"ref\":\"$ref\",\"text\":\"hello\"}" >/dev/null
api -X POST "$B/browser/click" -d "{\"ref\":\"$btn\"}" >/dev/null
[ "$(api -X POST "$B/browser/eval" -d '{"expression":"out.textContent"}' | jq -r .value)" = "got:hello" ] && pass "browser type + click"
api -o /tmp/smoke-shot.png "$B/browser/screenshot" && [ "$(head -c 4 /tmp/smoke-shot.png | tail -c 3)" = "PNG" ] && pass "screenshot (/tmp/smoke-shot.png)"
api "$B/browser/cdp" | jq -e '.ws_url|test("/cdp/devtools/browser/")' >/dev/null && pass "CDP endpoint"
api "$B/cdp/json/version" | jq -e '.webSocketDebuggerUrl|test("/cdp/devtools/")' >/dev/null && pass "CDP /json rewritten"
api "$B/vnc/vnc.html" | grep -qi novnc && pass "noVNC page"

api -X POST "$B/process/smoke-web/kill" | jq -e '.status=="exited"' >/dev/null && pass "process kill"
api -X DELETE "$B/files?path=smoke&recursive=1" >/dev/null && pass "cleanup"
echo "all smoke tests passed"
