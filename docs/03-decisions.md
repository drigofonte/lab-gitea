# Decisions and challenges

Each decision says what was chosen, why, and what it becomes in the product on
OpenShift. "Rodrigo" marks decisions he made (those among D1 to D8 on 2026-12-17, D13 to D17 on
2026-12-18);
the rest are defaults the builder picked and he can overturn. "I" in this file is the
LLM that designed and built the lab.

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

`POST /app/{id}/promote` commits the tag, and since D13 its digest, to
`values_prd.yaml` as `factory-bot`.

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

### D4. Shared platform charts, Argo CD multi-source (Rodrigo)

The charts are in `platform/charts`. Each app Application takes the `app` chart from
there and the values file from the app repo through a `ref: values` source.

- App teams control values, not manifests. A chart fix reaches every app.
- Multi-source is no longer marked beta and supports rollback *(researched)*.
- UAT follows the charts' `main`; prod runs a released tag (D15).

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
- The build is one step of the shared pipeline (D14), so the builder can be swapped in
  one place for every app.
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
- When a webhook is lost, app-factory's reconcile loop catches it within about a
  minute (D17). Behind that, Argo CD still polls.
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

Pinned in one file (`versions.env`), except the kind node image, which is whatever
the installed kind defaults to. As built on 2026-12-17:

| Component | Version | Note |
|---|---|---|
| kind node | `kindest/node:v1.37.0` | default for kind 0.33 |
| Gitea | 28.4.0 | The "1." prefix was dropped at 28.0. |
| Gitea Helm chart | 12.7.0 with the image tag overridden | The stable chart ships Gitea 1.27.0. The override works. |
| Gitea Runner | 6.2.1 | Renamed from `act_runner`. Deployed with plain manifests. |
| BuildKit | 0.29.0 rootless | Base of the CI job image. |
| Charts | 0.2.0 | `tenant` and `app`, released together as tag `v0.2.0`. |
| Argo CD | 3.6.6, chart `argo-cd` 10.20.12 | |

Gitea's chart defaults to a clustered PostgreSQL and Valkey. The lab turns both off
and uses SQLite and in-memory cache with one replica.

### D13. Environments run a digest, not a tag (Rodrigo, 2026-12-18)

The pipeline writes the image's digest next to `newTag`; the chart deploys
`repository@digest`; promotion copies the digest UAT ran.

- "The same image" is now literally true: the test checks the running container's
  image ID in UAT and prod.
- The shared registry credential (C5) can no longer change what runs. The test pushes
  another image over a tag and then promotes that tag; prod gets the original.
- **The digest always comes from git, never from the registry.** For an older tag,
  the service reads it from the history of `values_uat.yaml`. That also answers Q11:
  only what UAT actually ran can be promoted.
- **Gitea's registry deletes an image when its only tag is pushed over.** Found by the
  test: after the overwrite, the original digest answered 404, so a pod pinned to it
  could not have been pulled on another node. The pipeline now also stores each image
  under its digest, which keeps it. Someone holding the credential can still delete
  images outright; that needs registry permissions or retention rules, not pinning.
- `newTag` stays, as the label people read and the tag the registry shows.

### D14. One shared pipeline, called by every app (Rodrigo, 2026-12-18)

`platform/pipelines` holds the pipeline; an app's `build.yaml` is triggers plus a
`uses:` line with `secrets: inherit`.

- Tried first as a spike, then adopted: Gitea runs a workflow from another org's repo,
  passes org secrets through, and the job token is still the calling repo's (so the
  values commit works and starts no run). The pipelines repo can have Actions off.
- A pipeline fix is one commit and reaches every app on its next run.
- Apps follow `@main`. A product would more likely follow a moving major tag (`@v1`)
  so that a pipeline change can be tried on a few apps first.
- **What it does not give:** enforcement. A team can edit its own `build.yaml`, add
  jobs, and read the org's registry secret from them. D13 is what makes that harmless
  for other apps' deployments. I said earlier that a shared pipeline would fix the
  secret exposure; it does not.

### D15. Prod runs a released charts version (Rodrigo, 2026-12-18)

UAT environments follow `main` of `platform/charts`; prod environments run a git tag.

- A chart change is tried by every app's UAT at once and reaches no prod until someone
  releases it and moves the pin. Tested: `test/platform/chart-pinning.sh`.
- The pin is one line in `versions.env`, so it is in git and reviewable.
- Both charts share one version and one tag. Two version streams for two small charts
  maintained by one team would be bookkeeping without benefit.
- One pin for all apps. A per-app pin would allow canary releases of chart changes,
  at the cost of the pin living in each app's values.
- **Product:** the same idea; where the pin lives depends on how the platform config
  is managed there.

### D16. The namespace and its baseline are a separate chart and project (Rodrigo, 2026-12-18)

