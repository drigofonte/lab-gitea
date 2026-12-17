#!/usr/bin/env bash
# End-to-end test of the whole flow, against the running lab:
#   create app -> namespaces -> first build -> UAT -> code change -> UAT moves
#   -> promote -> prod -> code change -> UAT moves, prod stays -> promote rules.
# Takes about 10 minutes (three in-cluster image builds). Fails on the first broken step.
source "$(dirname "$0")/../bootstrap/lib.sh"
API=${API:-http://localhost:30082}
T_START=$(date +%s)

pass() { printf '\033[32m  ok\033[0m  %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m  %s\n' "$*" >&2; exit 1; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
now() { date +%s; }

# wait_for SECONDS DESCRIPTION COMMAND...: retries COMMAND every second; prints how long it took.
wait_for() {
  local limit=$1 what=$2 t0; shift 2; t0=$(now)
  until "$@" >/dev/null 2>&1; do
    [ $(( $(now) - t0 )) -ge "$limit" ] && fail "$what: not within ${limit}s"
    sleep 1
  done
  pass "$what ($(( $(now) - t0 ))s)"
}
api() { curl -sS -H 'Content-Type: application/json' "$@"; }
tag_of() { api "$API/app/$ID" | jq -r ".$1.tag"; }
# What the running pod in an environment reports as its tag.
served_tag() { k -n "$ID-$1" exec deploy/app -- wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null | jq -r .tag; }
serves() { [ "$(served_tag "$1")" = "$2" ] && k -n "$ID-$1" rollout status deploy/app --timeout=1s; }
# What the home page of an environment says. Proves the image holds the pushed code,
# not just that the tag changed.
page_says() { k -n "$ID-$1" exec deploy/app -- wget -qO- http://127.0.0.1:3000/ 2>/dev/null | grep -q "<p id=\"message\">$2<"; }
uat_tag_is_not() { local t; t=$(tag_of uat); [ -n "$t" ] && [ "$t" != "$1" ]; }
no_workload() { [ "$(k -n "$ID-$1" get deploy -o name | wc -l | tr -d ' ')" = 0 ]; }
deploy_image_tag() { k -n "$ID-$1" get deploy app -o jsonpath='{.spec.template.spec.containers[0].image}' | sed 's/.*://'; }
deploy_has_tag() { [ "$(deploy_image_tag "$1")" = "$2" ]; }
runs() { curl -s -H "Authorization: token $(cat "$LAB/token-factory-bot")" "$GITEA_URL/api/v1/repos/apps/$ID/actions/runs" | jq -r .total_count; }

# Changes the home page text, as a developer pushing to main would.
push_change() {
  local path=src/app/page.tsx file sha content
  file=$(gitea GET "/repos/apps/$ID/contents/$path")
  sha=$(jq -r .sha <<<"$file")
  content=$(jq -r .content <<<"$file" | base64 -d | sed "s|const MESSAGE = .*|const MESSAGE = \"$1\";|" | base64 | tr -d '\n')
  gitea PUT "/repos/apps/$ID/contents/$path" "{\"sha\":\"$sha\",\"branch\":\"main\",\"message\":\"$1\",\"content\":\"$content\"}" >/dev/null
}

# ------------------------------------------------------------------------------
step "1. Create an app"
created=$(api -X POST "$API/app" -d "{\"displayName\":\"E2E $(date +%H%M%S)\"}")
ID=$(jq -r .id <<<"$created")
[[ "$ID" =~ ^app-[a-z0-9]{6}$ ]] || fail "POST /app did not return an id: $created"
[ "$(jq -r .firstBuild.runId <<<"$created")" != null ] || fail "first build was not started: $created"
pass "created $ID, first build started"
# 20s proves the webhook path: the backstop poll is 5 minutes.
wait_for 20 "namespaces $ID-uat and $ID-prd exist" k get ns "$ID-uat" "$ID-prd"
wait_for 30 "both environments healthy with no workload yet" bash -c "
  [ \"\$(kubectl --context $KCTX -n argocd get app $ID-uat -o jsonpath='{.status.health.status}')\" = Healthy ] &&
  [ \"\$(kubectl --context $KCTX -n argocd get app $ID-prd -o jsonpath='{.status.health.status}')\" = Healthy ]"

step "2. First build reaches UAT"
wait_for 600 "pipeline set a tag for UAT" uat_tag_is_not ""
TAG1=$(tag_of uat)
wait_for 90 "UAT serves $TAG1" serves uat "$TAG1"
page_says uat "Hello from the template." && pass "UAT page shows the template text" || fail "UAT page has unexpected content"
no_workload prd && pass "prod has no workload" || fail "prod has a workload before any promotion"
[ "$(runs)" = 1 ] && pass "the pipeline's own commit started no second run" || fail "expected 1 pipeline run, found $(runs)"

step "3. A code change reaches UAT, and only UAT"
push_change "Second version"
wait_for 600 "pipeline set a new tag for UAT" uat_tag_is_not "$TAG1"
TAG2=$(tag_of uat)
# The deployment must change within seconds of the values commit: that is the webhook.
wait_for 15 "Argo CD applied $TAG2 to UAT" deploy_has_tag uat "$TAG2"
wait_for 90 "UAT serves $TAG2" serves uat "$TAG2"
page_says uat "Second version" && pass "UAT page shows the pushed change" || fail "UAT page does not show the change"
no_workload prd && pass "prod still has no workload" || fail "prod changed without a promotion"

step "4. Promote to prod"
promoted=$(api -X POST "$API/app/$ID/promote" -d '{}')
[ "$(jq -r .to <<<"$promoted")" = "$TAG2" ] || fail "promote did not return $TAG2: $promoted"
pass "promote committed $TAG2"
wait_for 15 "Argo CD applied $TAG2 to prod" deploy_has_tag prd "$TAG2"
wait_for 90 "prod serves $TAG2, the image UAT tested" serves prd "$TAG2"
page_says prd "Second version" && pass "prod page shows the same content UAT did" || fail "prod page content differs"
[ "$(runs)" = 2 ] && pass "promotion started no pipeline run" || fail "expected 2 pipeline runs, found $(runs)"

step "5. UAT moves on, prod stays"
push_change "Third version"
wait_for 600 "pipeline set a new tag for UAT" uat_tag_is_not "$TAG2"
TAG3=$(tag_of uat)
wait_for 90 "UAT serves $TAG3" serves uat "$TAG3"
page_says uat "Third version" && pass "UAT page shows the newest change" || fail "UAT page does not show the change"
[ "$(served_tag prd)" = "$TAG2" ] && page_says prd "Second version" && pass "prod still serves $TAG2 and its content" || fail "prod moved to $(served_tag prd)"
[ "$(api "$API/app/$ID" | jq -r .promotable)" = true ] && pass "app reports promotable" || fail "app should be promotable"

step "6. Promotion rules"
code() { curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -X POST "$API/app/$ID/promote" -d "$1"; }
[ "$(code "{\"tag\":\"$TAG2\"}")" = 409 ] && pass "promoting what prod already runs: 409" || fail "expected 409"
[ "$(code '{"tag":"000000000000"}')" = 404 ] && pass "promoting a tag with no image: 404" || fail "expected 404"
[ "$(code '{"tag":"nope"}')" = 400 ] && pass "promoting a malformed tag: 400" || fail "expected 400"
[ "$(code "{\"tag\":\"$TAG1\"}")" = 200 ] && pass "promoting an older tag explicitly (rollback): 200" || fail "expected 200"
wait_for 90 "prod serves $TAG1" serves prd "$TAG1"
[ "$(served_tag uat)" = "$TAG3" ] && pass "UAT still serves $TAG3" || fail "UAT changed"

step "7. An app cannot deploy outside its own namespaces"
k apply -f - >/dev/null <<YAML
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata: { name: e2e-escape, namespace: argocd }
spec:
  project: apps
  source:
    repoURL: $GITEA_URL/platform/app-chart.git
    targetRevision: main
    path: .
    helm: { parameters: [{ name: app.id, value: escape }, { name: app.env, value: uat }] }
  destination: { server: https://kubernetes.default.svc, namespace: services }
  syncPolicy: { automated: {} }
YAML
rejected() { k -n argocd get app e2e-escape -o jsonpath='{.status.conditions[*].type}' | grep -q InvalidSpecError; }
wait_for 30 "Argo CD refuses an app aimed at namespace services" rejected
k -n services get cm app-info >/dev/null 2>&1 && fail "something was deployed into services"
k -n argocd delete app e2e-escape >/dev/null
pass "nothing was deployed into services"

step "All passed for $ID in $(( $(now) - T_START ))s"
