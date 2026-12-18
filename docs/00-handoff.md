# Handoff: what this lab proved, and how to reuse it elsewhere

This file is written for an engineer or an LLM who has not seen this repo and is asked
to carry its ideas into another codebase. It stands on its own: you can copy this one
file into the other repo and still understand the ideas, the decisions and the limits.
To re-implement a part, you also need `02-design.md` and the code it points at; section
11 says where. Everything else in `docs/` is detail and evidence.

Written on 2026-12-18, against commit `19e3d83`.

## 1. How to read this, and what to trust

**What the lab is.** A working, tested model of an "App Factory": a platform that gives
each application a git repo, a build pipeline, and a UAT and a prod environment, with
promotion between them. The real product runs on OpenShift with Argo CD and Azure
DevOps (ADO). The lab replaces ADO with Gitea and runs everything on one local kind
cluster. It was built to find out whether that design works and what it needs.

**Where the product is heading.** App repos, their pipelines and their images move
from ADO to Gitea, inside the cluster. The platform team keeps developing the platform
itself in ADO, and wants to run this lab's end-to-end test from an ADO pipeline
against an environment whose apps live in Gitea (`08-e2e-in-ado.md`). So most of what
is Gitea-specific here is meant to transfer. If your target uses another git host or
CI, section 6 is a list of things to re-check, not facts.

**What it is not.** It is not production-ready, and it has never run on OpenShift or
been called from ADO. Section 8 lists what is unproven.

**Every claim below carries one of three weights:**

- *Tested*: observed on the lab, usually by an automated test that still passes.
- *Observed, not isolated*: it happened as expected, but another mechanism could also
  explain it.
- *Unit-tested only*: logic is covered, but not exercised against a real cluster.
- *Not tested*: reasoned or read in documentation. Treat as a hypothesis.

**When sources disagree, trust them in this order:** the code and tests in this repo;
this file; `02-design.md`; `03-decisions.md`; then the rest. `04-build-plan.md` is the
plan written before anything was built and is kept only as a record. `06-build-log.md`
and `07-carry-back.md` were each written in two rounds (2026-12-17, then 2026-12-18);
where the rounds disagree, the later one holds.

**A warning about versions.** The lab uses Gitea 28.4, Gitea Runner 6.2, Argo CD 3.6
and Kubernetes 1.37, as released by December 2026. Several facts in section 6 differ
from older versions and from older documentation. If what you remember about these
tools contradicts this file, check the tool's current documentation before changing
the design; do not "correct" the lab from memory.

## 2. The system in one page

```
POST /app ──► app-factory ──► Gitea: generate repo apps/<id> from a template
                  │                    │
                  │                    ├─ webhook "repository created" ─► app-factory
                  │                    │      └─► tells Argo CD: scan for repos now
                  │                    └─ webhook "push" ─► Argo CD: refresh
                  └─► Gitea: start the first pipeline run

Argo CD, per app repo and per environment (uat, prd), creates two Applications:
   <id>-<env>-tenant   the namespace and its baseline      (project "tenants")
   <id>-<env>          the app, from a shared chart        (project "apps")
                       + a values file in the app repo

push to main ─► shared pipeline ─► build image (rootless) ─► push to Gitea registry
             ─► commit tag + digest to values_uat.yaml ─► Argo CD rolls UAT

POST /app/{id}/promote ─► app-factory commits UAT's tag + digest to values_prd.yaml
                       ─► Argo CD rolls prod to the same image
```

The parts:

| Part | Role | Where in this repo |
|---|---|---|
| Gitea | Git hosting, pipelines (Actions), container registry | `platform/gitea/` |
| Runner | Starts one pod per pipeline job; builds images without root or a Docker daemon | `platform/runner/` |
| Argo CD | Turns repos into namespaces and deployments | `platform/argocd/` |
| app-factory | Small HTTP service: creates apps, promotes, bridges webhooks, repairs missed ones | `services/app-factory/` |
| Template repo | What every new app repo starts as | `seed/nextjs-template/` |
| Shared pipeline | The one build pipeline all apps call | `seed/pipelines/` |
| Charts | `tenant` (namespace and baseline) and `app` (the workload) | `seed/charts/` |
| Tests | End-to-end test, and lab-only tests that disturb the platform | `test/` |

**The app ID** is the whole string, for example `app-k3f9x2`: the prefix `app-` and six
random characters. `<id>` always means that whole string. It is the repo name
(`apps/<id>`), the image name, and the base of the namespaces (`<id>-uat`, `<id>-prd`).

