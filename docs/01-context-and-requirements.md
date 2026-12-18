# Context and requirements

Status: agreed with Rodrigo on 2026-12-17. Changes to this file need his sign-off.

The table below is the requirements as agreed that day and is kept unchanged. Three
were refined by his decisions on 2026-12-18 (`03-decisions.md`, D13 to D16):

- R6: the pipeline now lives in a shared repo, `platform/pipelines`; the template repo
  only calls it (D14).
- R10: promotion copies the UAT tag and its image digest, not the tag alone (D13).
- R11: the platform repo now holds two charts, `app` and `tenant` (D16), and prod runs
  a released version of them (D15).

## Why this lab exists

The App Factory today runs on OpenShift + Argo CD, with Azure DevOps (ADO) repos and
pipelines. The flow is:

1. App provisioning creates a new repo.
2. Argo CD provisions the app's namespaces.
3. Pushes to `main` are built and automatically deployed to UAT.
4. Once users are happy with what they tested, the same image is promoted to prod.

Gitea is going to replace ADO so that the whole process runs in-cluster: more control
over the environment, shorter network paths, and fewer permission concerns.

This lab proves that flow end to end on a laptop with Gitea in place of ADO. It is not
production-ready, but every design choice should be one that can be carried back into
the product. Where the lab takes a shortcut that would not survive on OpenShift, the
shortcut is written down in `03-decisions.md` with what replaces it.

## Requirements

| # | Requirement | Source |
|---|---|---|
| R1 | Everything runs locally on kind. | brief |
| R2 | A namespace called `services` holds Gitea and the provisioning microservice. | brief |
| R3 | Gitea is deployed in `services`, with Actions and the container registry enabled. | brief |
| R4 | A Hono microservice in `services` exposes `POST /app`, which creates a new repo from a Next.js template repo in Gitea. It has API docs that make it easy to call and test. | brief |
| R5 | `POST /app` takes a human display name. The service mints a unique app ID, which is used for the repo name, image name and namespaces. | answer, 2026-12-17 |
| R6 | A template repo holds a Next.js app and a Gitea Actions pipeline that builds the app into a container image and pushes it to the Gitea container registry. The image tag is the last *app* commit. | brief |
| R7 | Argo CD picks up new repos in Gitea and, from `k8s/values/dev/values_uat.yaml` and `k8s/values/dev/values_prd.yaml`, creates the app's namespaces. | brief |
| R8 | Argo CD reacts to changes of `newTag` in `values_uat.yaml` and `values_prd.yaml` and applies that image to the matching namespace. | brief |
| R9 | A push to `main` is built and applied to UAT with no human step: the pipeline commits the new tag to `values_uat.yaml`. | brief + answer |
| R10 | Promotion to prod reuses the image already tested in UAT. The microservice exposes an endpoint that copies the UAT `newTag` into `values_prd.yaml` with a direct commit. | answer, 2026-12-17 |
| R11 | The Helm chart is a single shared platform chart held in a platform repo in Gitea. App repos hold only values files. | answer, 2026-12-17 |
| R12 | Image builds are rootless and daemonless: no privileged pod and no Docker daemon. | answer, 2026-12-17 |
| R13 | Plans, decisions and designs live in `/docs`. | brief |
| R14 | Argo CD reacts to Gitea webhooks, both for new repos and for values changes. Nothing in the normal flow waits for a poll. | Rodrigo, 2026-12-17 |

## Out of scope

- High availability, backups, upgrades, real TLS certificates and SSO.
- Multi-cluster delivery. UAT and prod are namespaces in the same kind cluster.
- Migrating existing ADO repos or pipelines.
- A UI for the App Factory. The API docs page is the UI.
- Deleting or renaming apps, beyond a note on how it would work.

## Environment the lab is built on

Checked on the build machine on 2026-12-17:

- macOS on Apple Silicon (arm64), Docker Desktop 29.2 with 16 CPUs and about 16 GB of memory.
- kind 0.33, kubectl 1.35, Helm 4.2, Node 24, Bun 1.3, jq. The `argocd` and `yq` CLIs are not installed.
- Another kind cluster, `openvoid-local`, is running and holds host ports 80 and 443, and
  a `kind-registry` container holds 127.0.0.1:5001. The lab must not touch either, so it
  cannot use ports 80, 443 or 5001.
