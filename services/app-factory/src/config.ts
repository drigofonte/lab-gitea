function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export interface Config {
  port: number;
  giteaUrl: string;
  giteaToken: string;
  webhookSecret: string;
  appsOrg: string;
  templateOwner: string;
  templateRepo: string;
  workflowFile: string;
  argoNamespace: string;
  /** ApplicationSets that scan Gitea for app repos. */
  applicationSets: string[];
  /** owner/name of the charts repo, to notice chart changes Argo CD has not picked up. */
  chartsRepo: string;
  /** Seconds between reconcile passes; 0 switches the loop off. */
  reconcileSeconds: number;
  /** How long a webhook gets to do its job before the reconcile loop steps in. */
  reconcileGraceSeconds: number;
  /** Kubernetes API base URL; empty disables the Argo CD features (local development). */
  kubeApi: string;
  kubeTokenFile: string;
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 8080),
    giteaUrl: required("GITEA_URL").replace(/\/$/, ""),
    giteaToken: required("GITEA_TOKEN"),
    webhookSecret: required("WEBHOOK_SECRET"),
    appsOrg: process.env.APPS_ORG ?? "apps",
    templateOwner: process.env.TEMPLATE_OWNER ?? "platform",
    templateRepo: process.env.TEMPLATE_REPO ?? "nextjs-template",
    workflowFile: process.env.WORKFLOW_FILE ?? "build.yaml",
    argoNamespace: process.env.ARGOCD_NAMESPACE ?? "argocd",
    applicationSets: (process.env.APPLICATIONSETS ?? "apps,tenants").split(",").map((s) => s.trim()).filter(Boolean),
    chartsRepo: process.env.CHARTS_REPO ?? "platform/charts",
    reconcileSeconds: Number(process.env.RECONCILE_SECONDS ?? 60),
    reconcileGraceSeconds: Number(process.env.RECONCILE_GRACE_SECONDS ?? 20),
    kubeApi: process.env.KUBE_API ?? (process.env.KUBERNETES_SERVICE_HOST ? "https://kubernetes.default.svc" : ""),
    kubeTokenFile: process.env.KUBE_TOKEN_FILE ?? "/var/run/secrets/kubernetes.io/serviceaccount/token",
  };
}

export const VALUES_PATHS = {
  uat: "k8s/values/dev/values_uat.yaml",
  prd: "k8s/values/dev/values_prd.yaml",
} as const;
export type Env = keyof typeof VALUES_PATHS;
