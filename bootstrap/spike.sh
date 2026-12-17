#!/usr/bin/env bash
# spike.sh NAME: generates apps/NAME from the template by hand (no app-factory).
source "$(dirname "$0")/lib.sh"
curl -sS --fail-with-body -X POST -H "Authorization: token $(cat "$LAB/token-factory-bot")" -H 'Content-Type: application/json' \
  "$GITEA_URL/api/v1/repos/platform/nextjs-template/generate" \
  -d "{\"owner\":\"apps\",\"name\":\"$1\",\"description\":\"${2:-Spike}\",\"git_content\":true}" | jq -c '{full_name}'
