# Build plan

> **Historical.** This is the plan as written on 2026-12-17, before anything was
> built. The lab has since changed: file names, the pipeline's location, the charts
> and several steps differ. Do not build from this file. `00-handoff.md` and
> `02-design.md` describe the lab as it is.

For the agent (Fable or Opus) that builds the lab. Read `01` to `03` first; `02-design.md`
is the specification.

## Rules for the builder

- Work phase by phase. Do not start a phase until the previous phase's "done when"
  check passes when run from a clean state.
- Every phase ends with a `make` target and a commit.
- Everything must be idempotent: `make up` twice in a row succeeds and changes nothing
  the second time.
- Pin every version in `versions.env`. No `latest`.
- Never touch the `openvoid-local` kind cluster, the `kind-registry` container, or
  host ports 80, 443 and 5001. Always pass `--name lab-gitea` to kind and
  `--context kind-lab-gitea` to kubectl and helm.
- Secrets (tokens, passwords) are generated at bootstrap into Kubernetes Secrets and
  into a git-ignored `.lab/` directory. None are committed.
- If a phase 0 check fails, use the fallback listed. If the fallback also fails, stop
  and write what happened in `docs/06-build-log.md`; do not invent a third design.
- Keep `docs/06-build-log.md`: one entry per phase with what was verified, what
  differed from the plan, and any decision changed. If the design changes, update
  `02-design.md` and `03-decisions.md` in the same commit.
- The host is arm64. Every image built or pulled must be arm64 or multi-arch.

## Phase 0: prove the risky facts

Small throwaway experiments on a real `lab-gitea` cluster with Gitea and one runner.
Nothing here needs to be tidy; the results decide details of later phases. Record each
result in the build log.

| # | Check | If it fails |
|---|---|---|
| V1 | Chart 12.7.0 runs Gitea 28.4.0 (image tag override) with SQLite, no PostgreSQL or Valkey, Actions and packages enabled. | Use chart 13.0.0-rc. If that fails, use the chart's default Gitea and re-run V2 to V5 against it. |
| V2 | In a workflow, the job token with `permissions: contents: write` can push a commit to `main`, and that push starts no new run. A push to the registry with the job token fails; with a `ci-bot` token that has package write it succeeds. | If the job token cannot push to `main`, give `ci-bot` write on code and rely on `paths-ignore` and `[skip ci]`. If the job token can push packages after all, drop `ci-bot`. |
| V3 | `POST /repos/platform/<template>/generate` expands `${REPO_NAME}` and `${REPO_DESCRIPTION}` in files listed in `.gitea/template`; Actions is enabled on the generated repo; no run starts. | If Actions is off on new repos, app-factory enables it through the repo edit API. If a run does start, drop the dispatch call. |
| V4 | `POST /repos/{owner}/{repo}/actions/workflows/build.yaml/dispatches` with `{"ref":"main"}` starts a run on a freshly generated repo and returns run details with `?return_run_details=true`. | Start the first build with an empty commit pushed by `factory-bot` to a non-ignored path. |
| V5 | `on.push.paths-ignore: ['k8s/**']` and `[skip ci]` both suppress runs. | Rely on the job-token rule and the tag rule (D7). |
| V6 | A Gitea-type org webhook to `http://argocd-server.argocd.svc/api/webhook` with the secret in `webhook.gogs.secret` refreshes an Application within 10 seconds of a push. Gitea needs `webhook.ALLOWED_HOST_LIST` to include the cluster's private addresses. | Try a Gogs-type webhook in Gitea. If neither works, set Argo CD's `timeout.reconciliation` to 30s and tell Rodrigo: this breaks D8. Also confirm that the pipeline's values commit, pushed with the job token, still fires the push webhook. |
| V12 | Setting `argocd.argoproj.io/application-set-refresh: "true"` on the ApplicationSet makes the SCM Provider generator re-scan Gitea at once (a new repo appears as Applications within 10 seconds with `requeueAfterSeconds: 300`). Also record which Gitea webhook event fires when a repo is generated from a template, and whether its files are readable when it fires. | If the annotation does not force a re-scan, have the receiver restart the reconcile another way (for example a no-op change to the ApplicationSet spec). If nothing works, fall back to a 30-second re-scan and tell Rodrigo: this breaks D8. |
| V7 | The single URL works from all three places: `curl` on the host, `curl` in a pod (CoreDNS rewrite; Service port 30080), and `crictl pull` on the node of an image pushed to `gitea.localtest.me:30080` (anonymous, plain HTTP via `hosts.toml`). Also `docker login` and the token flow from a pod. | Node cannot reach 127.0.0.1:30080: point the `hosts.toml` host entry at `http://<node IP>:30080`. No internet DNS: add `gitea.localtest.me` to the node's `/etc/hosts` and tell the user to add it to the Mac's. |
| V8 | Runner job pods: a job on label `lab:kubernetes://<image>` runs checkout and a shell step in an unprivileged pod. | Use host mode (`lab:host`) in the runner's own container. |
| V9 | Rootless BuildKit builds and pushes a small image from inside the job environment chosen in V8, without `privileged`. Record the exact `securityContext` and flags needed. | Try Buildah (`--isolation chroot`, `vfs`). If no rootless builder works without privilege, stop and report: this contradicts R12 and is Rodrigo's call. |
| V10 | ApplicationSet SCM Provider for Gitea with `pathsExist` and `cloneProtocol: https` finds a repo and exposes `.repository` and `.url`; a multi-source Application with `$values` from that repo syncs. | If `pathsExist` misbehaves, select with `repositoryMatch: ^app-`. |
| V11 | With `applicationsSync: create-update` (or the equivalent policy in this version), deleting a repo leaves its Applications and namespaces in place. | Record the behaviour and flag it in the build log. |

