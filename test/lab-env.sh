# Settings for running test/e2e.sh against this lab. Source it; do not run it.
#   source test/lab-env.sh && test/e2e.sh
_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$_root/versions.env"
export APP_FACTORY_URL=http://localhost:30082
export GITEA_URL
export GITEA_USER=e2e-bot
export GITEA_TOKEN="$(cat "$_root/.lab/token-e2e-bot")"
export KUBE_CONTEXT="$KCTX"
unset _root