Gitea holds two organisations. `platform` holds what the platform team owns (template,
pipeline, charts). `apps` holds one repo per app and is the only one Argo CD scans.

The contract between an app repo and the platform is two values files,
`k8s/values/dev/values_uat.yaml` and `k8s/values/dev/values_prd.yaml`:

```yaml
app:
  id: app-k3f9x2
  displayName: "Expenses"
  env: uat                  # or prd
image:
  repository: <registry>/apps/app-k3f9x2
  newTag: ""                # commit the image was built from; "" = nothing deployed
  digest: ""                # sha256:… of that image; this is what runs
```

The app chart also reads `replicas`, `port` and `resources` if a values file sets them.

**What makes a repo an app.** A repo in `apps` whose name starts with `app-` and that
has both files on `main`. Nothing else registers it. The two halves of the platform
test the name differently: Argo CD matches `^app-`, the service matches
`^app-[a-z0-9]{6}$`. A repo named `app-foo` would get environments from Argo CD but be
invisible to the service's API and its reconcile loop. Keep the two rules identical in
a port.

**How Argo CD finds apps.** Two ApplicationSets, each a matrix of two generators: a
scan of the Gitea org (SCM Provider generator, filtered on repo name, branch `main`
and both files existing) crossed with a list of environments that also carries the
charts revision for each. They create and update Applications but never delete them
(`applicationsSync: create-update`, `preserveResourcesOnDeletion`). The app's
Application retries a failed sync (5 s, doubling, 10 times), which is how it waits for
its namespace.

**The service's API.** Interactive docs are served at `/docs`.

| Call | Effect |
|---|---|
| `POST /app` `{displayName}` | Mint an ID, generate the repo, start the first build. `201`; if the build could not be started the answer has `firstBuild: null` and a `warning`, and `POST /app/{id}/build` retries it. |
| `GET /app`, `GET /app/{id}` | List apps; one app's tag and digest per environment, latest run, Argo CD state. |
| `POST /app/{id}/promote` `{tag?}` | Commit a tag and digest to the prod values file. `400` malformed tag, `404` a tag UAT never ran, `409` nothing in UAT or already in prod. |
| `POST /hooks/gitea` | Receives "repository created" (HMAC-checked), waits up to 30 s for both values files, then asks Argo CD to scan. |
| `GET /metrics` | Counters of the reconcile loop. |

## 3. The ideas worth carrying over

Each is independent of Gitea, kind and Next.js unless it says otherwise. D-numbers
point at `03-decisions.md`.

1. **Git is the only record of what is deployed.** The service has no database (D9).
   Which apps exist is "which repos exist"; what runs in an environment is what its
   values file says. Rolling back is a commit: reverting the values change, or for
   prod promoting an older tag. *Promoting an older tag is tested; a plain revert is
   not.*

2. **Environments run a digest; the tag is only a label (D13).** The pipeline writes
   both, and the chart deploys `repository@digest`. This is what makes "prod runs the
   image UAT tested" literally true. Pushing another image over a tag no longer
   changes what runs. *Tested, including by pushing another image over a tag.*
   Two limits: the chart falls back to `repository:newTag` when the digest is empty,
   and nothing rejects a values file without a digest, so pinning is produced by the
   pipeline and the promote endpoint, not enforced by the platform.

3. **Promotion copies from git history, never from the registry (D13).** To promote
   an older tag, the service finds the digest UAT ran under that tag in the history
   of `values_uat.yaml`. A tag UAT never ran is refused. *Tested.* Two limits: it
   searches only the newest 50 changes of that file, and the rule binds only callers
   of the endpoint (see section 8, "who can write the values files").

4. **Empty tag means "nothing deployed yet".** The chart renders no workload, only a
   small ConfigMap, so a new app's environments exist and report Healthy at once and
   no pod ever waits for an image that does not exist. *Tested.*

5. **One shared pipeline, called from each app repo (D14).** The app repo holds only
   triggers and a `uses:` line. A pipeline fix is one commit. This gives central
   patching, not enforcement: a team can still edit its own caller file. *Tested.*

