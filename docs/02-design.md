# Design

Built and tested on 2026-12-17. This file describes the lab as built; where the build
differed from the first plan, see `06-build-log.md`.

Read `01-context-and-requirements.md` first. Reasons for each choice are in
`03-decisions.md` (D-numbers). Facts the design leans on that must be proven early
are in `04-build-plan.md`, phase 0 (V-numbers).

## 1. The whole thing in one picture

```
 host (macOS)                         kind cluster "lab-gitea" (one node)
 ───────────                          ─────────────────────────────────────────────────
 browser / curl                       ns services
   gitea.localtest.me:30080  ───────►   gitea            (git, API, Actions, registry)
   localhost:30082           ───────►   app-factory      (Hono API + docs)

                                      ns ci
                                        runner           (starts one pod per pipeline job;
                                                          rootless image builds)
                                      ns argocd
   localhost:30081           ───────►   argocd           (ApplicationSet "apps")

                                      ns app-<id>-uat    created by Argo CD per app
                                      ns app-<id>-prd    created by Argo CD per app
```

## 2. The flow

1. **Provision.** `POST /app {displayName}` on app-factory. It mints `app-<id>`,
   generates repo `apps/app-<id>` in Gitea from `platform/nextjs-template`, and starts
   the first pipeline run through the Gitea API. Generating a repo from a template does
   not start a run by itself.
2. **Namespaces.** The Argo CD ApplicationSet scans the `apps` org, finds the repo
   because it holds both values files, and creates two Applications within seconds
   (a Gitea webhook triggers the scan):
   `app-<id>-uat` and `app-<id>-prd`. Each creates its namespace. `newTag` is empty in
   both files, so the chart deploys no workload yet and both Applications are Healthy.
3. **Build.** A push to `main` that touches app code runs the pipeline. It computes
   the tag from the last commit that touched anything outside `k8s/`, builds the image
   without a Docker daemon, and pushes
   `gitea.localtest.me:30080/apps/app-<id>:<tag>`.
4. **UAT.** The same pipeline run commits `newTag: <tag>` to `values_uat.yaml`.
   Argo CD sees the commit and rolls the UAT namespace to that image.
5. **Promote.** `POST /app/{id}/promote` on app-factory commits the UAT tag to
   `values_prd.yaml`. Argo CD rolls the prod namespace to the same image. Nothing is
   rebuilt.

Rollback in either environment is a `git revert` of the values commit.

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
| App namespaces | `app-<id>-uat`, `app-<id>-prd` |
| Argo CD Applications | `app-<id>-uat`, `app-<id>-prd` in project `apps` |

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
| `platform` | `app-chart` | The shared Helm chart every app is deployed with. |
| `apps` | `app-<id>` | One per provisioned app. Only this org is scanned by Argo CD. |

Keeping the template in a different org from the apps stops Argo CD from treating the
template as an app (D6). Actions is switched off on both `platform` repos so that
seeding the template does not run its pipeline; generated repos still get Actions.

Accounts, each with the least it needs:

| Account | Used by | Access |
|---|---|---|
| `gitea_admin` | bootstrap script only | admin |
| `factory-bot` | app-factory | owner of `apps` (create repos, commit values), read on `platform` |
| `argocd-bot` | Argo CD | read on `apps` and `platform` (token scopes include `read:issue`, which Argo CD's scan needs) |
| `ci-bot` | pipeline, for the registry push only | write on packages in `apps`, nothing else |

`ci-bot` exists because the pipeline's built-in job token cannot push to the Gitea
container registry (checked against the Gitea 28 docs). Its token is an org-level
Actions secret on `apps`. Everything else in the pipeline uses the built-in job token.

The `apps` org is public inside the lab so that the node can pull images without a
pull secret in every namespace (D11).

## 5. The template repo

```
platform/nextjs-template
├── .gitea/
│   ├── template                  # which files get variable expansion on generate
│   └── workflows/build.yaml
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
  newTag: ""                # empty means "nothing built yet": no workload is deployed
```

Both fields are filled in by Gitea's template expansion (`${REPO_NAME}` and
`${REPO_DESCRIPTION}`), so provisioning needs no follow-up commit. app-factory passes
the display name as the repo description and restricts it to letters, digits, spaces
and `-_.`, so it cannot break the YAML.

