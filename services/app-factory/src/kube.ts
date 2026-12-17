import { readFile } from "node:fs/promises";
import type { Config } from "./config.js";

export interface ArgoStatus {
  sync: string;
  health: string;
  images: string[];
}

/**
 * The two things app-factory does with the Kubernetes API: read Argo CD Application
 * status, and ask the ApplicationSet controller to scan Gitea now.
 * The cluster CA is trusted through NODE_EXTRA_CA_CERTS (set in the Deployment).
 */
export class Kube {
  constructor(private cfg: Config) {}

  get enabled(): boolean {
    return this.cfg.kubeApi !== "";
  }

  private async call(method: string, path: string, body?: unknown, contentType?: string): Promise<Response> {
    const token = (await readFile(this.cfg.kubeTokenFile, "utf8")).trim();
    return fetch(`${this.cfg.kubeApi}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(contentType ? { "Content-Type": contentType } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async applicationStatus(name: string): Promise<ArgoStatus | null> {
    if (!this.enabled) return null;
    const res = await this.call(
      "GET",
      `/apis/argoproj.io/v1alpha1/namespaces/${this.cfg.argoNamespace}/applications/${name}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Kubernetes API ${res.status} reading Application ${name}`);
    const app = (await res.json()) as any;
    return {
      sync: app.status?.sync?.status ?? "Unknown",
      health: app.status?.health?.status ?? "Unknown",
      images: app.status?.summary?.images ?? [],
    };
  }

  /** Makes the ApplicationSet controller re-run its generators (scan Gitea) immediately. */
  async refreshApplicationSet(): Promise<void> {
    if (!this.enabled) return;
    const res = await this.call(
      "PATCH",
      `/apis/argoproj.io/v1alpha1/namespaces/${this.cfg.argoNamespace}/applicationsets/${this.cfg.applicationSet}`,
      { metadata: { annotations: { "argocd.argoproj.io/application-set-refresh": "true" } } },
      "application/merge-patch+json",
    );
    if (!res.ok) throw new Error(`Kubernetes API ${res.status} refreshing ApplicationSet: ${await res.text()}`);
  }
}
