#!/usr/bin/env sh
# Stops sandboxes from opening connections to the host itself (control plane,
# gateway, node, databases, anything listening on 0.0.0.0). Replies to
# connections the host opened (the node talking to sandboxd) still pass.
# Run as root on every node after `docker compose up`; safe to run again.
# Rules are not persistent: add this to the host's boot (or iptables-persistent).
set -eu
BR="${1:-sbx-egress0}"
for ipt in iptables ip6tables; do
  command -v "$ipt" >/dev/null 2>&1 || continue
  $ipt -C INPUT -i "$BR" -j DROP 2>/dev/null || $ipt -I INPUT 1 -i "$BR" -j DROP
  $ipt -C INPUT -i "$BR" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null ||
    $ipt -I INPUT 1 -i "$BR" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done
echo "sandboxes on $BR can no longer reach host services"