The path `k8s/values/dev/` and the key name `newTag` are kept exactly as in the brief.
See Q1 and Q2 in `05-open-questions.md`.

### Pipeline (`.gitea/workflows/build.yaml`)

Triggers: push to `main` ignoring `k8s/**`, and manual dispatch. One run at a time per
repo.

All steps are plain shell; no marketplace actions are used.

1. Check out with full history (`git`, with the job token).
2. `TAG` = first 12 characters of `git log -1 --format=%H -- . ':(exclude)k8s'`.
   This is "the last app commit": a commit that only changes values never changes the tag.
3. If `apps/app-<id>:<TAG>` is already in the registry, skip the build. This makes
   re-runs safe.
4. Build and push with rootless BuildKit (D5), logging in to the registry as `ci-bot`.
   No Docker daemon, no privileged pod. Layers are cached in the registry under the tag
   `buildcache`, because each job starts in an empty pod.
5. Set `image.newTag: <TAG>` in `values_uat.yaml`, commit with `[skip ci]` in the
   message, rebase on `main` and push with the built-in job token
   (`permissions: contents: write`). Retry the rebase and push up to 3 times.

Four separate guards stop the pipeline from triggering itself on its own values
commit: pushes made with the job token do not start runs, the `k8s/**` path filter,
the `[skip ci]` marker, and the tag rule in step 2 (even if a run did start, it would
find the image already there and commit nothing).

## 6. The shared chart (`platform/app-chart`)

One chart, used by every app and both environments. It renders:

- Always: nothing but a small ConfigMap with the app's id, display name and env, so
  the Application has something to sync and report Healthy.
- When `image.newTag` is not empty: a Deployment (non-root, read-only root filesystem,
  resource requests and limits, readiness probe) and a Service.

Apps are opened with `make open APP=<id> ENV=uat|prd`, which port-forwards the Service.
ingress-nginx was retired in March 2026, so the lab does not install an ingress
controller just for this (Q6).

The image tag is also passed to the container as an env var so the home page can show
which build is running. That makes UAT versus prod visible in a browser.

## 7. Argo CD

Installed with the argo-cd Helm chart into namespace `argocd`.

- **Credentials.** One `repo-creds` Secret for the prefix
  `http://gitea.localtest.me:30080/` with `argocd-bot`'s token. It covers every current
  and future repo.
- **AppProject `apps`.** Sources: `apps/*` and `platform/app-chart` only.
  Destinations: namespaces matching `app-*` only. Cluster-scoped resources: `Namespace`
  only. An app can therefore never deploy into `services`, `argocd` or `kube-system`.
- **ApplicationSet `apps`.** A matrix of two generators:
  - SCM Provider (Gitea), org `apps`, `cloneProtocol: https`, keeping only repos where
    both values files exist on `main` (`pathsExist`). A webhook triggers the scan
    (see Speed below); a 5-minute re-scan is only a safety net (D8).
  - A list with one entry per environment:
    `{env: uat, chartRevision: main}` and `{env: prd, chartRevision: main}`.
    `chartRevision` is there so prod can later pin a chart tag while UAT tracks `main`.

  Each combination becomes an Application with two sources (D4):

  ```yaml
  sources:
    - repoURL: http://gitea.localtest.me:30080/platform/app-chart.git
      targetRevision: '{{ .chartRevision }}'
      path: .
      helm:
        valueFiles:
          - $values/k8s/values/dev/values_{{ .env }}.yaml
    - repoURL: '{{ .url }}'
      targetRevision: main
      ref: values
  destination:
    server: https://kubernetes.default.svc
    namespace: '{{ .repository }}-{{ .env }}'
  syncPolicy:
    automated: { prune: true, selfHeal: true }
    syncOptions: [CreateNamespace=true]
    managedNamespaceMetadata:
      labels:
        app-factory/app-id: '{{ .repository }}'
        app-factory/env: '{{ .env }}'
  ```

