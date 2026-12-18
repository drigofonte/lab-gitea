# lab-gitea

A local lab that reproduces the App Factory flow with Gitea in place of Azure DevOps,
on a kind cluster:

1. `POST /app` creates a repo in Gitea from a Next.js template.
2. Argo CD notices the repo and creates the app's `-uat` and `-prd` namespaces, each
   with a baseline: quota, default limits, network policy, restricted pods.
3. A push to `main` is built in-cluster (rootless, no Docker daemon), pushed to Gitea's
   container registry and deployed to UAT, pinned to the image's digest.
4. `POST /app/{id}/promote` puts the image UAT ran in prod. Nothing is rebuilt.

Design, decisions and what was learned are in [`docs/`](docs/README.md). To take the
ideas to another repo, start with [`docs/00-handoff.md`](docs/00-handoff.md).

## Run it

Needs Docker, kind, kubectl, helm, jq and an internet connection.

```sh
make up             # 3 to 6 minutes; safe to run again
make demo           # end-to-end test of the whole flow; leaves its app to look at
make e2e            # the same test as CI runs it: cleans up, writes .lab/e2e-junit.xml
make test-platform  # lab-only: recovery from lost webhooks, chart pinning (2 to 5 minutes)
make test           # unit tests of the service
make down           # deletes the lab-gitea cluster and nothing else
```

`make up` prints the URLs and generated passwords; `make status` prints them again.

| What | Where |
|---|---|
| App Factory API docs | http://localhost:30082/docs |
| Gitea | http://gitea.localtest.me:30080 (user `gitea_admin`) |
| Argo CD | http://localhost:30081 (user `admin`) |

## Try it by hand

```sh
# create an app; note the id in the answer
curl -s -X POST localhost:30082/app -H 'Content-Type: application/json' -d '{"displayName":"Expenses"}' | jq

# watch the first build reach UAT (about 90 seconds)
curl -s localhost:30082/app/app-xxxxxx | jq

# open it
make open APP=app-xxxxxx ENV=uat

# change src/app/page.tsx in the repo through the Gitea UI, wait about 20 seconds, reload

# promote what UAT runs to prod, naming the tag you tested
curl -s -X POST localhost:30082/app/app-xxxxxx/promote -H 'Content-Type: application/json' -d '{"tag":"<tag>"}' | jq
make open APP=app-xxxxxx ENV=prd
```

## Layout

| Path | What it is |
|---|---|
| `cluster/` | kind config and the networking that gives Gitea one URL everywhere |
| `platform/gitea/` | Gitea Helm values |
| `platform/runner/` | CI job image and the Gitea runner (job pods, namespace `ci`) |
| `platform/argocd/` | Argo CD values, the `tenants` and `apps` projects and ApplicationSets |
| `bootstrap/` | Seeding Gitea: orgs, bot accounts, tokens, repos, webhooks; chart release and promotion |
| `seed/nextjs-template/` | Becomes `platform/nextjs-template`: the app, its Dockerfile, a 20-line pipeline caller |
| `seed/pipelines/` | Becomes `platform/pipelines`: the build pipeline every app runs |
| `seed/charts/` | Becomes `platform/charts`: `tenant/` (namespace and baseline) and `app/` |
| `services/app-factory/` | The Hono service: `npm test` runs its unit tests |
| `test/e2e.sh` | The end-to-end test. Standalone; see `docs/08-e2e-in-ado.md` |
| `test/platform/` | Lab-only tests that disturb the platform |
| `versions.env` | Every pinned version, and the charts revision each environment runs |

Generated secrets are in `.lab/`, which is git-ignored.

## Changing a chart

UAT environments follow the charts' `main`; prod runs a released tag.

```sh
# edit seed/charts/…, then:
make seed            # every app's UAT has the change within seconds
# when happy: bump `version` in both Chart.yaml files, then:
make seed chart-release chart-promote   # tags v<version>, moves prod, updates versions.env
```