6. **The pipeline writes its own result back, and that must not start a new build
   but must still reach Argo CD.** It commits with the built-in job token. Four
   things keep that commit from starting a run: Gitea starts no run for a push made
   with the job token; the trigger ignores `k8s/**`; the message carries `[skip ci]`;
   and a run whose tag is already in UAT stops early. The push still fires the push
   webhook, so Argo CD is told. *The path filter was tested alone (a commit to `k8s/`
   with a personal token started no run). The job-token rule was observed, not
   isolated: every write-back is also covered by the other guards. The webhook firing
   on a job-token push is tested.* On another CI, check both halves.

   What a run builds: the head of `main` when the job starts, not the commit that
   triggered it. Runs of one repo queue and are not cancelled, so two quick pushes
   give two runs. If the first run started after the second push, it builds the
   newer commit and the second run finds its tag already deployed and stops.
   This was not tested with quick pushes.

7. **The namespace and its guard rails belong to the platform, not the app (D16).**
   Two Argo CD projects. `tenants` may create the namespace, quota, limit range,
   network policies and role bindings. `apps` may create none of those and no
   cluster-scoped resource. The app's Application has no "create namespace" option,
   so an app cannot run before its baseline exists. *Tested: an Application aimed
   outside its namespaces is refused.*

8. **UAT follows the charts' main branch; prod runs a released tag (D15).** A chart
   change is exercised by every UAT at once and reaches no prod until someone tags it
   and moves one pin. *Tested.*

9. **Webhooks for speed, a reconcile loop for correctness (D8, D17).** Every step is
   triggered by a webhook, so nothing waits for a poll (new app to namespaces: 1 to
   2 s; commit to deployed: 3 to 4 s). Every 60 s the service also compares git with
   Argo CD and nudges Argo CD where it is behind. It only sets an annotation; it never
   deploys. It leaves anything younger than 20 s to the webhook, looks only at repos
   pushed to in the last 30 minutes, only at Applications that follow `main`, and
   skips Applications that have never synced. *Tested with all webhooks switched off.*

10. **Count every repair, and alert on the count.** The loop hides a broken webhook
    completely: apps still work, about a minute late. During this build a webhook was
    broken for several test runs and only a timing check noticed. The counter
    `app_factory_reconcile_heals_total` is the only signal. *The counter is tested.
    Nothing in the lab scrapes it and no alert exists; it lives in the service's
    memory and restarts at zero.*

11. **One pod per pipeline job, in its own namespace.** Jobs are isolated, leave
    nothing behind, and the runner's rights (pods, exec, secrets in one namespace)
    do not sit next to the platform's own secrets. *Tested.*

12. **Rootless image builds need one relaxation, not `privileged`.** BuildKit rootless
    as uid 1000 with an unconfined seccomp profile and
    `--oci-worker-no-process-sandbox`. No added capabilities, no host mounts, no
    Docker daemon. Build cache is pushed to the registry because every job pod starts
    empty (90 s down to 10 to 15 s). *Tested on kind. Not tested on OpenShift.*

13. **Least privilege per actor.** Separate bot accounts for the service, Argo CD, the
    pipeline's registry push and the test, each with the narrowest token scopes that
    worked. The service's Kubernetes rights are: read and patch Applications, patch
    two named ApplicationSets, in one namespace.

14. **Test against the real thing.** Unit tests passed while the reconcile loop was
    broken (finding 5 in section 6). The end-to-end test and the lab-only platform
    tests found every serious defect in this build.

## 4. Rules that must stay true

If you change the design, keep these, or decide on purpose to drop them.

- A digest that reaches an environment comes from a values file or its git history.
  The service never asks the registry what a tag means.
- The pipeline stores each image under its digest as well as its tag (see section 6,
  finding 1), or the registry must be known to keep untagged images.
- By design, only the pipeline writes `values_uat.yaml` and only the promote endpoint
  writes `values_prd.yaml`. The lab does not enforce this: see section 8.
- Both writers guard against overwriting each other: the endpoint sends the file's
  current git SHA; the pipeline fetches `main`, re-applies its change and pushes, up
  to three times.
- Promotion never builds.
- An app's values choose among what the platform's chart offers and nothing more.
  Manifests come from the platform's charts. Today the chart offers the image
  (including `image.repository`, so any registry), `replicas`, `port` and `resources`.
  If the product must restrict those, the chart or an admission rule has to.
- The `apps` project cannot create namespaces or baseline resources. The `tenants`
  project takes manifests only from the platform's charts repo.
- Removing a repo does not remove its environments. Deleting an app is a separate,
  deliberate act (not built; see section 8).
- The reconcile loop nudges and counts. It does not apply manifests and keeps no state.
- Platform repos do not run pipelines of their own (Actions is off on them).

## 5. Decisions

Full reasoning is in `03-decisions.md`. "Rodrigo" marks choices made by the product
owner; the rest were made while designing or building and are open to challenge.

