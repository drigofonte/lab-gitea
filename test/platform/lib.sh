# Helpers shared by the lab-only platform tests. Source, do not run.
source "$(dirname "${BASH_SOURCE[0]}")/../../bootstrap/lib.sh"
set +e
API=http://localhost:30082

pass() { printf '\033[32m  ok\033[0m  %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m  %s\n' "$*" >&2; exit 1; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
now() { date +%s; }
wait_for() { # SECONDS NAME COMMAND...
  local limit=$1 name=$2 t0; shift 2; t0=$(now)
  until "$@" >/dev/null 2>&1; do
    [ $(( $(now) - t0 )) -ge "$limit" ] && fail "$name: not within ${limit}s"
    sleep 1
  done
  pass "$name ($(( $(now) - t0 ))s)"
}
create_app() { curl -sS -H 'Content-Type: application/json' -X POST "$API/app" -d "{\"displayName\":\"$1\"}" | jq -r .id; }
# Removes a test app: repo first, then its Applications, namespaces and images.
remove_app() {
  local id=$1 version
  gitea DELETE "/repos/apps/$id" >/dev/null 2>&1
  k -n argocd delete applications -l "app-factory/app-id=$id" --ignore-not-found >/dev/null 2>&1
  k delete namespace "$id-uat" "$id-prd" --ignore-not-found --wait=false >/dev/null 2>&1
  for version in $(gitea GET "/packages/apps?type=container&q=$id&limit=50" 2>/dev/null | jq -r --arg n "$id" '.[]? | select(.name==$n) | .version'); do
    gitea DELETE "/packages/apps/container/$id/$version" >/dev/null 2>&1
  done
}
# set_hooks true|false: switches every Gitea webhook of the lab on or off.
# The events are sent back with it: Gitea resets a hook to "push" only when a PATCH
# leaves them out.
set_hooks() {
  local org id events
  for org in apps platform; do
    for id in $(gitea GET "/orgs/$org/hooks" | jq -r '.[].id'); do
      events=$(gitea GET "/orgs/$org/hooks/$id" | jq -c .events)
      gitea PATCH "/orgs/$org/hooks/$id" "{\"active\":$1,\"events\":$events}" >/dev/null
    done
  done
}
# The events of every hook, to prove a test left them as it found them.
hooks_state() { local org; for org in apps platform; do gitea GET "/orgs/$org/hooks" | jq -c '.[] | [.id, .active, .events]'; done; }
info() { k -n "$1" get configmap app-info -o jsonpath="{.data.$2}" 2>/dev/null; }
info_is() { [ "$(info "$1" "$2")" = "$3" ]; }
metric() { curl -s "$API/metrics" | awk -v m="$1" '$1==m {print $2}'; }