The `tenant` chart owns the namespace: Pod Security `restricted`, quota, default
limits, default-deny network policy, team role binding. It is deployed by project
`tenants`. Project `apps` may not create a namespace or any of the baseline kinds.

- An app's values can never loosen its own quota or network policy, even if the app
  chart one day lets values add manifests.
- The app's Application has no `CreateNamespace`, so it cannot run before the
  baseline exists. The cost is a failed first sync that is retried; measured, both
  were Healthy within a few seconds of each other.
- Network policy is enforced on kind (checked: a pod in another namespace cannot reach
  the app; the app cannot reach the internet or Gitea).
- The role binding names a group `<id>-team`. The lab has no identity provider, so it
  proves the object is created, not that access works.
- **Product:** on OpenShift this is where SCCs, egress rules for real dependencies and
  the route's ingress label would go. Quota sizes are placeholders (Q10).

### D17. app-factory reconciles what webhooks may have lost (Rodrigo, 2026-12-18)

Every 60 seconds the service compares Gitea with Argo CD and nudges Argo CD where it
is behind.

- Measured with all webhooks switched off: namespaces for a new app after 9 to 45
  seconds, a values commit applied after 23 to 30 seconds. Argo CD's own polling took 315
  seconds for the same commit.
- It nudges, it does not deploy: one annotation on an ApplicationSet or Application.
- Cheap when idle: one list call to Gitea, one to Kubernetes, one repo lookup. It
  looks up a repo's newest commit only for repos pushed to in the last 30 minutes.
- Every action increments a counter exposed at `/metrics`. Gitea has no API for
  failed webhook deliveries, so that counter is how a broken webhook is noticed.
- It needs `patch` on Applications in `argocd`, which is more than the service had.
- **Product:** with several replicas of the service, each would run the loop; the
  nudges are idempotent, so that is wasteful, not harmful.

## Challenges to the brief

These are places where the setup as described has a weakness. None blocks the lab.
Each has a recommendation; C3, C7 and C9 have since been addressed, and C5 mitigated.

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

### C3. A tag is not an image (addressed by D13)

"Promote the same image" was true only while nobody pushed over the tag. Environments
now run a digest taken from git history.

### C4. UAT can move between testing and promoting

A user tests build A, a developer pushes, UAT becomes build B, the user clicks
promote. Promoting "whatever UAT has now" ships B untested. The promote endpoint
therefore accepts the tag the caller tested. A product UI should always send it.

### C5. One registry credential for all apps (mitigated by D13, not removed)

`ci-bot`'s token is an org secret, and every app's pipeline can read it, including
jobs a team adds to its own `build.yaml`. It exists because the job token cannot push
packages (upstream fixes are open but not merged).

With D13 it can no longer change what any environment runs. What it can still do:
push junk images, fill the registry, and delete other apps' images, which would stop
their pods from being pulled on a new node. Closing that needs per-app registry
permissions, which Gitea's package scopes do not offer below org level today.

One indirect route was not tested: the pipeline keeps its build cache in the registry
under the tag `buildcache`, writable with the same credential. A poisoned cache could
influence what another app's next build produces.

### C6. Runner isolation and capacity

In host mode all jobs share one filesystem and one job runs at a time. Job pods fix
isolation. Capacity in the product needs several runners or autoscaling, which the lab
does not explore.

### C7. A chart change reaches prod immediately (addressed by D15)

Prod is pinned to a released charts tag.

### C8. app-factory has no authentication

Anyone who can reach it can create repos and promote to prod. Acceptable on localhost.
The product needs caller identity (OIDC), authorisation per app, and the caller's name
in the promotion commit.

### C9. Every app owns a copy of the pipeline (addressed by D14)

The pipeline is shared. Apps still own a 20-line caller they can edit; see D14 for
what that does and does not prevent.

### C10. Prod auto-syncs

Prod Applications sync automatically, so the promotion commit is the only gate. That
matches the brief. If the product needs a change window or a second approval, it goes
in front of the commit (in app-factory), not in Argo CD.

### C11. Deleting an app is undefined

The lab sets the ApplicationSet to keep Applications and namespaces when a repo
disappears, because the alternative is that deleting or archiving a repo silently
deletes prod. The product needs an explicit decommission flow: Q5.

### C12. Whoever can push to an app repo controls its prod (found 2026-12-18)

The promotion rules live in the app-factory endpoint. The values files live in the
app repo. Anyone with push rights on an app repo's `main` can edit `values_prd.yaml`
directly, and prod syncs automatically (C10). That skips every rule: the image need
not be one UAT ran, and `image.repository` can name any registry. The lab has no
developer accounts, so this was never exercised; it was found by a review of the docs
against the code.

It is the same root as C1 and C2: deployment state in a repo the team writes to.
Options, none built: move the values out of the app repo (Q8); protect the two files
with path-based push rules; or check images at admission. The app chart also lets
values set `replicas`, `port` and `resources`, bounded only by the namespace quota.