| # | Decision | By |
|---|---|---|
| D1 | An app is identified by a generated ID (`app-` and 6 random characters); the display name is only a label. | Rodrigo |
| D2 | Promotion is an endpoint on the service that commits directly to the prod values file. No pull request. | Rodrigo |
| D3 | One Gitea URL used by every client (browser, pods, node). Lab-specific plumbing. | builder |
| D4 | One shared platform chart; the app repo holds values only; Argo CD multi-source joins them. | Rodrigo |
| D5 | Rootless, daemonless image builds: BuildKit rootless in job pods. | Rodrigo |
| D6 | Two orgs, `platform` and `apps`; only `apps` is scanned. | builder |
| D7 | Image tag = first 12 characters of the last commit that touched anything outside `k8s/`. | builder |
| D8 | Argo CD is driven by webhooks; polling is only a backstop. | Rodrigo |
| D9 | The service keeps no database. | builder |
| D10 | The platform itself is installed by scripts, not managed by Argo CD. Lab-specific. | builder |
| D11 | The `apps` org is public so nodes pull without credentials. Lab-specific. | builder |
| D12 | Pinned versions, in `versions.env` (the Kubernetes version is not pinned; it is kind's default). | builder |
| D13 | Environments run a digest taken from git. | Rodrigo |
| D14 | One shared pipeline, called by every app. | Rodrigo |
| D15 | Prod runs a released charts version; UAT follows main. | Rodrigo |
| D16 | Namespace and baseline are a separate chart and Argo CD project. | Rodrigo |
| D17 | The service reconciles what webhooks may have lost. | Rodrigo |

The same file lists twelve challenges to the setup (C1 to C12). Their state:

| # | Challenge | State |
|---|---|---|
| C1 | Source code and deployment state share one repo. | Open. Works, but see C2. |
| C2 | A protected `main` would block the pipeline's commit. | Open. Not tested. |
| C3 | A tag is not an image. | Solved by D13. |
| C4 | UAT can move between testing and promoting. | Mitigated: the caller can name the tag they tested. |
| C5 | One registry credential is readable by every app's pipeline. | Mitigated by D13, not removed. |
| C6 | Runner isolation and capacity. | Isolation solved (pod per job); capacity not explored. |
| C7 | A chart change reaches prod at once. | Solved by D15. |
| C8 | The service's API has no authentication. | Open. |
| C9 | Every app owns a copy of the pipeline. | Solved by D14 (patching, not enforcement). |
| C10 | Prod syncs automatically. | Open. |
| C11 | Deleting an app is undefined. | Open. |
| C12 | Whoever can push to an app repo controls its prod values file. | Open. See section 8. |

## 6. Things that were learned the hard way

Each cost time to find. Versions are given because behaviour may differ elsewhere.

1. **Gitea's registry deletes an image when its only tag is pushed over** (Gitea
   28.4). A digest-pinned environment could then no longer pull its image on a new
   node. Fix used: after the build, the pipeline pushes the same manifest again under
   its digest. Check this behaviour on whatever registry the product uses.

2. **The pipeline's built-in token cannot push container images** (Gitea 28.4
   documentation; upstream changes were open, not merged). *Not tried in the lab; the
   documented limit was taken as given.* Hence a separate `ci-bot` token as an
   org-level secret, readable by every app's pipeline, including jobs a team adds
   itself. With it someone can push junk and delete other apps' images. They cannot
   repoint a running environment (D13). One indirect route remains and was not
   tested: the build cache is stored in the registry under the tag `buildcache` and is
   writable with the same credential, so a poisoned cache could influence what
   another app's next build produces.

3. **A shared pipeline does not protect a shared secret.** See 2. An earlier note in
   this project claimed otherwise and was wrong.

4. **Gitea 28 blocks outgoing calls to private addresses by default**, including
   webhooks to in-cluster Services. Setting: `[security] ALLOWED_HOST_LIST = private`.
   The older `[webhook] ALLOWED_HOST_LIST` is ignored and `*` is rejected.

5. **Argo CD and Gitea write the same repo URL differently**: Argo CD's Application
   has it without `.git`, Gitea's API returns it with. Comparing them as text made
   the reconcile loop blind to missed pushes while all unit tests passed.

6. **Changing a Gitea webhook through the API can reset what it listens to.** A
   `PATCH` carrying only `active` set the events back to `push`. Always send the
   events along. The seeding script now repairs this drift.

