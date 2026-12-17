# Build log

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
10. **`POST /app` body is `{displayName}` only**, and the list endpoint selects repos by
    the `app-xxxxxx` name pattern, not by topic.

`02-design.md` and `03-decisions.md` are updated to match.

## Not done or not verified

- **The polling backstop works but is slow.** With the Argo CD webhook switched off,
  a values commit was applied after 315 seconds, although the poll interval is set to
  180. Why it took longer than the setting was not investigated. A lost webhook
  therefore costs about 5 minutes, not 3. The ApplicationSet's own 5-minute re-scan
  (for new repos) was not tested with its webhook off.
- **C9 (one shared pipeline through a reusable workflow) was not tried.**
- **C2 (branch protection against the pipeline's commit) was not tried.**
- **`make open`** opens a browser, so the test does not use it; the port-forward it
  relies on was checked by hand and served the app.
- The Gitea Helm release keeps a removed config section in its Secret across
  `helm upgrade` (seen once, with Helm 4). A clean install is not affected.
- Image pulls from the node work because `*.localtest.me` resolves through public DNS.
  The lab needs an internet connection for that, and for pulling base images.
