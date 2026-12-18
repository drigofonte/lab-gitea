#!/usr/bin/env bash
# Applies the two ApplicationSets with the chart revision of each environment filled
# in. The revisions come from versions.env; CHARTS_REVISION_UAT / CHARTS_REVISION_PRD
# in the environment override them (used by `make chart-promote` and the tests).
uat_override=${CHARTS_REVISION_UAT:-}; prd_override=${CHARTS_REVISION_PRD:-}
source "$(dirname "$0")/../../bootstrap/lib.sh"
uat=${uat_override:-$CHARTS_REVISION_UAT}; prd=${prd_override:-$CHARTS_REVISION_PRD}

sed -e "s|\${CHARTS_REVISION_UAT}|$uat|g" -e "s|\${CHARTS_REVISION_PRD}|$prd|g" \
  "$ROOT/platform/argocd/applicationset.yaml" | k apply -f - >/dev/null
log "charts revision: uat=$uat prd=$prd"
