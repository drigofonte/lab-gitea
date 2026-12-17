# Decisions and challenges

Each decision says what was chosen, why, and what it becomes in the product on
OpenShift. "Rodrigo" marks decisions he made on 2026-12-17; the rest are defaults I
picked and he can overturn.

Facts marked *(researched)* come from docs and source read on 2026-12-17. They are
re-checked in phase 0 of the build plan before anything is built on them.

## Decisions

### D1. App identity: generated ID plus display name (Rodrigo)

`app-` + 6 random characters from `a-z0-9`. The display name is free text held as the
repo description and in the values files.

- The ID is a valid repo name, image name and namespace prefix by construction, so no
  user input needs to be made DNS-safe.
- The `app-` prefix lets the Argo CD project allow only `app-*` namespaces.
- Cost: IDs are not readable. Q3 asks whether a readable slug should be part of the ID.

### D2. Promotion: app-factory endpoint, direct commit (Rodrigo)

`POST /app/{id}/promote` commits the tag to `values_prd.yaml` as `factory-bot`.

- The App Factory stays the control plane and prod changes have one entry point.
- Git history of `values_prd.yaml` is the audit trail, but it records the bot, not the
  person. In the product the endpoint must authenticate the caller and write their
  identity into the commit message (C8).

### D3. One Gitea URL for every client, plain HTTP, on port 30080

`http://gitea.localtest.me:30080` is used by the browser, pods, Argo CD, the runner and
containerd.

- Gitea writes its own URL into clone URLs, API responses and webhook payloads. Argo
  CD's SCM generator uses the clone URL it is given. Two names for Gitea means
  rewriting URLs in several places; one name means none.
- An image has one name whether it is pushed from a pod or pulled by the node.
- Port 30080 because 80 and 443 are held by another cluster on this machine, and
  because a NodePort lets host, Service and node all use the same number.
- Plain HTTP avoids a private CA that every client would need to trust.
- **Product:** an OpenShift Route with a real certificate. The CoreDNS rewrite and the
  containerd `hosts.toml` are lab-only and disappear.

### D4. Shared platform chart, Argo CD multi-source (Rodrigo)

The chart is in `platform/app-chart`. Each Application takes the chart from there and
the values file from the app repo through a `ref: values` source.

- App teams control values, not manifests. A chart fix reaches every app.
- Multi-source is no longer marked beta and supports rollback *(researched)*.
- Both environments track the chart's `main` in the lab. The ApplicationSet already
  carries a per-environment `chartRevision` so prod can pin a tag (C7).

### D5. Rootless, daemonless builds (Rodrigo): BuildKit rootless in job pods

No Docker daemon and no privileged pod. Built and working.

- **Runner mode: a pod per job.** It isolates jobs and is the OpenShift-shaped model.
  Host mode was the fallback and was not needed.
- **Builder: rootless BuildKit** with `--oci-worker-no-process-sandbox`. The job pod
  runs as uid 1000 with `seccompProfile: Unconfined`; nothing else was needed.
- **Own namespace `ci`** for the runner and job pods, so the runner's rights over pods
  and secrets do not reach `services`.
- **No marketplace actions.** Docker-based actions cannot run in job pods, and shell
  steps remove the dependency on github.com and on Node in the job image.
- **Plain manifests, not the official Helm chart**, which assumes Docker-in-Docker.
- Kaniko is not used: Google archived it in June 2025 *(researched)*.
- The build is one script in the template (`ci/build-image.sh`), so the builder can be
  swapped without touching the rest of the pipeline.
- **Product:** the remaining OpenShift question is an SCC that allows an unconfined
  seccomp profile for the CI service account. As researched: user namespaces are GA
  from OpenShift 4.20, which ships a `nested-container` SCC meant for this; Buildah is
  the more usual builder there. Not tested on OpenShift. See Q4.

### D6. Two orgs: `platform` and `apps`

Argo CD scans only `apps`. The template and the chart are in `platform`, so the
template is never mistaken for an app, and app teams get no write access to the chart
or the template.

### D7. Tag = last commit that touched anything outside `k8s/`

Matches "the tag should be the last app commit" and makes the pipeline safe to re-run:
a values-only commit maps to a tag that already exists.

### D8. Argo CD is driven by Gitea webhooks; polling is only a backstop (Rodrigo)

Rodrigo asked for this on 2026-12-17 so that nothing waits on a poll.

- **Values commits** go from Gitea straight to Argo CD's `/api/webhook`.
- **New repos** cannot go straight to Argo CD: the ApplicationSet controller's webhook
  has no Gitea parser and no refresh path for SCM Provider generators *(researched)*.
  app-factory bridges it. It receives Gitea's "repository created" webhook and sets
  the refresh annotation on the ApplicationSet, which makes the controller scan at
  once.
- The bridge is a webhook receiver and not a call inside `POST /app`, so repos created
  any other way are picked up just as fast, and so the mechanism is the same one the
  product would use.
- The receiver waits for both values files to exist before it asks for the scan. The
  "created" event can arrive before the template's content is in the repo, and a scan
  that runs too early finds nothing.
- Polling stays as a backstop: ApplicationSet every 5 minutes, Argo CD's default
  3 minutes for repos. A lost webhook delays things; it does not lose them.
- Selection is by `pathsExist` on the two values files. Repo topics cannot be used:
  for Gitea, Argo CD fills `labels` from issue labels, not topics *(researched)*.
