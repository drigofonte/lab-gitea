#!/usr/bin/env bash
# Proves the platform recovers from lost webhooks without waiting for Argo CD's own
# polling (which took about 5 minutes when measured).
#
# With every Gitea webhook switched off, a new app must still get its namespaces, and
# its first build must still reach UAT, within about two passes of app-factory's
# reconcile loop (60 s each). Lab-only: it switches the webhooks off for a few minutes.
source "$(dirname "$0")/lib.sh"
ID=""
HOOKS_BEFORE=$(hooks_state)
restore() {
  set_hooks true
  [ -n "$ID" ] && remove_app "$ID"
  [ "$(hooks_state)" = "$HOOKS_BEFORE" ] || { echo "WARNING: webhooks were not restored as found; run 'make seed'" >&2; exit 1; }
}
trap restore EXIT

step "Lost webhooks are healed by the reconcile loop"
missing_before=$(metric 'app_factory_reconcile_heals_total{kind="missing_applications"}')
stale_before=$(metric 'app_factory_reconcile_heals_total{kind="stale_application"}')
set_hooks false
pass "all webhooks switched off"

ID=$(create_app "Self heal $(date +%H%M%S)")
[[ "$ID" =~ ^app-[a-z0-9]{6}$ ]] || fail "could not create an app"
pass "created $ID"
sleep 10
k get namespace "$ID-uat" >/dev/null 2>&1 && fail "namespace appeared within 10s: the webhook is not really off"
pass "no namespace after 10s, so the webhook really is off"
wait_for 150 "namespaces exist anyway" k get namespace "$ID-uat" "$ID-prd"

uat_has_tag() { [ -n "$(curl -s "$API/app/$ID" | jq -r '.uat.tag // empty')" ]; }
wait_for 600 "the first build set a tag for UAT" uat_has_tag
tag=$(curl -s "$API/app/$ID" | jq -r .uat.tag)
# The pipeline's values commit raised no webhook. Argo CD must still pick it up.
wait_for 150 "UAT runs $tag anyway" info_is "$ID-uat" imageTag "$tag"

missing_after=$(metric 'app_factory_reconcile_heals_total{kind="missing_applications"}')
stale_after=$(metric 'app_factory_reconcile_heals_total{kind="stale_application"}')
[ "$missing_after" -gt "$missing_before" ] && pass "metrics count the missed 'repository created' webhook ($missing_before -> $missing_after)" \
  || fail "heal counter for missing applications did not move"
[ "$stale_after" -gt "$stale_before" ] && pass "metrics count the missed push webhook ($stale_before -> $stale_after)" \
  || fail "heal counter for stale applications did not move"
echo
