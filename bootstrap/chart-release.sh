#!/usr/bin/env bash
# Tags the current main of platform/charts as v<version>, where <version> is the
# `version` in the charts' Chart.yaml files. A released tag never moves.
#
# Prod environments run a released tag; UAT environments run main. So after a chart
# change has been tried in UAT: bump the version, `make seed`, `make chart-release`,
# then `make chart-promote` to move prod.
source "$(dirname "$0")/lib.sh"

version=$(sed -n 's/^version: *//p' "$ROOT/seed/charts/app/Chart.yaml")
tenant_version=$(sed -n 's/^version: *//p' "$ROOT/seed/charts/tenant/Chart.yaml")
[ "$version" = "$tenant_version" ] || { echo "app chart is $version but tenant chart is $tenant_version; keep them the same" >&2; exit 1; }
tag="v$version"

head=$(gitea GET /repos/platform/charts/branches/main | jq -r .commit.id)
existing=$(gitea GET "/repos/platform/charts/tags/$tag" 2>/dev/null | jq -r '.commit.sha // empty' || true)

if [ -z "$existing" ]; then
  gitea POST /repos/platform/charts/tags "{\"tag_name\":\"$tag\",\"target\":\"$head\",\"message\":\"Release $tag\"}" >/dev/null
  log "charts $tag released (${head:0:12})"
elif [ "$existing" = "$head" ]; then
  log "charts $tag is already released and matches main"
else
  # Not an error: this is the normal state while a chart change is being tried in UAT.
  log "charts main has changed since $tag: UAT environments have the change, prod does not."
  echo "    To release it: bump 'version' in both Chart.yaml files, then make seed chart-release chart-promote"
fi
