#!/usr/bin/env bash
# End-to-end test of the App Factory flow:
#
#   create app -> namespaces with their baseline -> first build -> UAT
#   -> code change -> UAT moves -> promote -> prod runs the same image
#   -> code change -> UAT moves, prod stays -> promotion rules -> guard rails
#
# It needs nothing from this repo. Everything it talks to is set by environment
# variables, so it runs the same against the lab and from a CI pipeline:
#
#   APP_FACTORY_URL    app-factory base URL                 (required)
#   GITEA_URL          Gitea base URL                       (required)
#   GITEA_TOKEN        token of the test's Gitea user       (required)
#                      It pushes to app repos like a developer and removes the test's
#                      app afterwards. Scopes: write:repository, write:package.
#   GITEA_USER         that user's name; needed only for the registry check in step 6
#   APPS_ORG           Gitea org that holds app repos       (default: apps)
#   KUBE_CONTEXT       kubectl context                      (default: current context)
#   ARGOCD_NAMESPACE   namespace of Argo CD                 (default: argocd)
#   APP_URL_TEMPLATE   how to reach a deployed app over HTTP, with {id} and {env},
#                      e.g. https://{id}-{env}.apps.example.com
#                      Unset: pages are read with `kubectl exec` inside the app's pod.
#
#   E2E_JUNIT          write a JUnit XML report to this path
#   E2E_KEEP=1         leave the app in place afterwards    (default: remove it)
#   E2E_TIMEOUT_SCALE  multiply every wait limit            (default: 1)
#   E2E_LATENCY=0      do not fail on the "within seconds" limits that prove the
#                      webhooks work; wait up to 5 minutes for those steps instead
#   E2E_PRIVILEGED=0   skip step 7, which creates an Argo CD Application
#
# kubectl access needed: read namespaces, and in the app's namespaces read deployments,
# pods, quotas and network policies and (without APP_URL_TEMPLATE) exec into pods.
# Step 7 and the clean-up also write Applications in ARGOCD_NAMESPACE and delete the
# app's namespaces.
#
# Exit code 0 when every check passed, 1 otherwise. Tools: bash, curl, jq, kubectl.
set -uo pipefail

: "${APP_FACTORY_URL:?set APP_FACTORY_URL}" "${GITEA_URL:?set GITEA_URL}" "${GITEA_TOKEN:?set GITEA_TOKEN}"
API=${APP_FACTORY_URL%/}
GITEA=${GITEA_URL%/}
APPS_ORG=${APPS_ORG:-apps}
ARGOCD_NAMESPACE=${ARGOCD_NAMESPACE:-argocd}
SCALE=${E2E_TIMEOUT_SCALE:-1}
LATENCY=${E2E_LATENCY:-1}
PRIVILEGED=${E2E_PRIVILEGED:-1}
ID=""
SUITE=""
RESULTS=$(mktemp)
T_START=$(date +%s)
IN_ADO=${TF_BUILD:-}

# ---------------------------------------------------------------- plumbing
k() { if [ -n "${KUBE_CONTEXT:-}" ]; then kubectl --context "$KUBE_CONTEXT" "$@"; else kubectl "$@"; fi; }
api() { curl -sS -m 30 -H 'Content-Type: application/json' "$@"; }
gitea() { # gitea METHOD PATH [JSON]
  local method=$1 url_path=$2 body=${3:-}
  if [ -n "$body" ]; then
    curl -sS -m 30 -X "$method" -H "Authorization: token $GITEA_TOKEN" -H 'Content-Type: application/json' -d "$body" "$GITEA/api/v1$url_path"
  else
    curl -sS -m 30 -X "$method" -H "Authorization: token $GITEA_TOKEN" "$GITEA/api/v1$url_path"
  fi
}
now() { date +%s; }

