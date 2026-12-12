#!/bin/bash
# Container entrypoint: prepares the workspace and the sandboxd token, then
# runs supervisord (as root) which starts every service as user "agent".
set -euo pipefail

mkdir -p /workspace /run/sandbox
chown agent:agent /workspace 2>/dev/null || true

# Keep the token out of the environment of every other program.
# An empty token means no auth: only for local development.
if [ -z "${SANDBOXD_TOKEN:-}" ]; then
  echo "WARNING: SANDBOXD_TOKEN is not set; the sandbox API is unauthenticated" >&2
fi
umask 077
printf '%s' "${SANDBOXD_TOKEN:-}" > /run/sandbox/token
chown agent:agent /run/sandbox/token
umask 022
unset SANDBOXD_TOKEN

export SANDBOXD_IDE_ADDR=""
if command -v code-server >/dev/null && [ "${SANDBOX_DISABLE_IDE:-}" != "1" ]; then
  export SANDBOXD_IDE_ADDR="127.0.0.1:8443"
  ENABLE_IDE=true
else
  ENABLE_IDE=false
fi
export SCREEN_WIDTH="${SCREEN_WIDTH:-1280}" SCREEN_HEIGHT="${SCREEN_HEIGHT:-800}"

sed -i "s/^autostart=.*/autostart=${ENABLE_IDE}/" /etc/supervisor/conf.d/ide.conf
exec /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf
