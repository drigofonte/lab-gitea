# Design

This file describes the lab as built and tested. It was first built on 2026-12-17 and
extended on 2026-12-18 with digest pinning, a shared pipeline, chart pinning for prod,
recovery from lost webhooks, and a namespace baseline. `06-build-log.md` records what
was verified and what differed from the plan.

Read `01-context-and-requirements.md` first. Reasons for each choice are in
`03-decisions.md` (D-numbers).

## 1. The whole thing in one picture

```
 host (macOS)                         kind cluster "lab-gitea" (one node)
 ───────────                          ─────────────────────────────────────────────────
 browser / curl                       ns services
   gitea.localtest.me:30080  ───────►   gitea            (git, API, Actions, registry)
   localhost:30082           ───────►   app-factory      (Hono API + docs, reconcile loop)

                                      ns ci
                                        runner           (starts one pod per pipeline job;
                                                          rootless image builds)
                                      ns argocd
   localhost:30081           ───────►   argocd           (ApplicationSets "tenants", "apps")

                                      ns app-<id>-uat    per app: created with its baseline
                                      ns app-<id>-prd    by Argo CD, then the app goes in
```

## 2. The flow

1. **Provision.** `POST /app {displayName}` on app-factory. It mints `app-<id>`,
   generates repo `apps/app-<id>` in Gitea from `platform/nextjs-template`, and starts
   the first pipeline run through the Gitea API. Generating a repo from a template does
   not start a run by itself.
2. **Namespaces.** A Gitea webhook makes Argo CD scan the `apps` org. For the new repo
   it creates four Applications within seconds: per environment, one for the namespace
   and its baseline (quota, default limits, network policy, team access) and one for
   the app. The app's Application cannot create a namespace, so it waits for the
   baseline. `newTag` is empty in both values files, so no workload is deployed yet and
   everything reports Healthy.
3. **Build.** A push to `main` that touches app code runs the shared pipeline. It
   computes the tag from the last commit that touched anything outside `k8s/`, builds
   the image without a Docker daemon, and pushes it to Gitea's registry under that tag
   and under its digest.
4. **UAT.** The same run commits the tag and the image's digest to `values_uat.yaml`.
   Argo CD sees the commit and rolls the UAT namespace to that exact image.
5. **Promote.** `POST /app/{id}/promote` on app-factory commits the tag and digest
   UAT ran to `values_prd.yaml`. Argo CD rolls prod to the same image. Nothing is
   rebuilt, and the registry is not asked what the tag means now.

Rollback in either environment is a `git revert` of the values commit, or for prod a
promotion of an older tag.

## 3. Names and addresses

One URL for Gitea is used by every client: the browser, pods, Argo CD, the runner and
containerd on the node (D3).

| Thing | Value |
|---|---|
| kind cluster | `lab-gitea` |
| Gitea URL (`ROOT_URL`) and registry host | `http://gitea.localtest.me:30080` / `gitea.localtest.me:30080` |
| Argo CD UI | `http://localhost:30081` |
| app-factory API and docs | `http://localhost:30082`, docs at `/docs` |
| App ID | `app-` + 6 characters from `a-z0-9`, for example `app-k3f9x2` |
| App repo | `apps/app-<id>` |
| App image | `gitea.localtest.me:30080/apps/app-<id>:<tag>` |
| Image tag | first 12 characters of the last commit that touched a path outside `k8s/` |
| Image digest | `sha256:…` of the pushed image; this is what environments run |
| App namespaces | `app-<id>-uat`, `app-<id>-prd` |
| Argo CD Applications | `app-<id>-<env>` in project `apps` (the app) and `app-<id>-<env>-tenant` in project `tenants` (its namespace) |

How the single URL resolves:

- **Host.** `*.localtest.me` is public DNS for 127.0.0.1. kind maps host
  `127.0.0.1:30080` to node port 30080, which is the Gitea Service's NodePort.
