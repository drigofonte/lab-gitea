#!/usr/bin/env bash
# run-wait.sh REPO [dispatch]: optionally dispatches the build workflow of apps/REPO,
# then waits for its newest run to finish and prints the end of its log (the last job:
# with a shared pipeline the first job is the caller and has no log).
source "$(dirname "$0")/lib.sh"
repo=$1; T=$(cat "$LAB/token-factory-bot"); G=$GITEA_URL/api/v1
auth=(-H "Authorization: token $T")
if [ "${2:-}" = dispatch ]; then
  curl -sS "${auth[@]}" -H 'Content-Type: application/json' -X POST -d '{"ref":"main"}' \
    "$G/repos/apps/$repo/actions/workflows/build.yaml/dispatches" >/dev/null
  sleep 2
fi
for i in $(seq 1 90); do
  s=$(curl -s "${auth[@]}" "$G/repos/apps/$repo/actions/runs" | jq -r '.workflow_runs[0] | "\(.id) \(.status) \(.conclusion)"')
  case "$s" in *completed*) break ;; esac
  sleep 5
done
echo "run $s after ~$((i*5))s"
rid=${s%% *}
jid=$(curl -s "${auth[@]}" "$G/repos/apps/$repo/actions/runs/$rid/jobs" | jq -r '.jobs[-1].id')
curl -s "${auth[@]}" "$G/repos/apps/$repo/actions/jobs/$jid/logs" | cut -c30- | tail -"${TAIL:-25}"
