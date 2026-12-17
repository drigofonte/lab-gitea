#!/usr/bin/env bash
# Builds the CI job image, loads it into kind, and deploys the runner. Idempotent.
source "$(dirname "$0")/../../bootstrap/lib.sh"
cd "$ROOT/platform/runner"

if ! docker exec "${CLUSTER}-control-plane" crictl inspecti "docker.io/$CI_JOB_IMAGE" >/dev/null 2>&1; then
  log "building $CI_JOB_IMAGE"
  docker build -q --build-arg BUILDKIT_VERSION="$BUILDKIT_VERSION" -t "$CI_JOB_IMAGE" . >/dev/null
  kind load docker-image "$CI_JOB_IMAGE" --name "$CLUSTER" >/dev/null
fi

k create ns ci --dry-run=client -o yaml | k apply -f - >/dev/null
# The registration token lives in `services` (written by seed.sh); copy it to `ci`.
tok=$(k -n services get secret runner-registration -o jsonpath='{.data.token}' | base64 -d)
k -n ci create secret generic runner-registration --from-literal=token="$tok" --dry-run=client -o yaml | k apply -f - >/dev/null

# The manifest's ${...} placeholders are filled in here. A hash of the result is put
# on the pod so a config change restarts the runner and an unchanged one does not.
rendered=$(sed -e "s|\${RUNNER_VERSION}|$RUNNER_VERSION|g" -e "s|\${GITEA_URL}|$GITEA_URL|g" \
  -e "s|\${CI_JOB_IMAGE}|$CI_JOB_IMAGE|g" runner.yaml)
hash=$(printf '%s' "$rendered" | shasum -a 256 | cut -c1-16)
printf '%s' "$rendered" | sed -e "s|\${CONFIG_HASH}|$hash|" | k apply -f - >/dev/null
k -n ci rollout status deploy/runner --timeout=180s >/dev/null
log "runner ready"