- **Pods.** A CoreDNS `rewrite` sends `gitea.localtest.me` to
  `gitea-http.services.svc.cluster.local`. The Service listens on port 30080 (target
  3000), so the port in the URL is the same.
- **Node (image pulls).** containerd resolves the name to 127.0.0.1 and reaches the
  NodePort on localhost. A `hosts.toml` for `gitea.localtest.me:30080` marks it as plain
  HTTP. If localhost NodePorts turn out not to work on the kind node, the fallback is a
  `hosts.toml` mirror entry pointing at the node IP (V7).

The host ports all bind to 127.0.0.1 only. Ports 80, 443 and 5001 are taken by another
cluster on this machine and are not used.

## 4. Gitea layout

| Org | Repo | Purpose |
|---|---|---|
| `platform` | `nextjs-template` | Template repo (marked as template in Gitea). |
| `platform` | `pipelines` | The pipeline every app runs. App repos call it; they do not copy it. |
| `platform` | `charts` | The two Helm charts the platform deploys per app: `tenant/` and `app/`. |
| `apps` | `app-<id>` | One per provisioned app. Only this org is scanned by Argo CD. |

Keeping the template in a different org from the apps stops Argo CD from treating the
template as an app (D6). Actions is switched off on the `platform` repos so that
seeding them runs nothing; generated repos still get Actions, and a repo with Actions
off can still be called as a shared pipeline.

Accounts, each with the least it needs:

| Account | Used by | Access |
|---|---|---|
| `gitea_admin` | bootstrap scripts only | admin |
| `factory-bot` | app-factory | owner of `apps` (create repos, commit values) |
| `argocd-bot` | Argo CD | read on `apps` and `platform` (token scopes include `read:issue`, which Argo CD's scan needs) |
| `ci-bot` | pipeline, for the registry push only | write on packages in `apps`, nothing else |
| `e2e-bot` | the end-to-end test | owner of `apps`: pushes like a developer, removes the test's app |

`ci-bot` exists because the pipeline's built-in job token cannot push to the Gitea
container registry. Its token is an org-level Actions secret on `apps`, so every app's
pipeline can read it (C5). Everything else in the pipeline uses the built-in job token.

The `apps` org is public inside the lab so that the node can pull images without a
pull secret in every namespace (D11).

Webhooks, all at org level:

| From | Event | To | Effect |
|---|---|---|---|
| `apps` | push | Argo CD `/api/webhook` | a values commit is applied in seconds |
| `platform` | push | Argo CD `/api/webhook` | a chart change is applied in seconds |
| `apps` | repository created | app-factory `/hooks/gitea` | Argo CD scans for the new repo at once |

## 5. The template repo

```
platform/nextjs-template
├── .gitea/
│   ├── template                  # which files get variable expansion on generate
│   └── workflows/build.yaml      # 20 lines: when to run, and a call to the shared pipeline
├── Dockerfile                    # multi-stage, Next.js "standalone" output, non-root
├── package.json, next.config.ts, src/…   # minimal Next.js app; home page shows the
│                                           # app id, display name, env and image tag
└── k8s/values/dev/
    ├── values_uat.yaml
    └── values_prd.yaml
```

Values file, the same shape for both environments:

```yaml
app:
  id: app-k3f9x2            # filled in when the repo is generated
  displayName: "Expenses"   # filled in when the repo is generated
  env: uat                  # or prd
image:
  repository: gitea.localtest.me:30080/apps/app-k3f9x2
  newTag: ""                # the commit the image was built from; empty = nothing deployed
  digest: ""                # the exact image; this is what the pod runs
```

`id` and `displayName` are filled in by Gitea's template expansion (`${REPO_NAME}` and
`${REPO_DESCRIPTION}`), so provisioning needs no follow-up commit. app-factory passes
the display name as the repo description and restricts it to letters, digits, spaces
and `-_.`, so it cannot break the YAML.

The path `k8s/values/dev/` and the key name `newTag` are kept exactly as in the brief.
See Q1 and Q2 in `05-open-questions.md`.

### The pipeline

The app repo's `build.yaml` holds only the triggers (push to `main` ignoring `k8s/**`,
and manual dispatch), a rule that one run at a time is allowed per repo, and:

```yaml
jobs:
  build:
    uses: platform/pipelines/.gitea/workflows/build-app.yaml@main
    secrets: inherit
```

The pipeline itself is `platform/pipelines/.gitea/workflows/build-app.yaml` (D14). A
change there reaches every app on its next run. All steps are plain shell; no
marketplace actions are used.

1. Check out with full history (`git`, with the job token).
2. `TAG` = first 12 characters of `git log -1 --format=%H -- . ':(exclude)k8s'`.
   This is "the last app commit": a commit that only changes values never changes the
   tag. If UAT's values already hold this tag with a digest, stop: nothing to do.
3. Build and push with rootless BuildKit (D5), logging in to the registry as `ci-bot`.
   No Docker daemon, no privileged pod. Layers are cached in the registry under the tag
   `buildcache`, because each job starts in an empty pod.
4. Take the image's digest from the build, check the registry holds that manifest
   under the tag, and store the same manifest under its digest as well. Gitea's
   registry keeps an image only while something names it; without this step, pushing
   another image over the tag would delete the one environments are pinned to (D13).
5. Set `image.newTag` and `image.digest` in `values_uat.yaml`, commit with `[skip ci]`
   in the message, and push with the built-in job token
   (`permissions: contents: write`). If the push is rejected, fetch `main`, apply the
   change again and push, up to 3 times.

Four separate guards stop the pipeline from triggering itself on its own values
commit: pushes made with the job token do not start runs, the `k8s/**` path filter,
the `[skip ci]` marker, and the early stop in step 2.

What the shared pipeline does not do: stop a team from editing their own `build.yaml`.
A team can still add jobs to it, and those jobs can read the org's registry secret (C5).

## 6. The charts (`platform/charts`)

Two charts in one repo, released together under one version.

**`tenant/`: the namespace and its baseline.** Deployed first, by the `tenants` project.

- The `Namespace` itself, labelled with the app id and environment, and with Pod
  Security set to `restricted`: pods that ask for root, host access or extra
  capabilities are refused.
- A `ResourceQuota` and a `LimitRange` (defaults for containers that set no requests
  or limits). Prod gets more room than UAT (`env/uat.yaml`, `env/prd.yaml`).
- Network policies: deny everything by default; allow DNS; allow traffic inside the
  namespace; allow ingress from namespaces carrying the label `app-factory/ingress`
  (for an ingress controller). Egress to the internet is off unless a value turns it on.
- A `RoleBinding` giving the group `<id>-team` the built-in `edit` role in UAT and
  `view` in prod. The lab has no identity provider, so the group has no members.

**`app/`: the app.** Deployed by the `apps` project from the app repo's values file.

- Always: a small ConfigMap with the app's id, display name, env, tag, digest and the
  chart version, so the Application has something to sync and report Healthy.
- When `image.newTag` is not empty: a Deployment (non-root, read-only root filesystem,
  resource requests and limits, readiness probe) and a Service. The container image is
  `repository@digest` when a digest is set, and `repository:newTag` only when it is not.

**Versions.** UAT environments follow the charts' `main`. Prod environments run a
released tag, `v<version>`; the pin is `CHARTS_REVISION_PRD` in `versions.env` (D15).
To change a chart: edit it under `seed/charts/`, `make seed` (UAT has it at once),
bump `version` in both `Chart.yaml` files, `make seed chart-release` (tags it), then
`make chart-promote` (moves the prod pin and writes it to `versions.env`).

Apps are opened with `make open APP=<id> ENV=uat|prd`, which port-forwards the Service.
ingress-nginx was retired in March 2026, so the lab does not install an ingress
controller just for this (Q6).

## 7. Argo CD

Installed with the argo-cd Helm chart into namespace `argocd`.

