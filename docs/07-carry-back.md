# What to carry back to the product

Written after the lab was built and tested on 2026-12-17. Everything here was observed
on the lab unless it says "not tested".

## It works, and it is fast

| Step | Measured |
|---|---|
| `POST /app` to both namespaces existing | 1 to 2 s |
| First build of a new app (no cache) to UAT serving it | about 95 s |
| Later push to `main` to UAT serving it | about 20 s (build 10 to 15 s, Argo CD 3 s, rollout 3 to 5 s) |
| Values commit to Argo CD applying it | 3 to 4 s |
| Promote call to prod serving the image | about 5 s |
| Whole lab from nothing | about 3 min |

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

5. **The pipeline's built-in token is enough for the write-back, and safe.** It can
   push the values commit, and Gitea does not start a run for pushes made with it.
   That removes the loop risk at the source. The path filter, `[skip ci]` and the tag
   rule are extra guards, not the mechanism.

6. **The built-in token cannot push images.** This is the weak spot. The lab uses one
   `ci-bot` token as an org secret, readable by every app's pipeline, so any app can
   overwrite any other app's image (C5). Deploy by digest, or track the upstream fix
   (Gitea pull requests 39070 and 39864), before this goes near production.

7. **Argo CD cannot hear about new Gitea repos on its own.** Its ApplicationSet webhook
   has no Gitea support. The bridge is small: Gitea sends "repository created" to
   app-factory, which sets one annotation on the ApplicationSet. It needs `patch` on
   that one object and nothing else. Values changes need no bridge: Argo CD accepts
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
| Images deployed by tag | By digest (the chart already accepts `image.digest`) |
| Both environments track the chart's `main` | Prod pinned to a chart tag (`chartRevision` is already per environment) |
| Bootstrap by shell script | However the platform is managed today |
| One runner, two jobs at a time | Several runners or autoscaling |

## Still open

From `05-open-questions.md`, none were answered by building. Three matter most before
copying this design:

- **Q8 / C1 / C2: values in the app repo.** It works, including the loop guards. It
  will still collide with branch protection on `main`, which was not tested.
- **Q4: the OpenShift version.** It decides whether "allow unconfined seccomp" is the
  whole SCC story or whether user namespaces are available to do better.
- **Q7: scale.** Every new repo triggers a scan of the whole org.

A lost Argo CD webhook cost about 5 minutes in one test (the poll is set to 3), so
webhook delivery is worth monitoring.

Not tested in the lab, and worth a day each: branch protection against the pipeline's commit, a shared pipeline through a reusable
workflow (C9), and concurrent builds of many apps.
