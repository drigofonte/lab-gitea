#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
cat <<TXT

  Gitea        $GITEA_URL            $ADMIN_USER / $(admin_pw)
  Argo CD      http://localhost:30081                    admin / $(cat "$LAB/argocd-admin-password" 2>/dev/null)
  App Factory  http://localhost:30082/docs

TXT
k get pods -n services -o wide --no-headers | awk '{printf "  services  %-40s %s\n", $1, $3}'
k get pods -n ci --no-headers 2>/dev/null | awk '{printf "  ci        %-40s %s\n", $1, $3}'
k get pods -n argocd --no-headers 2>/dev/null | awk '{printf "  argocd    %-40s %s\n", $1, $3}'
echo
k -n argocd get applications 2>/dev/null || true
