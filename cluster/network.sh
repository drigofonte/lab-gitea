#!/usr/bin/env bash
# Makes http://gitea.localtest.me:30080 work from pods and from the node's containerd.
# Idempotent. See docs/02-design.md section 3.
set -euo pipefail
cd "$(dirname "$0")/.." && source versions.env
k() { kubectl --context "$KCTX" "$@"; }
NODE="${CLUSTER}-control-plane"
NAME="${GITEA_HOST%%:*}"

# 1. Pods: CoreDNS answers the Gitea hostname with the Gitea Service.
corefile=$(k -n kube-system get cm coredns -o jsonpath='{.data.Corefile}')
if ! grep -q "rewrite name ${NAME} " <<<"$corefile"; then
  new=$(awk -v n="$NAME" '/^ *kubernetes cluster.local/ { print "    rewrite name " n " gitea-http.services.svc.cluster.local" } { print }' <<<"$corefile")
  k -n kube-system create cm coredns --from-literal=Corefile="$new" --dry-run=client -o yaml | k apply -f - >/dev/null
  k -n kube-system rollout restart deploy/coredns >/dev/null
  k -n kube-system rollout status deploy/coredns --timeout=90s >/dev/null
  echo "coredns: rewrite added"
else
  echo "coredns: rewrite already present"
fi

# 2. Node: containerd treats the Gitea registry as plain HTTP.
docker exec -i "$NODE" sh -c "mkdir -p '/etc/containerd/certs.d/${GITEA_HOST}' && cat > '/etc/containerd/certs.d/${GITEA_HOST}/hosts.toml'" <<TOML
server = "http://${GITEA_HOST}"

[host."http://${GITEA_HOST}"]
  capabilities = ["pull", "resolve"]
TOML
echo "containerd: hosts.toml written for ${GITEA_HOST}"
