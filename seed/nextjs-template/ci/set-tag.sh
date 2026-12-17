#!/usr/bin/env bash
# Sets image.newTag in k8s/values/dev/values_<env>.yaml to $TAG and pushes the commit.
# Argo CD then rolls that environment to the image.
set -euo pipefail
env_name=${1:?usage: set-tag.sh <env>}
: "${TAG:?}"
file="k8s/values/dev/values_${env_name}.yaml"

git config user.name "pipeline"
git config user.email "pipeline@lab.local"

for attempt in 1 2 3; do
  git fetch --quiet origin main
  git reset --quiet --hard origin/main
  if [ "$(yq '.image.newTag' "$file")" = "$TAG" ]; then
    echo "${env_name} is already on ${TAG}; nothing to commit."
    exit 0
  fi
  TAG="$TAG" yq -i '.image.newTag = strenv(TAG)' "$file"
  git commit --quiet -m "Deploy ${TAG} to ${env_name} [skip ci]" -- "$file"
  if git push --quiet origin main; then
    echo "${env_name} set to ${TAG}"
    exit 0
  fi
  echo "push rejected (attempt ${attempt}); retrying on the new main"
  sleep 2
done
echo "could not push the values change after 3 attempts" >&2
exit 1
