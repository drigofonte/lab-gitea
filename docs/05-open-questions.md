# Open questions for Rodrigo

None of these blocks the build. Each has the default the lab will use if it stays
unanswered. Answers that change the design should be given before the phase named.

| # | Question | Default in the lab | Needed by |
|---|---|---|---|
| Q1 | The brief puts both files under `k8s/values/dev/`: a `dev` folder holding `uat` and `prd` values. Is that the real App Factory layout, or should it be `k8s/values/values_uat.yaml`? | Kept as written. | Phase 2 |
| Q2 | `newTag` is a Kustomize word. In your real values files, what is the exact key path (for example `image.newTag`, or under a per-container key), and is the repository in the same file? | `image.repository` and `image.newTag`. | Phase 2 |
| Q3 | Should the app ID contain a readable part, for example `app-expenses-k3f9`? Random IDs are safe but hard to recognise in `kubectl get ns`. | Random only: `app-k3f9x2`. | Phase 5 |
| Q4 | Which OpenShift version will the Gitea runners be on? Rootless builds are straightforward from 4.20 (user namespaces, `nested-container` SCC) and need a custom SCC before that. This decides whether the lab should also prove Buildah. | BuildKit rootless only. | Phase 0 |
| Q5 | What should decommissioning an app do: archive the repo, delete the namespaces, keep the images? Who may trigger it? | Not built. Removing a repo leaves Applications and namespaces in place. | After the lab |
| Q6 | Do you want real URLs per app and environment (`app-x-uat.localtest.me`) in the lab? It means adding a Gateway API or ingress controller; ingress-nginx is retired. | No. `make open` port-forwards. | Phase 6 |
| Q7 | How many app repos does the real App Factory have, and how fast must a new app get its namespaces? Every webhook-triggered refresh scans the whole org, so this decides whether that is cheap enough in the product (D8). | Webhook-triggered scan, 5-minute backstop. | After the lab |
| Q8 | Is keeping values in the app repo a hard requirement, or inherited from ADO? A separate config repo removes the pipeline's commit to `main` and the conflict with branch protection (C1, C2). | Values in the app repo, as in the brief. | Before carrying back |
| Q9 | Today, does anything besides the image tag differ per app in the values (replicas, env vars, secrets, routes)? The lab's template sets only the image; the chart also accepts `replicas`, `port` and `resources`. If apps need secrets, how they reach the namespace is a design of its own. | Image only. | Phase 2 |
| Q10 | The namespace baseline is now built (quota, default limits, default-deny network policy, Pod Security `restricted`, team role binding). What should the real numbers be, which egress do apps need, and which group naming does your identity provider use? | Placeholder sizes; no egress; group `<id>-team`. | Before carrying back |
| Q11 | Answered by the build: only a tag UAT actually ran can be promoted, with the digest it ran under (D13). Say so if any tag in the registry should be promotable. | Only what UAT ran. | Answered |
