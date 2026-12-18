#!/usr/bin/env bash
# Installs Argo CD and the objects that make it deploy App Factory apps. Idempotent.
# Needs bootstrap/seed.sh to have run (tokens and webhook secret in .lab/).
source "$(dirname "$0")/../../bootstrap/lib.sh"
cd "$ROOT/platform/argocd"

helm --kube-context "$KCTX" upgrade --install argocd argo-cd --repo https://argoproj.github.io/argo-helm \
  --version "$ARGOCD_CHART_VERSION" -n argocd --create-namespace -f values.yaml \
  --set-string "configs.secret.extra.webhook\.gogs\.secret=$(secret_file webhook-secret-argocd)" \
  --wait --timeout 8m >/dev/null
log "argo cd installed"

# Token the ApplicationSet controller scans Gitea with.
k -n argocd create secret generic gitea-scm --from-literal=token="$(cat "$LAB/token-argocd-bot")" \
  --dry-run=client -o yaml | k apply -f - >/dev/null
# Credentials for every repo under the Gitea URL, present and future.
k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Secret
metadata:
  name: gitea-repo-creds
  namespace: argocd
  labels: { argocd.argoproj.io/secret-type: repo-creds }
stringData:
  type: git
  url: $GITEA_URL
  username: argocd-bot
  password: $(cat "$LAB/token-argocd-bot")
YAML
k apply -f project.yaml >/dev/null
./apply-applicationsets.sh

k -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' 2>/dev/null | base64 -d > "$LAB/argocd-admin-password" || true
log "argo cd ready at http://localhost:30081 (admin / $(cat "$LAB/argocd-admin-password"))"
