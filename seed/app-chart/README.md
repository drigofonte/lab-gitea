# app-chart

The one Helm chart every App Factory app is deployed with. App repos hold only values
(`k8s/values/dev/values_uat.yaml`, `values_prd.yaml`); Argo CD combines them with this
chart. A change here reaches every app.
