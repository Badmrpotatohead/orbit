#!/bin/bash
set -euo pipefail

wait_ready() {
  for _ in $(seq 1 45); do
    if test "$(systemctl is-active orbit-credential-broker.service 2>/dev/null || true)" = active \
        && test "$(systemctl is-active orbit-node.service 2>/dev/null || true)" = active \
        && test -S /run/orbit/credential-broker.sock \
        && python3 -c 'import json,urllib.request; value=json.load(urllib.request.urlopen("http://127.0.0.1:4853/health",timeout=2)); raise SystemExit(value.get("ready", True) is False)' \
          >/dev/null 2>&1; then
      return
    fi
    sleep 1
  done
  return 1
}

identity() {
  local service="$1"
  local pid
  pid="$(systemctl show -p MainPID --value "$service")"
  printf '%s:%s\n' "$pid" "$(awk '{print $22}' "/proc/$pid/stat")"
}

wait_ready
python3 -c 'import json,urllib.request; print(json.dumps(json.load(urllib.request.urlopen("http://127.0.0.1:4853/health",timeout=2)),sort_keys=True))'
broker_before="$(identity orbit-credential-broker.service)"
node_before="$(identity orbit-node.service)"
systemctl restart orbit-credential-broker.service
systemctl restart orbit-node.service
wait_ready
test "$broker_before" != "$(identity orbit-credential-broker.service)"
test "$node_before" != "$(identity orbit-node.service)"
echo exact-service-restart-ok
