# What to carry back to the product

Written in two rounds. Everything up to "Still open" was written after the first build
on 2026-12-17; "Added on 2026-12-18" at the end covers what the second round changed
or found. Where the two disagree, the later one holds. Everything here was observed on
the lab unless it says "not tested". For a summary of the whole lab, start with
`00-handoff.md`.

## It works, and it is fast

| Step | Measured |
|---|---|
| `POST /app` to both namespaces existing | 1 to 2 s |
| First build of a new app (no cache) to UAT serving it | about 95 s |
| Later push to `main` to UAT serving it | about 20 s (build 10 to 15 s, Argo CD 3 s, rollout 3 to 5 s) |
| Values commit to Argo CD applying it | 3 to 4 s |
| Promote call to prod serving the image | about 5 s |
| Whole lab from nothing | about 3 min (5 min 45 s on the second day; image pulls vary) |

These are one-node laptop numbers with one app building at a time. They show the
mechanism has no built-in waits, not what a loaded cluster will do.

## Findings that change how you would build it

1. **Rootless builds need less than expected.** A job pod running as uid 1000, with
   `seccompProfile: Unconfined` and BuildKit's `--oci-worker-no-process-sandbox`, built
   and pushed images. No `privileged`, no added capabilities, no host mounts, no Docker
   daemon. On OpenShift the open point is exactly one thing: an SCC that allows an
   unconfined seccomp profile for the CI namespace's service account. That is a much
   smaller ask than `privileged`. It was not tested on OpenShift.

2. **Run each job in its own pod.** Gitea Runner 6 can create a pod per job through
   the Kubernetes API. Jobs are isolated from each other, nothing is left on disk, and
   capacity is whatever the cluster can schedule. The runner itself needs only
   create/get/list/delete on pods, exec and logs, and create/delete on secrets, in one
   namespace. Give it its own namespace: those secret permissions should not sit next
   to Gitea's own secrets.

3. **Avoid marketplace actions in the platform pipeline.** The lab's pipeline is shell
   steps in one image. It needs no Node, pulls nothing from github.com at run time,
   and Docker-based actions do not work in job-pod mode anyway.

4. **Push the build cache to the registry.** With a pod per job there is no local
   cache. Registry cache took builds from about 90 s to 10 to 15 s.

5. **The pipeline's built-in token is enough for the write-back.** It can push the
   values commit, and no run was ever started by one. Gitea documents that pushes made
   with it start no run, but the lab did not isolate that rule: every write-back is
   also covered by the path filter (tested alone, with a personal token), `[skip ci]`
   and the tag rule. The push does fire the webhook, so Argo CD still hears of it.

6. **The built-in token cannot push images.** This is the weak spot. The lab uses one
   `ci-bot` token as an org secret, readable by every app's pipeline, so any app can
   overwrite any other app's image (C5). Since 2026-12-18 environments run a digest, so
   that no longer changes what runs (D13); the credential is still shared. Track the
   upstream fix (Gitea pull requests 39070 and 39864).

7. **Argo CD cannot hear about new Gitea repos on its own.** Its ApplicationSet webhook
   has no Gitea support. The bridge is small: Gitea sends "repository created" to
   app-factory, which sets one annotation on the ApplicationSets. It needs `patch` on
   those objects (and, since the reconcile loop, read and patch on Applications). Values changes need no bridge: Argo CD accepts
   Gitea's push webhook through its Gogs handler.

8. **Gitea 28 blocks calls to private addresses by default.** Webhooks to in-cluster
   Services fail until `[security] ALLOWED_HOST_LIST` allows them. The older
   `[webhook]` setting is ignored. This will bite the product on day one.

9. **Template expansion does the per-app setup.** `${REPO_NAME}` and
   `${REPO_DESCRIPTION}` filled in the values files at generation, so provisioning is
   two API calls (generate, dispatch) with no follow-up commit. Because the display
   name lands inside YAML, it must be restricted; the service allows letters, digits,
   single spaces and `-_.` only.

10. **The first build must be started explicitly.** Generating a repo starts no
    pipeline run.

11. **Argo CD's scan token needs `read:issue`** on Gitea, on top of repository and
    organisation read.

