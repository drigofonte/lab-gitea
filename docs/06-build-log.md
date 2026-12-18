# Build log

Two rounds: the first build on 2026-12-17 (this part), and "Second round, 2026-12-18"
further down. Statements in the first part describe the lab as it was then; where the
second round changed something, the second round holds. `02-design.md` is always the
current state.

Built on 2026-12-17 on the machine described in `01`. The lab was built in layers,
then deleted and rebuilt from nothing with `make up`, and `make demo` was run against
the rebuilt cluster.

## Result

- `make up` from no cluster: 3 min 5 s. A second `make up`: 12 s, nothing changed.
- `make demo`: all 31 checks pass; run twice on the rebuilt cluster (147 s and 204 s). See "Timings" in `07-carry-back.md`.
- app-factory: 48 unit tests pass.

## Phase 0 checks

The plan called for throwaway experiments first. In practice each check was made while
building the real thing, on a cluster that was later deleted and rebuilt clean.

| # | Result |
|---|---|
| V1 | **Pass.** Chart 12.7.0 (which ships Gitea 1.27.0, not 1.26.4 as researched) runs Gitea 28.4.0 with the image tag overridden, on SQLite. |
| V2 | **Pass.** The job token with `permissions: contents: write` pushes to `main`, and that push starts no run. `ci-bot` pushes images. Whether the job token really cannot push packages was not tried; the documented limit was taken as given. |
| V3 | **Pass.** `generate` expands `${REPO_NAME}`, `${REPO_DESCRIPTION}` and `${REPO_OWNER}`. Generated repos have Actions on even though the template has it off. No run starts. |
| V4 | **Pass.** The dispatch API starts a run on a fresh repo and returns the run id. |
| V5 | **Pass** for `paths-ignore`: a commit touching only `k8s/` made with a personal token started no run. `[skip ci]` is also in the commit message but was not tested on its own. |
| V6 | **Pass, after a fix.** A Gitea-type webhook is accepted by Argo CD's Gogs handler with `webhook.gogs.secret`. A values commit is applied in about 3 seconds. Pushes made with the job token do fire the webhook. Gitea 28 needed `[security] ALLOWED_HOST_LIST = private` (see "What differed"). |
| V7 | **Pass, after a fix.** One URL works from host, pods and node. kind needed a `containerdConfigPatches` entry after all. |
| V8 | **Pass.** Job pods work. Host mode was not needed. |
| V9 | **Pass.** Rootless BuildKit builds and pushes from an unprivileged job pod. Needed: `runAsUser: 1000`, `seccompProfile: Unconfined`, flag `--oci-worker-no-process-sandbox`. Not needed: `privileged`, added capabilities, host mounts. |
| V10 | **Pass, after a fix.** The SCM Provider generator with `pathsExist` finds repos; multi-source with `$values` syncs. The scan token needs the `read:issue` scope. |
| V11 | **Pass.** With `applicationsSync: create-update` and `preserveResourcesOnDeletion`, deleting a repo left its Applications and namespaces in place. |
| V12 | **Pass.** Setting the refresh annotation makes the ApplicationSet controller scan at once: namespaces exist 1 to 2 seconds after `POST /app`. The "repository created" webhook fires on generate, and the values files were readable when the receiver looked. |

## What differed from the plan

1. **The runner is deployed with plain manifests, not the `gitea-charts/actions` Helm
   chart.** The chart (0.1.4) is built around a Docker-in-Docker sidecar and ships
   runner 5.2.3; it has no switch for job-pod mode. `platform/runner/runner.yaml` is
   about 100 lines and follows the runner's own Kubernetes example.
2. **Runner and job pods are in a new namespace `ci`, not `services`.** The runner
   needs to create and delete Secrets where job pods run. In `services` that would
   reach Gitea's admin secret and app-factory's token.
3. **The pipeline uses no marketplace actions.** Checkout is four `git` commands. So
   the job image needs no Node, and builds do not depend on github.com.
4. **Layer cache in the registry.** Every job pod starts empty, so the first build took
   about 90 seconds and every build would have. With BuildKit's cache pushed to the
   registry under the tag `buildcache`, later builds take 10 to 15 seconds.
5. **Gitea 28 blocks webhooks to private addresses** with a new egress policy. The old
   `[webhook] ALLOWED_HOST_LIST` is ignored and `*` is rejected. The setting is now
   `[security] ALLOWED_HOST_LIST = private`.
6. **kind still needs `containerdConfigPatches`** for containerd to read
   `/etc/containerd/certs.d`; on this node image `config_path` is empty by default,
   contrary to the kind docs as researched. Both the CRI image plugin and the transfer
   plugin are set.
7. **Argo CD's Gitea scan needs `read:issue`** on its token, because it lists each
   repo's issue labels.
8. **Actions is switched off on the two `platform` repos.** Otherwise pushing the
   template to Gitea runs its pipeline.
9. **`factory-bot` also has `read:package`**, to check an image exists before promoting.
   (Removed in the second round: promotion no longer asks the registry.)
10. **`POST /app` body is `{displayName}` only**, and the list endpoint selects repos by
    the `app-xxxxxx` name pattern, not by topic.

`02-design.md` and `03-decisions.md` are updated to match.

## Not done or not verified

- **The polling backstop works but is slow.** With the Argo CD webhook switched off,
  a values commit was applied after 315 seconds, although the poll interval is set to
  180. Why it took longer than the setting was not investigated. A lost webhook
  therefore costs about 5 minutes, not 3. The ApplicationSet's own 5-minute re-scan
  (for new repos) was not tested with its webhook off.
- **C9 (one shared pipeline through a reusable workflow) was not tried.** (Done in
  the second round.)