step() {
  SUITE=$1
  if [ -n "$IN_ADO" ]; then echo "##[section]$1"; else printf '\n\033[1m%s\033[0m\n' "$1"; fi
}
record() { printf '%s\t%s\t%s\t%s\t%s\n' "$SUITE" "$1" "$2" "$3" "${4:-}" >> "$RESULTS"; } # name seconds status message
pass() { record "$1" "${2:-0}" pass; printf '\033[32m  ok\033[0m  %s%s\n' "$1" "${2:+ (${2}s)}"; }
skip() { record "$1" 0 skip "$2"; printf '\033[33mskip\033[0m  %s: %s\n' "$1" "$2"; }
fail() {
  record "$1" "${3:-0}" fail "${2:-}"
  if [ -n "$IN_ADO" ]; then echo "##vso[task.logissue type=error]$1${2:+: $2}"; fi
  printf '\033[31mFAIL\033[0m  %s%s\n' "$1" "${2:+: $2}" >&2
  diagnostics
  exit 1
}
# check NAME COMMAND...: passes if COMMAND succeeds.
check() { local name=$1; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
# wait_for SECONDS NAME COMMAND...: retries COMMAND every second until it succeeds.
wait_for() {
  local limit=$(( $1 * SCALE )) name=$2 t0; shift 2; t0=$(now)
  until "$@" >/dev/null 2>&1; do
    [ $(( $(now) - t0 )) -ge "$limit" ] && fail "$name" "not within ${limit}s" "$limit"
    sleep 1
  done
  pass "$name" $(( $(now) - t0 ))
}
# Like wait_for, for the limits that prove a webhook did the work. With E2E_LATENCY=0
# the step only has to happen eventually.
wait_fast() { local limit=$1; shift; [ "$LATENCY" = 1 ] || limit=300; wait_for "$limit" "$@"; }

# What to look at when a check fails.
diagnostics() {
  [ -n "$ID" ] || return 0
  {
    echo; echo "---- diagnostics for $ID ----"
    echo "# app-factory"; api "$API/app/$ID" | jq . 2>/dev/null
    echo "# Argo CD Applications"
    k -n "$ARGOCD_NAMESPACE" get applications -l "app-factory/app-id=$ID" \
      -o custom-columns='NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status,MESSAGE:.status.conditions[*].message' 2>&1
    for env in uat prd; do
      echo "# namespace $ID-$env"; k -n "$ID-$env" get deploy,pods -o wide 2>&1
      k -n "$ID-$env" get events --sort-by=.lastTimestamp 2>/dev/null | tail -8
    done
    echo "# latest pipeline run"
    local run job
    run=$(gitea GET "/repos/$APPS_ORG/$ID/actions/runs?limit=1" | jq -r '.workflow_runs[0].id // empty')
    if [ -n "$run" ]; then
      gitea GET "/repos/$APPS_ORG/$ID/actions/runs/$run/jobs" | jq -r '.jobs[] | "job \(.id) \(.name): \(.status) \(.conclusion)"'
      for job in $(gitea GET "/repos/$APPS_ORG/$ID/actions/runs/$run/jobs" | jq -r '.jobs[].id'); do
        gitea GET "/repos/$APPS_ORG/$ID/actions/jobs/$job/logs" | tail -25
      done
    fi
    echo "---- end of diagnostics ----"
  } >&2
}

junit() {
  [ -n "${E2E_JUNIT:-}" ] || return 0
  local esc='s/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g'
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    printf '<testsuite name="app-factory-e2e" tests="%s" failures="%s" skipped="%s" time="%s">\n' \
      "$(wc -l < "$RESULTS" | tr -d ' ')" "$(grep -c "	fail	" "$RESULTS")" "$(grep -c "	skip	" "$RESULTS")" "$(( $(now) - T_START ))"
    while IFS=$'\t' read -r suite name seconds status message; do
      printf '  <testcase classname="%s" name="%s" time="%s">' "$(sed "$esc" <<<"$suite")" "$(sed "$esc" <<<"$name")" "$seconds"
      case "$status" in
        fail) printf '<failure message="%s"/>' "$(sed "$esc" <<<"${message:-failed}")" ;;
        skip) printf '<skipped message="%s"/>' "$(sed "$esc" <<<"$message")" ;;
      esac
      echo '</testcase>'
    done < "$RESULTS"
    echo '</testsuite>'
  } > "$E2E_JUNIT"
}

