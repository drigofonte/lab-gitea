import { readFile } from "node:fs/promises";
import type { Config } from "./config.js";

/** One source of an Argo CD Application, with the commit Argo CD last compared against. */
export interface AppSource {
  repoURL: string;
  targetRevision: string;
  /** Commit Argo CD last looked at for this source; empty if it has not synced yet. */
  seenRevision: string;
}
export interface ArgoApp {
  name: string;
  appId: string;
  sources: AppSource[];
}

export interface ArgoStatus {
  sync: string;
  health: string;
  images: string[];
}

/**
 * What app-factory does with the Kubernetes API: read Argo CD Applications, and nudge
 * Argo CD (scan Gitea for repos now, look at this Application's git sources now).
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

  /** Every Application that belongs to an App Factory app. */
  async listApplications(): Promise<ArgoApp[]> {
    if (!this.enabled) return [];
    const res = await this.call(
      "GET",
      `/apis/argoproj.io/v1alpha1/namespaces/${this.cfg.argoNamespace}/applications?labelSelector=app-factory%2Fapp-id`,
    );
    if (!res.ok) throw new Error(`Kubernetes API ${res.status} listing Applications`);
    const list = (await res.json()) as any;
    return (list.items as any[]).map((app) => {
      // A multi-source Application reports `revisions`, a single-source one `revision`.
      const specs: any[] = app.spec.sources ?? [app.spec.source];
      const seen: string[] = app.status?.sync?.revisions ?? [app.status?.sync?.revision ?? ""];
      return {
        name: app.metadata.name,
        appId: app.metadata.labels["app-factory/app-id"],
        sources: specs.map((s, i) => ({ repoURL: s.repoURL, targetRevision: s.targetRevision, seenRevision: seen[i] ?? "" })),
      };
    });
  }

  private async annotate(kind: "applications" | "applicationsets", name: string, annotations: Record<string, string>) {
    const res = await this.call(
      "PATCH",
      `/apis/argoproj.io/v1alpha1/namespaces/${this.cfg.argoNamespace}/${kind}/${name}`,
      { metadata: { annotations } },
      "application/merge-patch+json",
    );
    if (!res.ok) throw new Error(`Kubernetes API ${res.status} patching ${kind}/${name}: ${await res.text()}`);
  }

  /** Makes Argo CD look at an Application's git sources again, now. */
  async refreshApplication(name: string): Promise<void> {
    if (!this.enabled) return;
    await this.annotate("applications", name, { "argocd.argoproj.io/refresh": "normal" });
  }

  /** Makes the ApplicationSet controller scan Gitea for app repos again, now. */
  async refreshApplicationSets(): Promise<void> {
    if (!this.enabled) return;
    await Promise.all(
      this.cfg.applicationSets.map((name) =>
        this.annotate("applicationsets", name, { "argocd.argoproj.io/application-set-refresh": "true" }),
      ),
    );
  }
}
