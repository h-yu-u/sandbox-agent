#!/bin/bash
set -e
for _ in $(seq 1 50); do [ -S /tmp/.X11-unix/X99 ] && break; sleep 0.2; done
# Only reachable inside the sandbox; sandboxd's /vnc/ (authenticated) is the way in.
exec x11vnc -display :99 -forever -shared -nopw -localhost -rfbport 5900 -xkb -quiet -noxdamage