# Removes everything the test made. The repo goes first, so Argo CD stops generating
# Applications for it; then the Applications (which leave their resources alone), then
# the namespaces and the images.
cleanup() {
  k -n "$ARGOCD_NAMESPACE" delete application e2e-escape --ignore-not-found >/dev/null 2>&1
  [ -n "$ID" ] || return 0
  if [ "${E2E_KEEP:-0}" = 1 ]; then echo; echo "E2E_KEEP=1: $ID is left in place."; return 0; fi
  echo; echo "Cleaning up $ID"
  gitea DELETE "/repos/$APPS_ORG/$ID" >/dev/null 2>&1
  k -n "$ARGOCD_NAMESPACE" delete applications -l "app-factory/app-id=$ID" --ignore-not-found >/dev/null 2>&1
  k delete namespace "$ID-uat" "$ID-prd" --ignore-not-found --wait=false >/dev/null 2>&1
  local version
  for version in $(gitea GET "/packages/$APPS_ORG?type=container&q=$ID&limit=50" 2>/dev/null | jq -r --arg n "$ID" '.[]? | select(.name==$n) | .version'); do
    gitea DELETE "/packages/$APPS_ORG/container/$ID/$version" >/dev/null 2>&1
  done
}
finish() { local code=$?; trap - EXIT; junit; cleanup; rm -f "$RESULTS"; exit "$code"; }
trap finish EXIT

# ---------------------------------------------------------------- what the test looks at
app_json() { api "$API/app/$ID"; }
field() { app_json | jq -r "$1"; }
uat_tag_is_not() { local t; t=$(field .uat.tag); [ -n "$t" ] && [ "$t" != null ] && [ "$t" != "$1" ]; }
runs() { gitea GET "/repos/$APPS_ORG/$ID/actions/runs" | jq -r .total_count; }
runs_is() { [ "$(runs)" = "$1" ]; }

# GET a path of the deployed app, over HTTP if APP_URL_TEMPLATE is set, else from inside the pod.
app_get() { # env path
  if [ -n "${APP_URL_TEMPLATE:-}" ]; then
    local url=${APP_URL_TEMPLATE//\{id\}/$ID}; url=${url//\{env\}/$1}
    curl -sS -m 10 "${url%/}$2"
  else
    k -n "$ID-$1" exec deploy/app -- wget -qO- "http://127.0.0.1:3000$2" 2>/dev/null
  fi
}
served_tag() { app_get "$1" /api/health | jq -r .tag; }
rolled_out() { k -n "$ID-$1" rollout status deploy/app --timeout=1s; }
serves() { [ "$(served_tag "$1")" = "$2" ] && rolled_out "$1"; }
page_says() { app_get "$1" / | grep -q "<p id=\"message\">$2<"; }
serves_page() { serves "$1" "$2" && page_says "$1" "$3"; }
no_workload() { [ "$(k -n "$ID-$1" get deploy -o name | wc -l | tr -d ' ')" = 0 ]; }
deploy_image() { k -n "$ID-$1" get deploy app -o jsonpath='{.spec.template.spec.containers[0].image}'; }
deploy_runs_digest() { case "$(deploy_image "$1")" in *"@$2") return 0 ;; *) return 1 ;; esac; }
# The digest the running container was actually started from, as the node reports it.
pod_runs_digest() { k -n "$ID-$1" get pods -l "app.kubernetes.io/name=$ID" -o jsonpath='{.items[*].status.containerStatuses[0].imageID}' | grep -q "$2"; }
healthy() { [ "$(k -n "$ARGOCD_NAMESPACE" get application "$1" -o jsonpath='{.status.health.status}')" = Healthy ]; }
both_healthy() { healthy "$ID-uat" && healthy "$ID-prd"; }
has() { [ -n "$(k -n "$1" get "$2" "$3" -o name 2>/dev/null)" ]; }
has_baseline() { has "$1" resourcequota baseline && has "$1" limitrange baseline && has "$1" networkpolicy default-deny && has "$1" rolebinding team; }
refuses_privileged_pods() { [ "$(k get namespace "$1" -o json | jq -r '.metadata.labels["pod-security.kubernetes.io/enforce"]')" = restricted ]; }
promotable() { [ "$(field .promotable)" = true ]; }
nothing_deployed_in() { ! has "$1" configmap app-info; }
promote_code() { curl -s -m 30 -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -X POST "$API/app/$ID/promote" -d "$1"; }
promote_gives() { [ "$(promote_code "$1")" = "$2" ]; }

# Changes the home page text, as a developer pushing to main would.
push_change() {
  local file_path=src/app/page.tsx file sha content
  file=$(gitea GET "/repos/$APPS_ORG/$ID/contents/$file_path")
  sha=$(jq -r .sha <<<"$file")
  content=$(jq -r .content <<<"$file" | base64 -d | sed "s|const MESSAGE = .*|const MESSAGE = \"$1\";|" | base64 | tr -d '\n')
  gitea PUT "/repos/$APPS_ORG/$ID/contents/$file_path" \
    "{\"sha\":\"$sha\",\"branch\":\"main\",\"message\":\"$1\",\"content\":\"$content\"}" | jq -e .commit.sha >/dev/null
}