12. **An empty tag as "nothing deployed yet"** works well. Namespaces exist and report
    Healthy from the first second, prod stays empty until the first promotion, and no
    pod ever sits in ImagePullBackOff.

13. **The project boundary holds.** An Application in the `apps` project aimed at the
    `services` namespace was refused by Argo CD and deployed nothing. With a shared
    chart and that project, an app team controls values only.

## Lab shortcuts and what replaces them

| Lab | Product |
|---|---|
| One plain-HTTP URL, `gitea.localtest.me:30080`, with a CoreDNS rewrite and a containerd `hosts.toml` | A Route with a real certificate. The rewrite and `hosts.toml` go away. |
| Public `apps` org so the node pulls images without credentials | Private org and a pull secret per namespace or cluster-wide |
| SQLite, in-memory cache, one replica of everything | PostgreSQL, external cache, sized replicas |
| app-factory has no authentication | OIDC, per-app authorisation, the caller's name in the promotion commit |
| Bootstrap by shell script | However the platform is managed today |
| One runner, two jobs at a time | Several runners or autoscaling |

## Still open

From `05-open-questions.md`, none were answered by the first build (the second
answered Q11). Three matter most before
copying this design:

- **Q8 / C1 / C2: values in the app repo.** It works, including the loop guards. It
  will still collide with branch protection on `main`, which was not tested.
- **Q4: the OpenShift version.** It decides whether "allow unconfined seccomp" is the
  whole SCC story or whether user namespaces are available to do better.
- **Q7: scale.** Every new repo triggers a scan of the whole org.

A lost Argo CD webhook cost about 5 minutes in one test (the poll is set to 3). That
is now caught within about a minute; see the end of this file.

Not tested in the lab, and worth a day each: branch protection against the pipeline's
commit, and concurrent builds of many apps.

## Added on 2026-12-18

Five of the weaknesses above were built out and tested. Details and reasons are in
`03-decisions.md`, D13 to D17.

| Was | Now | Worth carrying back? |
|---|---|---|
| Environments ran a tag | They run a digest taken from git; promotion copies the digest UAT ran (D13) | Yes, first. It is small and it is what makes "same image" true. |
| Each app owned a copy of the pipeline | One shared pipeline in `platform/pipelines`, called by a 20-line file (D14) | Yes. It is central patching, not enforcement. |
| A chart change reached prod at once | Prod runs a released charts tag; UAT follows `main` (D15) | Yes. |
| A lost webhook cost about 5 minutes and nobody knew | The service reconciles every 60 s and counts each time it had to (D17) | Yes, and alert on the counter. |
| Namespaces were empty shells | Quota, default limits, default-deny network policy, restricted pods, team binding, owned by a separate Argo CD project (D16) | The structure yes; the numbers and rules are placeholders. |

Three findings from this round that are not obvious from the design:

- **Gitea's registry deletes an image when its only tag is pushed over.** Pinning to
  a digest is not enough on its own: the pipeline must also store the image under its
  digest, or a pinned environment can lose the image it runs. Check how the product's
  registry behaves before relying on digests there.
- **A shared pipeline does not protect a shared secret.** Teams can add jobs to their
  own workflow file and read org secrets from them. What limits the damage is that
  nothing deploys by tag any more.
- **Unit tests did not catch a URL mismatch that a test against the real cluster did.**
  Argo CD and Gitea write the same repo URL differently (with and without `.git`).
  The lab-only tests under `test/platform/` exist for this kind of thing.

- **The reconcile loop hides a dead webhook.** One of my tests left the "repository
  created" webhook listening to the wrong event. Apps still got their namespaces,
  45 to 60 seconds late, and only a timing check noticed. Without an alert on the heal
  counter, a broken webhook would go unseen for as long as the loop keeps covering.

Measured in this round: with every webhook switched off, a new app's namespaces
appeared after 9 to 45 seconds and a values commit was applied after 23 to 30 seconds. A
chart change on `main` reached UAT in 1 second; prod moved 1 second after the pin did.

The test and ADO: see `08-e2e-in-ado.md`. The largest gap it found is in the product,
not the test: there is no way to remove an app, so the test needs broad rights to
clean up after itself.

Still not addressed: values live in the app repo (C1, C2), the API has no
authentication (C8), prod syncs automatically (C10), and nothing has run on OpenShift.
