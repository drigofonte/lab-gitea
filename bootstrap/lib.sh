# Shared helpers for bootstrap scripts. Source, do not run.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/versions.env"
LAB="$ROOT/.lab"
mkdir -p "$LAB"

k() { kubectl --context "$KCTX" "$@"; }
log() { printf '\033[1m==>\033[0m %s\n' "$*"; }

# secret_file NAME: prints the content of .lab/NAME, generating it once.
secret_file() {
  local f="$LAB/$1"
  [ -s "$f" ] || openssl rand -hex 16 > "$f"
  cat "$f"
}

ADMIN_USER=gitea_admin
admin_pw() { secret_file gitea-admin-password; }

# gitea METHOD PATH [JSON]: admin call. Prints the body; fails on HTTP >= 400.
gitea() {
  local method=$1 path=$2 body=${3:-}
  curl -sS --fail-with-body -u "$ADMIN_USER:$(admin_pw)" -X "$method" \
    -H 'Content-Type: application/json' ${body:+-d "$body"} "$GITEA_URL/api/v1$path"
}
# gitea_code METHOD PATH [JSON]: same, but prints only the HTTP status and never fails.
gitea_code() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -o /dev/null -w '%{http_code}' -u "$ADMIN_USER:$(admin_pw)" -X "$method" \
    -H 'Content-Type: application/json' ${body:+-d "$body"} "$GITEA_URL/api/v1$path"
}
