#!/usr/bin/env bash
# Seeds Gitea: orgs, bot accounts and tokens, the charts, pipelines and template repos, the CI
# secret, webhooks, and the runner registration token. Idempotent.
# See docs/02-design.md section 4.
source "$(dirname "$0")/lib.sh"

# ---------------------------------------------------------------- orgs
ensure_org() {
  if [ "$(gitea_code GET "/orgs/$1")" = 404 ]; then
    gitea POST /orgs "{\"username\":\"$1\",\"visibility\":\"public\"}" >/dev/null
    log "org $1 created"
  fi
}
ensure_org platform
ensure_org apps

# ---------------------------------------------------------------- users and tokens
# ensure_bot NAME SCOPES_JSON: creates the user and a token, saved in .lab/token-NAME.
ensure_bot() {
  local name=$1 scopes=$2 pw tokfile="$LAB/token-$1"
  pw=$(secret_file "password-$name")
  if [ "$(gitea_code GET "/users/$name")" = 404 ]; then
    gitea POST /admin/users "{\"username\":\"$name\",\"email\":\"$name@lab.local\",\"password\":\"$pw\",\"must_change_password\":false}" >/dev/null
    log "user $name created"
  fi
  # A token is kept only while it works and was made with the scopes asked for now.
  if [ -s "$tokfile" ] && [ "$(cat "$tokfile.scopes" 2>/dev/null)" = "$scopes" ] && [ "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: token $(cat "$tokfile")" "$GITEA_URL/api/v1/version")" = 200 ] \
     && curl -s -u "$name:$pw" "$GITEA_URL/api/v1/users/$name/tokens" | jq -e '.[] | select(.name=="lab")' >/dev/null; then
    return
  fi
  curl -s -o /dev/null -u "$name:$pw" -X DELETE "$GITEA_URL/api/v1/users/$name/tokens/lab" || true
  curl -sS --fail-with-body -u "$name:$pw" -H 'Content-Type: application/json' \
    -d "{\"name\":\"lab\",\"scopes\":$scopes}" "$GITEA_URL/api/v1/users/$name/tokens" | jq -r .sha1 > "$tokfile"
  printf '%s' "$scopes" > "$tokfile.scopes"
  log "token for $name created"
}
ensure_bot factory-bot '["write:repository","write:organization","read:user"]'
# read:issue because Argo CD's Gitea scan also lists each repo's issue labels.
ensure_bot argocd-bot  '["read:repository","read:organization","read:user","read:issue"]'
ensure_bot ci-bot      '["write:package","read:user"]'
# The identity the end-to-end test acts as: a developer who pushes to app repos, and
# the cleaner that removes the test's app afterwards.
ensure_bot e2e-bot     '["write:repository","write:package","read:organization","read:user"]'

# ---------------------------------------------------------------- teams
# ensure_team ORG NAME JSON_BODY MEMBER
ensure_team() {
  local org=$1 name=$2 body=$3 member=$4 id
  id=$(gitea GET "/orgs/$org/teams" | jq -r ".[] | select(.name==\"$name\") | .id")
  if [ -z "$id" ]; then
    id=$(gitea POST "/orgs/$org/teams" "$body" | jq -r .id)
    log "team $org/$name created"
  fi
  gitea PUT "/teams/$id/members/$member" >/dev/null
}
owners_id=$(gitea GET /orgs/apps/teams | jq -r '.[] | select(.name=="Owners") | .id')
gitea PUT "/teams/$owners_id/members/factory-bot" >/dev/null
gitea PUT "/teams/$owners_id/members/e2e-bot" >/dev/null
for org in apps platform; do
  ensure_team "$org" readers '{"name":"readers","permission":"read","includes_all_repositories":true,"units":["repo.code"]}' argocd-bot
done
ensure_team apps ci '{"name":"ci","includes_all_repositories":true,"units_map":{"repo.packages":"write","repo.code":"read"}}' ci-bot

# ---------------------------------------------------------------- CI secret
for kv in "REGISTRY_USER=ci-bot" "REGISTRY_TOKEN=$(cat "$LAB/token-ci-bot")"; do
  gitea PUT "/orgs/apps/actions/secrets/${kv%%=*}" "{\"data\":\"${kv#*=}\"}" >/dev/null
done

