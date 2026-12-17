#!/usr/bin/env bash
# Builds app-factory, loads the image into kind and deploys it. Idempotent: the image
# tag is a hash of the sources, so nothing is rebuilt or restarted when nothing changed.
source "$(dirname "$0")/../../../bootstrap/lib.sh"
cd "$ROOT/services/app-factory"

hash=$(cat package.json package-lock.json Dockerfile tsconfig*.json $(find src -type f | sort) | shasum -a 256 | cut -c1-12)
image="lab/app-factory:$hash"
if ! docker exec "${CLUSTER}-control-plane" crictl inspecti "docker.io/$image" >/dev/null 2>&1; then
  log "building $image"
  docker build -q -t "$image" . >/dev/null
  kind load docker-image "$image" --name "$CLUSTER" >/dev/null
fi
sed -e "s|\${APP_FACTORY_IMAGE}|$image|g" -e "s|\${GITEA_URL}|$GITEA_URL|g" deploy/app-factory.yaml | k apply -f - >/dev/null
k -n services rollout status deploy/app-factory --timeout=120s >/dev/null
log "app-factory ready at http://localhost:30082/docs"
