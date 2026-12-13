#!/usr/bin/env bash
# Kubernetes backend end to end on a kind cluster:
#   SANDBOX_IMAGE=sandbox-agent/sandbox:dev SERVER_IMAGE=sandbox-agent/server:dev scripts/e2e-k8s.sh
# Creates the cluster (unless KIND_CLUSTER exists), loads the images, deploys
# deploy/k8s/sandbox-agent.yaml (runtime runc: kind has no gVisor), then
# runs the sandbox smoke test through the manager and checks pause/resume,
# workspace persistence, egress via the proxy, and cleanup.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/.."
CLUSTER="${KIND_CLUSTER:-sandbox-e2e}"
SANDBOX_IMAGE="${SANDBOX_IMAGE:-sandbox-agent/sandbox:dev}"
SERVER_IMAGE="${SERVER_IMAGE:-sandbox-agent/server:dev}"
KEY="e2e-$(openssl rand -hex 12)"
pass() { printf '  \033[32mok\033[0m  %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }

kind get clusters 2>/dev/null | grep -qx "$CLUSTER" || kind create cluster --name "$CLUSTER" --wait 120s
kubectl config use-context "kind-$CLUSTER" >/dev/null
kind load docker-image --name "$CLUSTER" "$SANDBOX_IMAGE" "$SERVER_IMAGE"
pass "cluster up, images loaded"

kubectl create namespace sandbox-system --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n sandbox-system create secret generic sandbox-agent --from-literal=MANAGER_API_KEY="$KEY" \
  --from-literal=INTERNAL_SECRET="$(openssl rand -hex 32)" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
sed -e "s#sandbox-agent/server:dev#$SERVER_IMAGE#; s#value: \"sandbox-agent/sandbox:dev\"#value: \"$SANDBOX_IMAGE\"#" \
    -e 's#{name: SANDBOX_RUNTIME, value: runsc}#{name: SANDBOX_RUNTIME, value: runc}#' \
    -e 's#K8S_WORKSPACE_SIZE, value: 10Gi#K8S_WORKSPACE_SIZE, value: 1Gi#' \
    "$root/deploy/k8s/sandbox-agent.yaml" | kubectl apply -f - >/dev/null
kubectl -n sandbox-system rollout restart deploy/sandbox-manager deploy/egress >/dev/null
kubectl -n sandbox-system rollout status deploy/sandbox-manager deploy/egress --timeout=180s >/dev/null
pass "manager and egress proxy deployed"

kubectl -n sandbox-system port-forward svc/sandbox-manager 18080:8080 >/tmp/pf.log 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
M=http://127.0.0.1:18080; A="Authorization: Bearer $KEY"
for _ in $(seq 1 30); do curl -fsS "$M/healthz" >/dev/null 2>&1 && break; sleep 1; done

sb=$(curl -fsS --max-time 300 -H "$A" -X POST "$M/v1/sandboxes" -d '{"metadata":{"suite":"k8s"}}') || { kubectl -n sandboxes describe pods | tail -40; exit 1; }
id=$(echo "$sb" | jq -r .id); api=$(echo "$sb" | jq -r .api_url)
trap 'curl -fsS -H "$A" -X DELETE "$M/v1/sandboxes/$id" >/dev/null 2>&1 || true; kill $pf 2>/dev/null || true' EXIT
kubectl -n sandboxes get pod "sandbox-$id" -o jsonpath='{.spec.automountServiceAccountToken}' | grep -qx false && pass "sandbox $id is a pod (no service account token)"
kubectl -n sandboxes get pvc "sandbox-$id-workspace" >/dev/null && pass "workspace PVC"

SANDBOX_URL="$api" SANDBOX_TOKEN="$KEY" "$here/smoke-test.sh" | sed 's/^/    /'

run() { curl -fsS -H "$A" -X POST "$api/process/run" -d "$(jq -nc --arg c "$1" '{cmd:$c,timeout_ms:60000}')"; }
[ "$(run "curl -sS -m 30 -o /dev/null -w '%{http_code}' https://pypi.org/simple/" | jq -r .stdout)" = 200 ] && pass "internet through the egress proxy"
run "echo persisted > /workspace/k8s.txt" >/dev/null

curl -fsS -H "$A" -X POST "$M/v1/sandboxes/$id/pause" | jq -e '.state=="hibernated" and .pause_keeps_memory==false' >/dev/null && pass "paused (hibernated: pod deleted, memory not kept)"
for _ in $(seq 1 30); do kubectl -n sandboxes get pod "sandbox-$id" >/dev/null 2>&1 || break; sleep 1; done
kubectl -n sandboxes get pod "sandbox-$id" >/dev/null 2>&1 && fail "pod still there after pause" || pass "pause deleted the pod, kept the PVC"
[ "$(run 'cat /workspace/k8s.txt' | jq -r .stdout)" = persisted ] && pass "first request resumed it; workspace survived"

curl -fsS -H "$A" -X DELETE "$M/v1/sandboxes/$id" >/dev/null
for _ in $(seq 1 30); do kubectl -n sandboxes get pvc "sandbox-$id-workspace" >/dev/null 2>&1 || break; sleep 1; done
kubectl -n sandboxes get pvc,secret -l "sandbox-agent/id=$id" -o name | grep -q . && fail "objects left after delete" || pass "deleted pod, PVC and secret"
echo "k8s e2e passed"