# ---------------------------------------------------------------- seed repos
# push_seed DIR REPO: publishes seed/DIR as platform/REPO. The commit is built with
# fixed dates so an unchanged seed produces the same commit and the push is a no-op.
push_seed() {
  local dir=$1 repo=$2 tmp
  tmp=$(mktemp -d)
  rsync -a --exclude node_modules --exclude .next --exclude next-env.d.ts "$ROOT/seed/$dir/" "$tmp/"
  (
    cd "$tmp"
    export GIT_AUTHOR_NAME=platform GIT_AUTHOR_EMAIL=platform@lab.local
    export GIT_COMMITTER_NAME=platform GIT_COMMITTER_EMAIL=platform@lab.local
    export GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z'
    git init -q -b main && git add -A && git commit -q -m "Seed from lab repo seed/$dir"
    local_sha=$(git rev-parse HEAD)
    remote_sha=$(gitea GET "/repos/platform/$repo/branches/main" 2>/dev/null | jq -r '.commit.id // empty' || true)
    if [ "$local_sha" != "$remote_sha" ]; then
      git push -q --force "http://$ADMIN_USER:$(admin_pw)@$GITEA_HOST/platform/$repo.git" main
      log "platform/$repo pushed ($local_sha)"
    fi
  )
  rm -rf "$tmp"
}
# The platform repos. None of them runs pipelines itself (generated app repos still
# get Actions enabled), and only the Next.js one is a template.
ensure_seed_repo() {
  if [ "$(gitea_code GET "/repos/platform/$1")" = 404 ]; then
    gitea POST /orgs/platform/repos "{\"name\":\"$1\",\"default_branch\":\"main\",\"private\":false}" >/dev/null
    log "repo platform/$1 created"
  fi
  gitea PATCH "/repos/platform/$1" "{\"has_actions\":false,\"template\":$2}" >/dev/null
}
for repo in charts pipelines; do
  ensure_seed_repo "$repo" false
  push_seed "$repo" "$repo"
done
ensure_seed_repo nextjs-template true
push_seed nextjs-template nextjs-template

# ---------------------------------------------------------------- webhooks (D8)
# ensure_hook ORG URL SECRET EVENTS_JSON
# Creates the hook, or puts its events and active flag back if they have drifted.
ensure_hook() {
  local org=$1 url=$2 secret=$3 events=$4 hook id
  hook=$(gitea GET "/orgs/$org/hooks" | jq -c --arg url "$url" '[.[] | select(.config.url==$url)][0] // empty')
  if [ -z "$hook" ]; then
    gitea POST "/orgs/$org/hooks" "{\"type\":\"gitea\",\"active\":true,\"events\":$events,\"config\":{\"url\":\"$url\",\"content_type\":\"json\",\"secret\":\"$secret\"}}" >/dev/null
    log "webhook $org -> $url created"
  elif ! jq -e --argjson events "$events" '.active and (.events | sort) == ($events | sort)' <<<"$hook" >/dev/null; then
    id=$(jq -r .id <<<"$hook")
    gitea PATCH "/orgs/$org/hooks/$id" "{\"active\":true,\"events\":$events}" >/dev/null
    log "webhook $org -> $url repaired (events or active flag had changed)"
  fi
}
argocd_hook=http://argocd-server.argocd.svc/api/webhook
# push to an app repo -> Argo CD syncs the changed values at once
ensure_hook apps "$argocd_hook" "$(secret_file webhook-secret-argocd)" '["push"]'
# push to the charts repo -> Argo CD picks up the chart change at once
ensure_hook platform "$argocd_hook" "$(secret_file webhook-secret-argocd)" '["push"]'
# repository created -> app-factory asks Argo CD to scan for new repos at once
ensure_hook apps "http://app-factory.services.svc/hooks/gitea" "$(secret_file webhook-secret-factory)" '["repository"]'

# ---------------------------------------------------------------- cluster secrets
k -n services create secret generic app-factory \
  --from-literal=GITEA_TOKEN="$(cat "$LAB/token-factory-bot")" \
  --from-literal=WEBHOOK_SECRET="$(secret_file webhook-secret-factory)" \
  --dry-run=client -o yaml | k apply -f - >/dev/null

reg=$(gitea POST /admin/actions/runners/registration-token | jq -r .token)
if ! k -n services get secret runner-registration >/dev/null 2>&1; then
  k -n services create secret generic runner-registration --from-literal=token="$reg" >/dev/null
fi
log "seed done"
