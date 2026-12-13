#!/bin/bash
# Derived sandbox entrypoint: syncs Claude Code / Codex / OpenCode configs to
# the external Magpie gateway (without exposing SANDBOXD_TOKEN), then hands off
# to the base sandbox entrypoint.
set -euo pipefail

mkdir -p /workspace/artifacts
chown agent:agent /workspace /workspace/artifacts 2>/dev/null || true

if [ "${MAGPIE_SYNC_ON_START:-1}" = "1" ]; then
  env -u SANDBOXD_TOKEN HOME=/home/agent su -m -s /bin/bash agent -c /usr/local/bin/sync-magpie-config || true
fi

exec /usr/local/bin/sandbox-entrypoint.sh "$@"