7. **Argo CD cannot hear about a new Gitea repo by webhook.** The ApplicationSet
   controller's webhook has no Gitea parser. The bridge: Gitea sends "repository
   created" to the service, which sets the annotation
   `argocd.argoproj.io/application-set-refresh: "true"` on the ApplicationSets.
   Pushes need no bridge: Argo CD accepts Gitea's push webhook through its Gogs
   handler (`webhook.gogs.secret`).

8. **Argo CD's Gitea scan needs the token scope `read:issue`**, on top of repository
   and organisation read.

9. **Generating a repo from a template starts no pipeline run.** The service starts
   the first one through the API. Template variables (`${REPO_NAME}`,
   `${REPO_DESCRIPTION}`) fill in the values files at generation, so no follow-up
   commit is needed. Because the display name lands inside YAML, the service limits
   it to letters, digits, single spaces and `-_.`.

10. **A run of a shared pipeline shows two jobs**, the caller and the called one.
    Only the second has a log. Anything that reads "the job" of a run must handle it.

11. **Argo CD's own polling is slower than its setting.** With webhooks off, a commit
    was applied after 315 s with the poll set to 180 s. Not investigated.

12. **The official Gitea runner Helm chart assumes Docker-in-Docker** and has no
    job-pod mode (chart 0.1.4). The lab uses about 100 lines of plain manifests.

13. **Marketplace actions are avoided in the pipeline.** Steps are shell in one
    image, so builds need no Node and nothing from github.com, and Docker-based
    actions would not work in job pods anyway.

Lab-plumbing findings (kind, containerd, DNS) are in `06-build-log.md`; they do not
transfer.

## 7. What is lab-specific and should not be copied

| In the lab | Why it is there | In a real environment |
|---|---|---|
| Plain HTTP on `gitea.localtest.me:30080`, a CoreDNS rewrite, a containerd `hosts.toml` | One URL that works from the laptop, pods and the node | A real hostname with TLS; all three go away |
| NodePorts 30080 to 30082 | No ingress controller | Routes or ingress |
| Public `apps` org | Nodes pull images without a secret | Private org, pull secrets |
| SQLite, one replica of everything | Small and fast to start | Real database, replicas |
| Install by `make` and shell scripts | No chicken-and-egg with Argo CD | However the platform is managed |
| The service image is built on the laptop and loaded into kind | Same reason | A normal build and registry |
| Quota sizes, the group name `<id>-team`, no egress | Placeholders | Real numbers, real identity provider, real egress rules |
| A Next.js template | An example app | Whatever templates the product offers |
| Apps follow the shared pipeline at `@main` | Simplest | Probably a moving release tag, to roll changes out in stages |

## 8. Limits, and what has not been proven

**Not built**

- Authentication or authorisation on the service's API. Anyone who can reach it can
  create and promote apps.
- **Who can write the values files.** The lab has only bot accounts and an admin; no
  developer accounts and no permissions model for app repos. Anyone who can push to
  an app repo's `main` can edit `values_prd.yaml` by hand, and prod syncs
  automatically. That bypasses every promotion rule: the digest need not be one UAT
  ran, and `image.repository` can point anywhere. Together with the missing API
  authentication this is the main authorisation gap. Options, none built: move the
  values out of the app repo (Q8), protect the files with path-based rules, or have
  an admission policy check images.
- Scraping `/metrics` and alerting on the heal counter.
- Removing an app. The end-to-end test deletes the repo, Applications, namespaces and
  images directly, which is why it needs broad rights.
- Any approval step for prod. Prod syncs as soon as the values file changes.
- Secrets or per-app configuration for apps. Values vary the image only.
- Running the end-to-end test from ADO. `test/azure-pipelines.example.yml` is an
  example that has never run. See `08-e2e-in-ado.md`.

**Built but not verified**

- The team role binding: the lab has no identity provider, so the group is empty.
- Quotas: no app was pushed against them.
- The reconcile loop for a missed push to the charts repo (unit-tested only).
- `make chart-promote` end to end; the test moves the pin through an override.
- Whether `[skip ci]` alone, or the job-token rule alone, prevents a run. They are
  always combined with the path filter, which was tested alone.
- Whether the job token really cannot push images (documented, not tried).
- A rollback by reverting a values commit, and two pushes in quick succession.

**Not tested at all**

- OpenShift: security context constraints, routes, the seccomp relaxation for builds.
- Branch protection on `main` against the pipeline's commit.
- More than one build at a time, many apps, or a loaded cluster. All timings are from
  one idle laptop node.
- Several replicas of the service.
- Failure paths: a failing build, a failing rollout, a full registry.

**Known weak points in the design itself**

- The registry credential shared by all apps, and the shared build cache it can write
  (section 6, finding 2).
- Anyone with push rights on an app repo controls its prod values file (above).
- Every "new repo" event makes Argo CD scan the whole org; cost at scale is unknown.
- Values live in the app repo, so the pipeline must be allowed to push to `main`.

## 9. Before you port it: questions the target must answer

The answers change the design, so settle them first. Q-numbers are in
`05-open-questions.md`.

1. Are values required to live in the app repo, and is `main` protected there (Q8)?
   If both, the pipeline's write-back needs an exemption or a separate config repo.
2. Which CI runs the builds, and does a push made with its job token start a new
   run? Idea 6 depends on the answer.
3. Does the target registry keep an image that no tag points to? (Section 6,
   finding 1.) Can its credentials be scoped per app?
4. Which OpenShift version, and may the CI namespace use an unconfined seccomp
   profile (Q4)?
5. What does the real values file look like: key names, and what besides the image
   differs per app (Q2, Q9)?
6. Who may create and promote apps, and how are they identified (C8)? Who may push
   to an app repo, and may they touch the values files?
7. What should removing an app do (Q5)?
8. How many app repos, and how fast must a new one get its environments (Q7)?

## 10. A suggested order for porting

Smallest and most valuable first. Each step is useful alone.

1. Digest in the values file, chart deploys by digest, promotion copies the digest
   from git (ideas 2 to 4, rules in section 4).
2. The tenant baseline and the two-project split (idea 7).
3. Chart pinning for prod (idea 8).
4. The shared pipeline (idea 5).
5. Webhook bridge, reconcile loop and its counter, with an alert (ideas 9 and 10).
6. The end-to-end test, wired into the target's CI (`08-e2e-in-ado.md`).

## 11. Where to look in this repo

| To understand | Read |
|---|---|
| Why the lab exists and the original requirements | `docs/01-context-and-requirements.md` |
| The full specification as built | `docs/02-design.md` |
| Why each choice was made | `docs/03-decisions.md` |
| What was measured and what went wrong | `docs/06-build-log.md`, `docs/07-carry-back.md` |
| The pipeline | `seed/pipelines/.gitea/workflows/build-app.yaml`, and its caller `seed/nextjs-template/.gitea/workflows/build.yaml` |
| What an app repo contains | `seed/nextjs-template/` |
| The baseline every namespace gets | `seed/charts/tenant/` |
| How a workload is rendered | `seed/charts/app/templates/deployment.yaml` |
| Projects and ApplicationSets | `platform/argocd/project.yaml`, `platform/argocd/applicationset.yaml` |
| Promotion rules | `services/app-factory/src/promote.ts`, and the promote route in `src/app.ts` |
| The API and the webhook receiver | `services/app-factory/src/app.ts`, `src/webhook.ts`; `docs/02-design.md` section 8 |
| The reconcile loop | `services/app-factory/src/reconcile.ts` |
| Orgs, bot accounts, token scopes, webhooks | `bootstrap/seed.sh` |
| What "working" means, as executable checks | `test/e2e.sh` (42 checks), `test/platform/*.sh` |

To see it run: `make up` (about 3 to 6 minutes, needs Docker, kind, kubectl, helm,
jq), then `make demo`. `make test-platform` switches webhooks off and pushes to the
shared charts repo, so run it only on a lab nobody else is using.

## 12. Words used here

| Word | Meaning |
|---|---|
| App Factory | The product this lab models: self-service creation and delivery of apps. |
| app-factory | The small HTTP service in this lab (lower case, hyphenated). |
| UAT, prd | The two environments of each app: user acceptance testing and production. Each is a namespace, `<id>-uat` and `<id>-prd`. |
| Tenant | An app's namespace together with its baseline. |
| Baseline | Quota, default limits, network policies, pod security level and team access that every namespace gets. |
| Values file | The Helm values file in the app repo that says which image an environment runs. |
| Write-back | The pipeline committing the new tag and digest to the UAT values file. |
| Promote | Copy the image UAT ran into the prod values file. |
| Pin | The charts version prod runs, `CHARTS_REVISION_PRD` in `versions.env`. |
| Heal | The reconcile loop doing what a lost webhook would have done. |
| ADO | Azure DevOps. Today's home of repos and pipelines; the platform team will stay there. |