# ==============================================================================
step "1. Create an app"
created=$(api -X POST "$API/app" -d "{\"displayName\":\"E2E $(date +%Y%m%d-%H%M%S)\"}")
ID=$(jq -r '.id // empty' <<<"$created" 2>/dev/null)
[[ "$ID" =~ ^app-[a-z0-9]{6}$ ]] || { ID=""; fail "POST /app returns an app id" "got: $created"; }
pass "POST /app returns an app id ($ID)"
[ "$(jq -r '.firstBuild.runId // empty' <<<"$created")" != "" ] || fail "the first build is started" "$(jq -r '.warning // "no run id"' <<<"$created")"
pass "the first build is started"
# Seconds, not minutes: this is the "repository created" webhook at work.
wait_fast 20 "namespaces $ID-uat and $ID-prd exist" k get namespace "$ID-uat" "$ID-prd"
for env in uat prd; do
  wait_for 60 "$env namespace has its quota, default limits, network policy and team access" has_baseline "$ID-$env"
done
check "namespaces refuse privileged pods" refuses_privileged_pods "$ID-prd"
wait_for 90 "both environments are healthy, with no workload yet" both_healthy
check "UAT has no workload before the first build" no_workload uat

step "2. The first build reaches UAT"
wait_for 600 "the pipeline sets a tag and digest for UAT" uat_tag_is_not ""
TAG1=$(field .uat.tag); DIGEST1=$(field .uat.digest)
case "$DIGEST1" in sha256:*) pass "UAT's values name the image by digest" ;; *) fail "UAT's values name the image by digest" "digest is '$DIGEST1'" ;; esac
wait_for 120 "UAT serves $TAG1 with the template's page" serves_page uat "$TAG1" "Hello from the template."
check "UAT's deployment is pinned to that digest" deploy_runs_digest uat "$DIGEST1"
check "the running UAT container was started from that digest" pod_runs_digest uat "$DIGEST1"
check "prod has no workload" no_workload prd
check "the pipeline's own commit started no second run" runs_is 1

step "3. A code change reaches UAT, and only UAT"
push_change "Second version" || fail "push a change to main"
pass "push a change to main"
wait_for 600 "the pipeline sets a new tag for UAT" uat_tag_is_not "$TAG1"
TAG2=$(field .uat.tag); DIGEST2=$(field .uat.digest)
[ "$DIGEST2" != "$DIGEST1" ] && pass "the new image has a new digest" || fail "the new image has a new digest"
# Seconds after the values commit: this is the push webhook at work.
wait_fast 20 "Argo CD applies the new image to UAT" deploy_runs_digest uat "$DIGEST2"
wait_for 120 "UAT serves $TAG2 with the changed page" serves_page uat "$TAG2" "Second version"
check "prod still has no workload" no_workload prd

step "4. Promote to prod"
promoted=$(api -X POST "$API/app/$ID/promote" -d "{\"tag\":\"$TAG2\"}")
[ "$(jq -r .to <<<"$promoted")" = "$TAG2" ] && [ "$(jq -r .digest <<<"$promoted")" = "$DIGEST2" ] \
  || fail "promote answers with the tag and digest UAT ran" "got: $promoted"
pass "promote answers with the tag and digest UAT ran"
wait_fast 20 "Argo CD applies the image to prod" deploy_runs_digest prd "$DIGEST2"
wait_for 120 "prod serves $TAG2 with the page UAT showed" serves_page prd "$TAG2" "Second version"
check "the running prod container was started from the digest UAT ran" pod_runs_digest prd "$DIGEST2"
check "the promotion started no pipeline run" runs_is 2

step "5. UAT moves on, prod stays"
push_change "Third version" || fail "push another change to main"
pass "push another change to main"
wait_for 600 "the pipeline sets a new tag for UAT" uat_tag_is_not "$TAG2"
TAG3=$(field .uat.tag)
wait_for 120 "UAT serves $TAG3 with the newest page" serves_page uat "$TAG3" "Third version"
check "prod still serves $TAG2 and its page" serves_page prd "$TAG2" "Second version"
check "the app reports there is something to promote" promotable