Done when: every row has a recorded result and the design docs reflect any fallback
taken. Then `make down` and start clean.

## Phase 1: cluster and Gitea

- `cluster/kind-config.yaml`: one node, `extraPortMappings` for 30080, 30081 and
  30082, all on `listenAddress: 127.0.0.1`.
- CoreDNS rewrite and the node's `hosts.toml` (from V7).
- Namespace `services`. Gitea by Helm: `ROOT_URL`, Service port 30080 with NodePort
  30080, SQLite, persistence on, Actions and packages on, self-registration off, admin
  from a generated Secret.
- `make cluster`, `make gitea`.

Done when: `curl -fsS http://gitea.localtest.me:30080/api/healthz` passes from the host
and from a pod.

## Phase 2: seed Gitea

`bootstrap/seed.sh`, idempotent, using the admin API:

- Orgs `platform` and `apps` (public). Users `factory-bot`, `argocd-bot`, `ci-bot`
  with teams giving exactly the access in design section 4. A token for each, stored as
  Kubernetes Secrets.
- Org secret `REGISTRY_TOKEN` (and `REGISTRY_USER`) on `apps`.
- Push `seed/app-chart` to `platform/app-chart` and `seed/nextjs-template` to
  `platform/nextjs-template`; mark the latter as a template.
- Runner registration token into a Secret.

Also in this phase, write the two seed directories:

- `seed/app-chart`: as design section 6. `helm lint` and `helm template` pass with an
  empty and a non-empty `newTag`.
- `seed/nextjs-template`: as design section 5. Next.js with `output: 'standalone'`, a
  home page that shows id, display name, env and tag from env vars, a `/api/health`
  route, and a non-root multi-stage Dockerfile. `docker build` succeeds on the host.

Done when: both repos are visible in Gitea and `make seed` twice is a no-op.

## Phase 3: runner and pipeline

- `platform/runner/Dockerfile` for the job image; build and `kind load`.
- Runner by Helm chart, DinD off, mode from V8, security context from V9. If job
  pods: a ServiceAccount and Role in `services` for pods, pods/exec, pods/log and
  secrets.
- `.gitea/workflows/build.yaml` and `ci/build-image.sh` in the template, as design
  section 5.

Done when, on a repo generated by hand from the template: dispatching the workflow
produces `apps/<repo>:<tag>` in the registry and a commit setting `newTag` in
`values_uat.yaml`; that commit starts no second run; re-running the workflow builds
nothing and commits nothing; a commit that only touches `k8s/` starts no run.

## Phase 4: Argo CD

- Helm install into `argocd`, server on NodePort 30081 in insecure (HTTP) mode,
  admin password in `.lab/`.
- `repo-creds` Secret, the SCM token Secret, AppProject `apps`, ApplicationSet `apps`
  as design section 7, with the keep-on-removal policy from V11.
