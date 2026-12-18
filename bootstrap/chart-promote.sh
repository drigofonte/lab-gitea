#!/usr/bin/env bash
# Moves prod to the charts release that matches the version in the Chart.yaml files.
# The pin is written to versions.env (so it is in git) and applied to Argo CD.
source "$(dirname "$0")/lib.sh"
tag="v$(sed -n 's/^version: *//p' "$ROOT/seed/charts/app/Chart.yaml")"

[ "$(gitea_code GET "/repos/platform/charts/tags/$tag")" = 200 ] || {
  echo "charts $tag is not released yet; run: make chart-release" >&2; exit 1; }
if [ "$CHARTS_REVISION_PRD" = "$tag" ]; then
  log "prod already runs charts $tag"
else
  sed -i.bak "s|^CHARTS_REVISION_PRD=.*|CHARTS_REVISION_PRD=$tag|" "$ROOT/versions.env" && rm -f "$ROOT/versions.env.bak"
  log "prod pin moved from $CHARTS_REVISION_PRD to $tag in versions.env (commit this change)"
fi
CHARTS_REVISION_PRD=$tag "$ROOT/platform/argocd/apply-applicationsets.sh"
