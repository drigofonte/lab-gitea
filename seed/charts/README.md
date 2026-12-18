# charts

The Helm charts the platform deploys for every App Factory app. App repos hold only
values; they never hold manifests.

| Chart | What it deploys | Argo CD project |
|---|---|---|
| `tenant/` | The namespace itself and its baseline: quota, default limits, network policy, team access | `tenants` |
| `app/` | The app: Deployment and Service, from the app repo's values file | `apps` |

UAT environments track `main`. Prod environments run a released tag (`v<version>`).
To release: bump `version` in both `Chart.yaml` files, push, tag, then move the prod pin.