- **Speed.** Everything is driven by Gitea webhooks; nothing waits for a poll. Two
  org-level webhooks on `apps` cover the two events.
  - *Values commit to sync.* Push events go straight to Argo CD's own
    `/api/webhook`, so a new tag syncs within seconds. Argo CD has no Gitea handler by
    name; Gitea's webhook is expected to be accepted by the Gogs one (V6).
  - *New repo to Applications.* Argo CD cannot receive this one itself: the
    ApplicationSet controller's webhook has no Gitea parser and never refreshes SCM
    Provider generators. So "repository created" events go to app-factory
    (`POST /hooks/gitea`), which waits until both values files are readable in the new
    repo and then sets the `argocd.argoproj.io/application-set-refresh` annotation on
    the ApplicationSet. That makes the controller scan immediately. The webhook fires
    for any repo created in `apps`, not only those app-factory created.
  - Polling stays on as a backstop for a lost webhook: the ApplicationSet re-scans
    every 5 minutes and Argo CD keeps its default 3-minute repo poll.
- **Removal.** The ApplicationSet is set so that a repo disappearing from the scan
  does not delete the Applications or namespaces. Removing an app is a deliberate,
  separate act (Q5).

## 8. app-factory (the microservice)

TypeScript, Hono with `@hono/zod-openapi`, running on Node 24. The OpenAPI document is
generated from the same schemas that validate requests, served at `/openapi.json`, and
rendered as an interactive page at `/docs` (Scalar) where every endpoint can be called
from the browser.

It keeps no database. Gitea is the record of which apps exist (D9).

| Method and path | What it does |
|---|---|
| `POST /app` | Body `{displayName}`. Mints an ID, generates the repo from the template with the display name as its description, then dispatches the first pipeline run. Returns `201` with the id, repo URL, namespaces, the run URL and links. |
| `GET /app` | Lists apps: every repo in `apps`. |
| `GET /app/{id}` | One app: UAT tag, prod tag, whether they differ, latest pipeline run, and the sync and health state of both Argo CD Applications. |
| `POST /app/{id}/build` | Dispatches a pipeline run. Used to retry when the first run could not be started. |
| `POST /app/{id}/promote` | Body `{tag?}`. Commits the tag to `values_prd.yaml`. See below. |
| `POST /hooks/gitea` | Receives Gitea "repository created" webhooks and tells Argo CD to scan for new repos now. Checks the webhook's HMAC signature; not shown as callable in the docs page. |
| `GET /healthz` | Liveness and readiness. |

Promotion rules:

- With no `tag`, it promotes whatever `values_uat.yaml` holds right now.
- With a `tag`, it promotes that tag only if the image exists in the registry. A
  caller that wants to be sure they promote what they tested passes the tag they
  tested, because UAT may have moved on since (challenge C4).
- `409` if UAT has no tag yet, or if prod already has that tag.
- The commit goes through the Gitea contents API with the file's current SHA, so two
  promotions at once cannot overwrite each other.
- The response says what prod moved from and to.

Access it needs: a `factory-bot` Gitea token and the webhook secret (Secrets),
read-only access to Argo CD `Application` objects in namespace `argocd` for the status
endpoint, and permission to patch the one ApplicationSet named `apps`. The API itself has
no authentication in the lab (C8).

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
Makefile                  up, down, status, demo, and one target per phase
cluster/                  kind config, CoreDNS patch, containerd registry config
platform/
  gitea/                  Helm values
  runner/                 CI job image (Dockerfile) and runner manifests (namespace ci)
  argocd/                 Helm values, AppProject, ApplicationSet, repo-creds
bootstrap/                idempotent scripts: orgs, bots, tokens, seed repos, webhook
seed/
  nextjs-template/        pushed to platform/nextjs-template
  app-chart/              pushed to platform/app-chart
services/app-factory/     the Hono service and its manifests
test/                     end-to-end script that drives the whole flow
```

`make up` takes a machine with only Docker, kind, kubectl, helm and jq to a working lab.
`make down` deletes the `lab-gitea` cluster and nothing else.
