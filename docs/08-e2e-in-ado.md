# The end-to-end test, and running it from Azure DevOps

The platform team will develop in ADO and needs to run this test from an ADO pipeline
against an environment where apps live in Gitea. This is an evaluation of
`test/e2e.sh` for that use, what was changed to make it fit, and what is still in the
way.

## Verdict

The first version of the script was a lab demo: it proved the flow, but it could only
run inside this repo, on this machine, with the lab's admin credentials, and it left
an app behind on every run. It was rewritten on 2026-12-18. The current script can be
copied into another repo and run from a pipeline. It has been run against the lab in
that mode (`make e2e`); it has not been run from ADO, because the lab has none.

## What was wrong, and what was done

| Problem in the first version | Now |
|---|---|
| Sourced lab scripts and read tokens from `.lab/`. | Needs nothing from this repo. Everything comes from environment variables, listed at the top of the script. `test/lab-env.sh` supplies them for the lab. |
| Pushed code changes as `gitea_admin` with the admin password. | Uses one token of a dedicated test user (`e2e-bot` in the lab). |
| Hard-wired to the `kind-lab-gitea` kubectl context. | Uses the current context, or `KUBE_CONTEXT`. |
| Left a repo, two namespaces and images behind on every run. | Removes them on exit, pass or fail. `E2E_KEEP=1` keeps them. |
| Output was coloured text only. | Also writes JUnit XML (`E2E_JUNIT`) for ADO's test results tab, and uses ADO's log commands for sections and errors when it runs there. |
| On failure it printed one line and stopped. | Prints the app's state, the Argo CD Applications with their messages, pods and events of both namespaces, and the end of the pipeline log. |
| Timing limits were fixed laptop numbers. | `E2E_TIMEOUT_SCALE` stretches every limit. `E2E_LATENCY=0` turns the "within seconds" limits into "eventually". |
| Could only read an app's page with `kubectl exec`. | `APP_URL_TEMPLATE` makes it use HTTP once apps have routes. |
| The step that creates an Argo CD Application needs high privileges. | `E2E_PRIVILEGED=0` skips it and reports it as skipped. |
| Asserted the tag an environment reports, which comes from an env var, not the image. | Asserts the page content, the digest in the Deployment, and the image ID of the running container. |

It also covers what was added on 2026-12-18: the namespace baseline, digest pinning,
"prod runs the digest UAT ran", and a promotion after someone has pushed another
image over the tag. That last check found a real defect (see D13).

## What it needs in ADO

- **Network.** The agent must reach app-factory, Gitea and the cluster's Kubernetes
  API. Microsoft-hosted agents cannot reach in-cluster services, so this means a
  self-hosted agent pool, or running the test inside the cluster (see below).
- **Tools on the agent.** bash, curl, jq, kubectl. It runs on bash 3.2 and newer.
- **A Gitea test user and token** with scopes `write:repository` and `write:package`,
  able to push to app repos, delete the test's repo and delete its images. In the lab
  that user is an owner of the `apps` org, which is more than it should have in a
  shared environment.
- **Kubernetes access.** Read namespaces; in the app's namespaces read deployments,
  pods, quotas and network policies. Without `APP_URL_TEMPLATE`, also `exec` into the
  app's pods. For clean-up, delete the app's namespaces and its Argo CD Applications.
  For step 7, create and delete one Application in the Argo CD namespace.
- **Time.** 2 to 4 minutes on the lab, depending on the build cache. Allow 30 in the
  pipeline.

`test/azure-pipelines.example.yml` shows the wiring. It is an example that has not
been run.

**Running inside the cluster.** If a self-hosted agent with that much network access
is not wanted, the alternative is to package the script and its four tools as a
container image and run it as a Kubernetes Job in the target cluster; the ADO pipeline
then only needs to create the Job, wait for it and collect the JUnit file. That also
replaces the agent's kubectl credentials with the Job's service account. It was not
built here.

## What is still in the way

In order of how much it will matter:

1. **There is no way to remove an app through the product.** The test cleans up by
   deleting the repo, the Argo CD Applications, the namespaces and the images
   directly, which is why it needs such broad access. Once the App Factory has a
   decommission flow (Q5), the test should call that and lose those permissions.

2. **Clean-up does not run if the agent is killed.** A cancelled or timed-out
   pipeline leaves the app behind. Test apps are named `E2E <timestamp>`, so a
   scheduled sweep that removes old ones is easy to add, and needed.

3. **The test knows the template.** It edits `src/app/page.tsx`, looks for
   `<p id="message">`, and reads `/api/health` on port 3000. If the template changes
   shape, the test breaks. That contract should be written down next to the template,
   or the test should bring its own minimal app.

4. **It stops at the first failure.** Later checks are not reported at all, so the
   number of tests in ADO's results changes from run to run and trend charts will
   look odd. The steps depend on each other, so this is hard to avoid in this shape.

5. **The "within seconds" limits were tuned on an idle laptop.** They are what proves
   the webhooks work, so they are worth keeping, but expect to set
   `E2E_TIMEOUT_SCALE` on a shared cluster.

6. **Concurrent test runs were not tried.** Each run does three image builds. Builds
   of one app queue behind each other; the lab's single runner takes two jobs at a
   time. Two test runs at once should be safe (each has its own app) and will compete
   for those two slots.

7. **The registry check is Gitea-specific.** Step 6 overwrites a tag by talking to
   the registry API as Gitea implements it. It is skipped when `GITEA_USER` is unset.

8. **It is 320 lines of bash.** That is about the limit of what stays readable. If
   the suite grows (failure paths, several apps, concurrency), move it to a test
   framework the platform team already uses, keeping the same checks.

## What it does not test

- A failing build, a failing deployment, or a rollback after one.
- Two pushes in quick succession, or two apps building at once.
- Branch protection on `main`.
- Anything specific to OpenShift: SCCs, routes, the internal registry.
- Lost webhooks and chart pinning. Those are covered by `test/platform/*.sh`, which
  are lab-only on purpose: they switch off every webhook and push to the shared
  charts repo, so they must not run against an environment other people use.
