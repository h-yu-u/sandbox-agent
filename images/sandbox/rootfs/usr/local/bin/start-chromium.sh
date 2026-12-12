#!/bin/bash
# Headful Chromium on the Xvfb display, with CDP on 127.0.0.1:9222.
# --no-sandbox: Chromium's own sandbox needs user namespaces, which the
# container does not grant; the container runtime is the isolation boundary.
set -e
for _ in $(seq 1 50); do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.2; done
PROFILE="${HOME}/.config/chromium-sandbox"
mkdir -p "$PROFILE"
rm -f "$PROFILE"/Singleton* # stale locks after a restart
# With egress control (HTTPS_PROXY set), go through sandboxd's local
# forwarder, which adds the proxy credentials Chromium cannot take itself.
PROXY_FLAGS=()
if [ -n "${HTTPS_PROXY:-${https_proxy:-}}" ]; then
  PROXY_FLAGS=(--proxy-server=http://127.0.0.1:3129)
fi
exec /opt/chromium/chrome "${PROXY_FLAGS[@]}" \
  --no-sandbox --test-type --no-first-run --no-default-browser-check \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --remote-allow-origins='*' \
  --user-data-dir="$PROFILE" \
  --window-position=0,0 --window-size="${SCREEN_WIDTH},${SCREEN_HEIGHT}" --start-maximized \
  --disable-dev-shm-usage --disable-background-timer-throttling \
  --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
  --disable-features=Translate,MediaRouter --password-store=basic \
  --lang=en-US about:blank