- **C2 (branch protection against the pipeline's commit) was not tried.**
- **`make open`** opens a browser, so the test does not use it; the port-forward it
  relies on was checked by hand and served the app.
- The Gitea Helm release keeps a removed config section in its Secret across
  `helm upgrade` (seen once, with Helm 4). A clean install is not affected.
- Image pulls from the node work because `*.localtest.me` resolves through public DNS.
  The lab needs an internet connection for that, and for pulling base images.

---

# Second round, 2026-12-18

Five improvements were built on the running lab, then the cluster was deleted and
everything rebuilt and tested from nothing: digest pinning, a shared pipeline, chart
pinning for prod, recovery from lost webhooks, and a namespace baseline. The
end-to-end test was rewritten so it can run outside this repo (see `08-e2e-in-ado.md`).

## Result

All on a cluster rebuilt from nothing (`make down`, `make up`):

| Check | Result |
|---|---|
| `make up` from nothing | 5 min 45 s (3 min 5 s the day before; the difference is image pulls) |
| `make up` again | 14 s, nothing changed |
| `make test` (unit tests of the service) | 62 passed |
| `make e2e` | 42 checks passed, three runs: 218 s on the fresh cluster, then 117 s and 94 s with a warm build cache. Each removed its app afterwards (checked once by hand: repo, Applications, namespaces and images gone). |
| `make test-platform`, lost webhooks | passed twice. With all webhooks off: namespaces after 9 to 45 s, a values commit applied after 23 to 30 s. |
| `make test-platform`, chart pinning | passed twice. Chart change in UAT after 1 s; prod unchanged until the pin moved, then 1 s. |
| `make demo` | failed on its first run on the rebuilt cluster, because the lost-webhook test before it had damaged a webhook (finding 8 below). After the fix: platform tests, then `make e2e`, then `make demo`, all passed, namespaces created within 1 s. |

The service's metrics after those runs: 15 reconcile passes, 0 errors, 4 heals of each
kind, all of them caused by the tests.

## What was found on the way

1. **Gitea's registry deletes an image when its only tag is pushed over.** The new
   test pushes a different image over an existing tag and then asks the registry for
   the original by digest: 404. Digest pinning alone would have kept prod from running
   the wrong image but left it unable to pull the right one on a new node. The
   pipeline now also stores each image under its digest; with that, the original
   survives and the check passes.

2. **A shared pipeline across orgs works** (the check left open as C9): `uses:` a
   workflow in `platform/pipelines` from a repo in `apps`, with `secrets: inherit`.
   The job token is still the calling repo's, so the values commit works and starts
   no run. The pipelines repo can have Actions switched off. A run now shows two jobs,
   the caller and the called one; only the second has a log.

3. **A shared pipeline does not hide the registry secret.** A team can add its own
   jobs to its `build.yaml`, and those can read it. I had said the shared pipeline
   would fix that; it does not. Digest pinning is what limits the damage.

4. **The reconcile loop had a bug that unit tests missed.** Argo CD writes an app
   repo's URL without `.git`; Gitea's clone URL has it. The loop compared them as
   text, so it never saw a missed push. `test/platform/self-heal.sh` caught it: UAT
   only caught up through Argo CD's slow poll. Fixed, and the unit test fixture now
   uses the URLs as the cluster really has them.

5. **Network policy is enforced on kind.** Checked by hand: a pod in another
   namespace cannot reach an app's Service; an app's pod cannot reach the internet or
   Gitea; traffic inside the namespace works.

6. **The app chart's pods pass Pod Security `restricted` unchanged.**

7. **YAML anchors do not cross `---`** in a multi-document file, so the two
   ApplicationSets repeat their generators.

8. **Switching a Gitea webhook off and on through the API can change what it listens
   to.** A `PATCH` with only `active` reset the hook's events to `push`. My
   lost-webhook test did exactly that, so after it ran, the "repository created"
   webhook never fired again. Nothing visibly broke, because the reconcile loop covered
   for it; the end-to-end test's 20-second limit on namespace creation is what caught
   it, on the rebuilt cluster. The test now sends the events back and checks the
   webhooks are as it found them, and `make seed` repairs a webhook whose events or
   active flag have drifted. The lesson for the product is the pair: the loop hides a
   dead webhook, so the heal counter has to be watched.

## What changed in the layout

- `seed/app-chart` became `seed/charts/app`, next to the new `seed/charts/tenant`;
  the Gitea repo is `platform/charts`.
- New repo `platform/pipelines` (`seed/pipelines`). The template's `ci/` scripts are
  gone; their logic is in the shared pipeline.
- Values files gained `image.digest`.
- Argo CD has a second project and ApplicationSet (`tenants`). The `apps` project
  lost the right to create namespaces.
- app-factory: promotion takes the digest from the history of the UAT values file and
  no longer asks the registry; a reconcile loop and `/metrics` were added. Its Role
  gained `patch` on Applications. `factory-bot` no longer has `read:package`.
- New Gitea user `e2e-bot` for the test; a third webhook (`platform` pushes to Argo CD).
- `make e2e`, `make test-platform`, `make chart-release`, `make chart-promote`.

## Not done or not verified in this round

- **Nothing was run in Azure DevOps.** `test/azure-pipelines.example.yml` is an
  untested example.
- **The team role binding is created but not exercised**: the lab has no identity
  provider, so the group has no members.
- **Quota sizes are placeholders** and no app was pushed against them.
- **The reconcile loop was tested for app repos, not for a missed chart push.** That
  path is covered by a unit test only.
- **`make chart-promote` was not run end to end**; the test moves the pin the same
  way but through an override, so that `versions.env` is not edited by a test.
- **Apps follow the shared pipeline at `@main`**; a staged rollout through a moving
  tag was not built.
- Branch protection (C2) is still untested.