- Org webhook on `apps` for push events to Argo CD (from V6); the seed script
  creates it. `requeueAfterSeconds: 300` on the SCM generator.

Done when: the hand-made repo from phase 3 gets two Applications and two namespaces
within 15 seconds of the refresh annotation being set by hand; UAT runs the built image; prod has only the ConfigMap; setting
`newTag` in `values_prd.yaml` by hand rolls prod out within 30 seconds; an Application
manifest in project `apps` aimed at namespace `services` is rejected.

## Phase 5: app-factory

- `services/app-factory`: Hono, `@hono/zod-openapi`, Scalar at `/docs`, endpoints as
  design section 8. A small typed Gitea client; no Gitea SDK is needed.
- Unit tests for ID minting, display-name validation and the promote rules, with the
  Gitea client faked. Write the tests first.
- Dockerfile (non-root), build, `kind load`, Deployment and Service (NodePort 30082),
  ServiceAccount with read on `applications.argoproj.io` in `argocd`.
- `POST /hooks/gitea` as in design sections 7 and 8: verify the HMAC signature,
  ignore events that are not a repo creation in `apps`, poll the contents API for both
  values files for up to 30 seconds, then patch the annotation. A Role in `argocd`
  limited to `patch` on the ApplicationSet named `apps`. The seed script creates the
  second org webhook (repository events) pointing at
  `http://app-factory.services.svc/hooks/gitea` with a generated secret. Unit-test
  signature checking and event filtering.
- ID collision: on `409` from generate, mint a new ID, up to 5 times.
- If dispatch fails after the repo is created, return `201` with a warning field and
  the app in a state where `POST /app/{id}/build` (add this endpoint) can retry. Do not
  delete the repo.

Done when: the flow in phase 6's script passes when driven by hand from `/docs`.

## Phase 6: end to end, and the extras

- `test/e2e.sh` (`make demo`): create an app; assert both namespaces exist within 20 seconds (this proves the webhook path, since the backstop poll is 5 minutes); wait for UAT
  to serve the first tag; push a change to the app's home page; wait for UAT to serve
  the new tag while prod still serves nothing, and assert Argo CD began syncing within
  15 seconds of the values commit; promote; assert prod serves the same
  tag as UAT; push again; assert UAT moves and prod does not; promote the older tag
  explicitly and assert `409` or success according to the rules. Print timings for
  each step.
- `make open APP= ENV=`, `make status`.
- Top-level `README.md`: prerequisites, `make up`, URLs and credentials, the demo, and
  how to tear down.
- Check C9: can the template's workflow call a reusable workflow in `platform`? Record
  the answer; adopt it only if it works without extra credentials.
- `docs/07-carry-back.md`: what was learned that matters for the product. At least:
  the security context the build needed, measured timings (provision to namespaces,
  push to UAT, promote to prod), every lab-only shortcut and its replacement, and
  answers found for the questions in `05-open-questions.md`.

Done when: from no cluster at all, `make up && make demo` passes twice in a row.

## Things that will bite

- **Gitea webhooks to in-cluster hosts** are blocked unless `webhook.ALLOWED_HOST_LIST`
  allows private addresses. Gitea 28 also routes git egress through an allow-list.
- **Gitea 28 ignores `[server] DOMAIN`.** Set `ROOT_URL`.
- **The registry token URL** is derived from the request's Host header, so every client
  must use `gitea.localtest.me:30080`, never the Service name.
- **`/v2` must be at the host root.** Do not put Gitea under a sub-path.
- **containerd `hosts.toml`** goes in a directory named with the port:
  `/etc/containerd/certs.d/gitea.localtest.me:30080/`. No containerd restart and no
  `containerdConfigPatches` are needed on this kind version.
- **Runner v6 removed the built-in checkout.** `actions/checkout` is fetched from
  github.com by default, and it needs Node in the job image.
- **SCM generator defaults to SSH clone URLs.** Set `cloneProtocol: https`.
- **ApplicationSet with `goTemplate: true`** uses `{{ .repository }}`, and the
  `$values` path must start the string.
- **Helm 4** is on the host. Check chart install flags against it, not Helm 3 habits.
- **Next.js standalone** needs `HOSTNAME=0.0.0.0` in the container, or the readiness
  probe fails.
- **Memory.** Docker Desktop has about 16 GB shared with another cluster. Keep Gitea's
  database and cache embedded and Argo CD at one replica with Dex and notifications off.
