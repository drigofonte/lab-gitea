#!/usr/bin/env bash
# Proves a chart change reaches UAT at once and prod only when it is released and the
# prod pin is moved.
#
# It pushes a version bump straight to platform/charts in Gitea, watches one app's two
# environments, releases and promotes it, and then puts everything back. Lab-only: for
# its duration every app's UAT runs the test version of the charts.
source "$(dirname "$0")/lib.sh"
TEST_VERSION=9.9.9
ID=""
restore() {
  echo; echo "Putting the charts back"
  "$ROOT/bootstrap/seed.sh" >/dev/null          # force-pushes the real charts to main
  gitea DELETE "/repos/platform/charts/tags/v$TEST_VERSION" >/dev/null 2>&1
  "$ROOT/platform/argocd/apply-applicationsets.sh" >/dev/null   # pins from versions.env
  [ -n "$ID" ] && remove_app "$ID"
}
trap restore EXIT

released=$(sed -n 's/^version: *//p' "$ROOT/seed/charts/app/Chart.yaml")
# Sets `version:` in one chart's Chart.yaml on main, as a platform engineer's push would.
bump() {
  local file_path=$1/Chart.yaml file sha content
  file=$(gitea GET "/repos/platform/charts/contents/$file_path")
  sha=$(jq -r .sha <<<"$file")
  content=$(jq -r .content <<<"$file" | base64 -d | sed "s/^version: .*/version: $TEST_VERSION/" | base64 | tr -d '\n')
  gitea PUT "/repos/platform/charts/contents/$file_path" \
    "{\"sha\":\"$sha\",\"branch\":\"main\",\"message\":\"Test: $1 chart $TEST_VERSION\",\"content\":\"$content\"}" >/dev/null
}

step "A chart change reaches UAT at once, prod only on promotion"
ID=$(create_app "Chart pin $(date +%H%M%S)")
[[ "$ID" =~ ^app-[a-z0-9]{6}$ ]] || fail "could not create an app"
wait_for 60 "created $ID; both environments run charts $released" \
  eval "info_is $ID-uat chartVersion $released && info_is $ID-prd chartVersion $released"

bump app; bump tenant
pass "pushed charts $TEST_VERSION to main"
wait_for 30 "UAT runs charts $TEST_VERSION" info_is "$ID-uat" chartVersion "$TEST_VERSION"
sleep 20
info_is "$ID-prd" chartVersion "$released" && pass "prod still runs charts $released 20s later" \
  || fail "prod moved to $(info "$ID-prd" chartVersion) without a release"

head=$(gitea GET /repos/platform/charts/branches/main | jq -r .commit.id)
gitea POST /repos/platform/charts/tags "{\"tag_name\":\"v$TEST_VERSION\",\"target\":\"$head\"}" >/dev/null
info_is "$ID-prd" chartVersion "$released" && pass "releasing v$TEST_VERSION alone does not move prod" || fail "prod moved on release"

CHARTS_REVISION_PRD="v$TEST_VERSION" "$ROOT/platform/argocd/apply-applicationsets.sh" >/dev/null
pass "prod pin moved to v$TEST_VERSION"
wait_for 60 "prod runs charts $TEST_VERSION" info_is "$ID-prd" chartVersion "$TEST_VERSION"