step "6. Promotion rules"
check "promoting what prod already runs is refused (409)" promote_gives "{\"tag\":\"$TAG2\"}" 409
check "promoting a tag UAT never ran is refused (404)" promote_gives '{"tag":"000000000000"}' 404
check "promoting a malformed tag is refused (400)" promote_gives '{"tag":"nope"}' 400
# Push another image over the first tag in the registry, as someone holding the shared
# registry credential could. A promotion of that tag must still give prod the image
# UAT tested, because prod is pinned to the digest recorded when UAT ran it.
if [ -n "${GITEA_USER:-}" ]; then
  accept='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
  manifest=$(mktemp)
  curl -sS -m 30 -u "$GITEA_USER:$GITEA_TOKEN" -H "Accept: $accept" "$GITEA/v2/$APPS_ORG/$ID/manifests/$TAG3" -o "$manifest"
  put=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -u "$GITEA_USER:$GITEA_TOKEN" -X PUT -H "Content-Type: $(jq -r .mediaType "$manifest")" \
    --data-binary @"$manifest" "$GITEA/v2/$APPS_ORG/$ID/manifests/$TAG1")
  now_digest=$(curl -sSI -m 30 -u "$GITEA_USER:$GITEA_TOKEN" -H "Accept: $accept" "$GITEA/v2/$APPS_ORG/$ID/manifests/$TAG1" | tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}')
  still_there=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' -u "$GITEA_USER:$GITEA_TOKEN" -H "Accept: $accept" "$GITEA/v2/$APPS_ORG/$ID/manifests/$DIGEST1")
  rm -f "$manifest"
  [ "$put" = 201 ] && [ "$now_digest" != "$DIGEST1" ] \
    && pass "tag $TAG1 in the registry now points at another image" \
    || fail "overwrite tag $TAG1 in the registry" "PUT answered $put, tag digest is $now_digest"
  # If this failed, pushing over a tag would stop prod from pulling its image on a new node.
  [ "$still_there" = 200 ] && pass "the original image can still be pulled by its digest" \
    || fail "the original image can still be pulled by its digest" "registry answered $still_there"
else
  skip "tag $TAG1 in the registry now points at another image" "GITEA_USER is not set"
fi
rolled_back=$(api -X POST "$API/app/$ID/promote" -d "{\"tag\":\"$TAG1\"}")
[ "$(jq -r .digest <<<"$rolled_back")" = "$DIGEST1" ] || fail "promoting an older tag gives the digest UAT ran it under" "got: $rolled_back"
pass "promoting an older tag gives the digest UAT ran it under"
wait_for 120 "prod serves $TAG1 with the original page, not the image pushed over the tag" serves_page prd "$TAG1" "Hello from the template."
check "the running prod container was started from the original digest" pod_runs_digest prd "$DIGEST1"
check "UAT still serves $TAG3" serves uat "$TAG3"

step "7. An app cannot deploy outside its own namespaces"
if [ "$PRIVILEGED" = 1 ]; then
  charts_repo=$(k -n "$ARGOCD_NAMESPACE" get application "$ID-uat" -o jsonpath='{.spec.sources[0].repoURL}')
  k apply -f - >/dev/null <<YAML
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata: { name: e2e-escape, namespace: $ARGOCD_NAMESPACE }
spec:
  project: apps
  source:
    repoURL: $charts_repo
    targetRevision: main
    path: app
    helm: { parameters: [{ name: app.id, value: escape }, { name: app.env, value: uat }] }
  destination: { server: https://kubernetes.default.svc, namespace: $ARGOCD_NAMESPACE }
  syncPolicy: { automated: {} }
YAML
  refused() { k -n "$ARGOCD_NAMESPACE" get application e2e-escape -o jsonpath='{.status.conditions[*].type}' | grep -q InvalidSpecError; }
  wait_for 30 "Argo CD refuses an app aimed at another namespace" refused
  check "nothing was deployed there" nothing_deployed_in "$ARGOCD_NAMESPACE"
  k -n "$ARGOCD_NAMESPACE" delete application e2e-escape >/dev/null 2>&1
else
  skip "Argo CD refuses an app aimed at another namespace" "E2E_PRIVILEGED=0"
fi

echo
printf '\033[1mAll %s checks passed for %s in %ss\033[0m\n' "$(grep -c "	pass	" "$RESULTS")" "$ID" "$(( $(now) - T_START ))"
