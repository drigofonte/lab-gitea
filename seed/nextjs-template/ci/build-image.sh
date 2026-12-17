#!/usr/bin/env bash
# Builds the Dockerfile in the repo root and pushes $IMAGE:$TAG.
# Uses rootless BuildKit: no Docker daemon and no privileged container.
# This script is the only place that knows which builder is used.
set -euo pipefail
: "${IMAGE:?}" "${TAG:?}" "${REGISTRY:?}" "${REGISTRY_USER:?}" "${REGISTRY_TOKEN:?}"

status=$(curl -s -o /dev/null -w '%{http_code}' -u "${REGISTRY_USER}:${REGISTRY_TOKEN}" \
  -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
  "http://${REGISTRY}/v2/${IMAGE#*/}/manifests/${TAG}")
if [ "$status" = 200 ]; then
  echo "${IMAGE}:${TAG} is already in the registry; nothing to build."
  exit 0
fi

mkdir -p "$HOME/.docker"
auth=$(printf '%s:%s' "$REGISTRY_USER" "$REGISTRY_TOKEN" | base64 | tr -d '\n')
printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$REGISTRY" "$auth" > "$HOME/.docker/config.json"

# Layers are cached in the registry under the tag `buildcache`, because every job
# runs in a fresh pod with nothing on disk.
cache="type=registry,ref=${IMAGE}:buildcache,registry.insecure=true"
buildctl-daemonless.sh build \
  --frontend dockerfile.v0 \
  --local context=. \
  --local dockerfile=. \
  --import-cache "$cache" \
  --export-cache "$cache,mode=max,image-manifest=true,oci-mediatypes=true" \
  --output "type=image,name=${IMAGE}:${TAG},push=true,registry.insecure=true"

echo "Pushed ${IMAGE}:${TAG}"
