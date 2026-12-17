#!/usr/bin/env bash
# Installs Gitea with Helm into namespace services. Idempotent.
source "$(dirname "$0")/../../bootstrap/lib.sh"

k -n services create secret generic gitea-admin \
  --from-literal=username="$ADMIN_USER" --from-literal=password="$(admin_pw)" --from-literal=email=admin@lab.local \
  --dry-run=client -o yaml | k apply -f - >/dev/null

helm --kube-context "$KCTX" upgrade --install gitea gitea --repo https://dl.gitea.com/charts/ \
  --version "$GITEA_CHART_VERSION" -n services -f "$ROOT/platform/gitea/values.yaml" \
  --set image.tag="$GITEA_VERSION" --wait --timeout 8m >/dev/null

for _ in $(seq 1 60); do
  curl -fsS -m 3 "$GITEA_URL/api/healthz" >/dev/null 2>&1 && { log "gitea ready at $GITEA_URL"; exit 0; }
  sleep 2
done
echo "Gitea did not answer at $GITEA_URL" >&2; exit 1