- **Credentials.** One `repo-creds` Secret for the prefix
  `http://gitea.localtest.me:30080/` with `argocd-bot`'s token. It covers every current
  and future repo.
- **Two projects**, so that what an app may deploy and what the platform deploys
  around it are separate permissions (D16).

  | Project | Sources | May create |
  |---|---|---|
  | `tenants` | `platform/charts` only | in `app-*` namespaces: the `Namespace`, quota, limit range, network policies, role bindings |
  | `apps` | `platform/charts` and `apps/*` | in `app-*` namespaces: anything except those baseline kinds; no cluster-scoped resources, not even a namespace |

- **Two ApplicationSets**, `tenants` and `apps`, over the same generators: a scan of
  the Gitea org `apps` (SCM Provider, `cloneProtocol: https`, repos where both values
  files exist on `main`) crossed with a list of environments,
  `{env: uat, chartsRevision: main}` and `{env: prd, chartsRevision: <released tag>}`.

  | ApplicationSet | Application | Source |
  |---|---|---|
  | `tenants` | `<id>-<env>-tenant` | `platform/charts`, path `tenant`, with `env/<env>.yaml` |
  | `apps` | `<id>-<env>` | `platform/charts`, path `app`, plus the app repo as `ref: values`, with `$values/k8s/values/dev/values_<env>.yaml` |

  Both sync automatically with prune and self-heal. The app's Application has no
  `CreateNamespace`; until the tenant Application has made the namespace its sync
  fails and is retried (5 s, doubling, up to 10 times). An app therefore never runs in
  a namespace without its baseline.

- **Speed.** Everything is driven by Gitea webhooks (section 4); nothing waits for a
  poll. Argo CD cannot receive "repository created" itself: the ApplicationSet
  controller's webhook has no Gitea parser. app-factory receives it, waits until both
  values files are readable, and sets the `application-set-refresh` annotation on both
  ApplicationSets, which makes the controller scan at once.
- **When a webhook is lost.** app-factory's reconcile loop (section 8) notices within
  about a minute. Behind that, Argo CD still polls: ApplicationSets every 5 minutes,
  repos every 3 (measured: about 5).
- **Removal.** The ApplicationSets keep Applications and namespaces when a repo
  disappears from the scan. Removing an app is a deliberate, separate act (Q5).

## 8. app-factory (the microservice)

TypeScript, Hono with `@hono/zod-openapi`, running on Node 24. The OpenAPI document is
generated from the same schemas that validate requests, served at `/openapi.json`, and
rendered as an interactive page at `/docs` (Scalar) where every endpoint can be called
from the browser.

It keeps no database. Gitea is the record of which apps exist (D9).

| Method and path | What it does |
|---|---|
| `POST /app` | Body `{displayName}`. Mints an ID, generates the repo from the template with the display name as its description, then dispatches the first pipeline run. Returns `201` with the id, repo URL, namespaces and the first run. If the run could not be started the answer has `firstBuild: null` and a `warning`. |
| `GET /app` | Lists apps: every repo in `apps` named like an app ID. |
| `GET /app/{id}` | One app: tag and digest per environment, whether there is something to promote, latest pipeline run, and the sync and health state of both Argo CD Applications. |
| `POST /app/{id}/build` | Dispatches a pipeline run. Used to retry when the first run could not be started. |
| `POST /app/{id}/promote` | Body `{tag?}`. Commits a tag and its digest to `values_prd.yaml`. See below. |
| `POST /hooks/gitea` | Receives Gitea "repository created" webhooks and tells Argo CD to scan for new repos now. Checks the webhook's HMAC signature; not in the docs page. |
| `GET /metrics` | Prometheus counters of the reconcile loop. |
| `GET /healthz` | Liveness and readiness. |

Promotion rules:

- With no `tag`, or with the tag UAT runs now, it promotes UAT's current tag and digest.
- With another `tag`, it promotes the image UAT ran under that tag. It finds the digest
  in the history of `values_uat.yaml` (newest 50 changes). A tag UAT never ran gets
  `404`. The registry is never asked what a tag means: a tag there can be pushed over,
  the history cannot (D13).
- A caller that wants to be sure they promote what they tested passes the tag they
  tested, because UAT may have moved on since (C4).
- `409` if UAT has no image yet, or if prod already runs that image.
- The commit goes through the Gitea contents API with the file's current SHA, so two
  promotions at once cannot overwrite each other.
- The response says what prod moved from and to, and the digest it now runs.

**Reconcile loop (D17).** Every 60 seconds it compares Gitea with Argo CD and does
what a lost webhook would have done:

- An app repo (with both values files) that has no Applications: ask Argo CD to scan.
- An Application that follows a branch and has not seen that branch's newest commit,
  for repos pushed to in the last 30 minutes: ask Argo CD to refresh that Application.

Anything younger than 20 seconds is left to the webhook. The loop keeps no state.
Normally it finds nothing to do; each time it has to act it logs a warning and
increments `app_factory_reconcile_heals_total`, which is the thing to alert on. Gitea
has no API that lists failed webhook deliveries, so this counter is the signal.

Access it needs: a `factory-bot` Gitea token and the webhook secret (Secrets); in
namespace `argocd`, read and patch on `Application` objects and patch on the two
ApplicationSets (both patches set one annotation). The API itself has no
authentication in the lab (C8).

It is built on the host, loaded into kind with `kind load docker-image`, and deployed
with a plain manifest set. It does not go through Gitea, so that the lab can be
bootstrapped without a chicken-and-egg step.

## 9. The runner

Gitea Runner 6 (the new name of `act_runner`), deployed from
`platform/runner/runner.yaml` into its own namespace, `ci`. There is no Docker daemon
anywhere in the lab.

- **Each job runs in its own unprivileged pod**, created by the runner through the
  Kubernetes API (runner label `lab:kubernetes://lab/ci-job:1`). Jobs are isolated
  from each other and leave nothing behind.
- **The runner's access** is limited to namespace `ci`: create, get, list and delete
  pods; exec and logs; create and delete secrets. That is why it is not in `services`,
  where those rights would reach Gitea's own secrets.
- **The job image** (`platform/runner/Dockerfile`) is rootless BuildKit plus bash,
  git, curl, jq and yq. It is built on the host and loaded into kind. It has no Node,
  because the pipeline uses no marketplace actions.
- **Job pods run as** uid 1000 with `seccompProfile: Unconfined`. That is all rootless
  BuildKit needed. They are not privileged and get no added capabilities.

The official Helm chart is not used: it is built around a Docker-in-Docker sidecar.

## 10. This repository

```
docs/                     plans, decisions, designs (this folder)
Makefile                  up, down, demo, e2e, test-platform, chart-release, chart-promote, …
versions.env              every pinned version, and the charts revision per environment
cluster/                  kind config, CoreDNS rewrite, containerd registry config
platform/
  gitea/                  Helm values
  runner/                 CI job image (Dockerfile) and runner manifests (namespace ci)
  argocd/                 Helm values, the two projects, the two ApplicationSets
bootstrap/                idempotent scripts: orgs, bots, tokens, seed repos, webhooks,
                          chart release and promotion
seed/
  nextjs-template/        pushed to platform/nextjs-template
  pipelines/              pushed to platform/pipelines
  charts/                 pushed to platform/charts (tenant/ and app/)
services/app-factory/     the Hono service, its unit tests and its manifests
test/
  e2e.sh                  end-to-end test; needs nothing from this repo (see 08)
  lab-env.sh              settings to run it against this lab
  platform/               lab-only tests: lost webhooks, chart pinning
  azure-pipelines.example.yml
```

`make up` takes a machine with only Docker, kind, kubectl, helm and jq to a working lab.
`make down` deletes the `lab-gitea` cluster and nothing else.