- **Product:** the same two webhooks. Each refresh scans the whole org, so with
  hundreds of repos and frequent provisioning, check the API load (Q7). An upstream
  Gitea parser for the ApplicationSet webhook would remove the bridge.

### D9. app-factory keeps no database

Gitea is the record of which apps exist; the values files are the record of what is
deployed. Nothing can drift from a second store. The cost is that listing apps is a
Gitea API call per request, which is fine at lab size.

### D10. Bootstrap by script, not by Argo CD managing the platform

`make up` runs Helm installs and idempotent shell scripts in order. Argo CD manages
only the apps.

- Gitea must exist and be seeded before Argo CD can read anything from it, so a
  self-managing setup needs a bootstrap step anyway. For a lab, the script alone is
  easier to read and debug.
- **Product:** the platform components are already managed there; this does not carry
  over and does not need to.

### D11. The `apps` org is public

Package visibility in Gitea follows the owner, and a public owner allows anonymous
pulls *(researched)*. The node can then pull app images with no pull secret.

- **Product:** private org, with a pull secret per namespace (the chart or the
  namespace setup creates it) or a cluster-wide pull secret.

### D12. Versions

Pinned in one file (`versions.env`). As built on 2026-12-17:

| Component | Version | Note |
|---|---|---|
| kind node | `kindest/node:v1.37.0` | default for kind 0.33 |
| Gitea | 28.4.0 | The "1." prefix was dropped at 28.0. |
| Gitea Helm chart | 12.7.0 with the image tag overridden | The stable chart ships Gitea 1.27.0. The override works. |
| Gitea Runner | 6.2.1 | Renamed from `act_runner`. Deployed with plain manifests. |
| BuildKit | 0.29.0 rootless | Base of the CI job image. |
| Argo CD | 3.6.6, chart `argo-cd` 10.20.12 | |

Gitea's chart defaults to a clustered PostgreSQL and Valkey. The lab turns both off
and uses SQLite and in-memory cache with one replica.

## Challenges to the brief

These are places where the setup as described has a weakness. None blocks the lab.
Each has a recommendation.

### C1. Source and deployment state live in the same repo

The pipeline commits to the repo that triggers it. That is the cause of the loop risk
(handled four ways in the design), of bot commits in the app's history, and of
developers needing to pull before they can push after every build.

The usual GitOps answer is a separate config repo per app or per platform. The lab
follows the brief because it mirrors what exists today. Worth deciding before the
product copies it: Q8.

### C2. Protected `main` breaks the write-back

If `main` requires pull requests, the pipeline's commit to `values_uat.yaml` is
rejected. The product will want branch protection. Then either the bot is allowed to
bypass it for `k8s/values/**`, or C1's separate repo is the fix. Whether the job token
can be given a bypass is unverified.

### C3. A tag is not an image

"Promote the same image" is true only while nobody pushes over the tag. Anything with
package write on `apps` can. Recommendation for the product: record the digest next to
`newTag` at build time and deploy by digest. The lab deploys by tag and the chart
accepts an optional `image.digest` so the path is there.

### C4. UAT can move between testing and promoting

A user tests build A, a developer pushes, UAT becomes build B, the user clicks
promote. Promoting "whatever UAT has now" ships B untested. The promote endpoint
therefore accepts the tag the caller tested. A product UI should always send it.

### C5. One registry credential for all apps

`ci-bot`'s token is an org secret, and every app's pipeline can read it. The pipeline
file is in the app repo, so an app team can edit it. Any app can therefore overwrite
any other app's image. This exists because the job token cannot push packages
(upstream fixes are open but not merged).

Options for the product: a token per app, created by app-factory at provisioning and
stored as a repo secret, which still has org-wide package scope in Gitea; deploying by
digest (C3), which makes overwriting harmless; or moving the build into a pipeline the
app team cannot edit (C9). Digest pinning is the cheap one.

### C6. Runner isolation and capacity

In host mode all jobs share one filesystem and one job runs at a time. Job pods fix
isolation. Capacity in the product needs several runners or autoscaling, which the lab
does not explore.

### C7. A chart change reaches prod immediately

With both environments on the chart's `main`, a chart bug is a prod incident for every
app at once. The ApplicationSet has `chartRevision` per environment; the product
should pin prod to a chart tag and promote chart versions like app versions.

### C8. app-factory has no authentication

Anyone who can reach it can create repos and promote to prod. Acceptable on localhost.
The product needs caller identity (OIDC), authorisation per app, and the caller's name
in the promotion commit.

### C9. Every app owns a copy of the pipeline

A pipeline fix has to be made in every repo, and teams can change their copy. Gitea
Actions supports reusable workflows; whether a workflow in `platform` can be called
from `apps` repos with this runner setup is not yet checked (phase 6). If it can, the
template's pipeline becomes three lines that call the platform's.

### C10. Prod auto-syncs

Prod Applications sync automatically, so the promotion commit is the only gate. That
matches the brief. If the product needs a change window or a second approval, it goes
in front of the commit (in app-factory), not in Argo CD.

### C11. Deleting an app is undefined

The lab sets the ApplicationSet to keep Applications and namespaces when a repo
disappears, because the alternative is that deleting or archiving a repo silently
deletes prod. The product needs an explicit decommission flow: Q5.
