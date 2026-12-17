import type { Config } from "./config.js";

export class GiteaError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RepoFile {
  content: string;
  sha: string;
}
export interface RepoSummary {
  name: string;
  description: string;
  htmlUrl: string;
  createdAt: string;
}
export interface RunSummary {
  id: number;
  status: string;
  conclusion: string | null;
  url: string;
  startedAt: string | null;
}

/** The small part of the Gitea API that app-factory uses. */
export class Gitea {
  constructor(private cfg: Config) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${this.cfg.giteaUrl}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `token ${this.cfg.giteaToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.call(method, path, body);
    if (!res.ok) throw new GiteaError(res.status, `Gitea ${method} ${path} failed: ${res.status} ${await res.text()}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  private toSummary(r: any): RepoSummary {
    return { name: r.name, description: r.description ?? "", htmlUrl: r.html_url, createdAt: r.created_at };
  }

  /** Creates apps/<name> from the template. Throws GiteaError 409 if the name is taken. */
  async generateRepo(name: string, description: string): Promise<RepoSummary> {
    const { templateOwner, templateRepo, appsOrg } = this.cfg;
    const repo = await this.json<any>("POST", `/repos/${templateOwner}/${templateRepo}/generate`, {
      owner: appsOrg,
      name,
      description,
      private: false,
      git_content: true,
    });
    return this.toSummary(repo);
  }

  async getRepo(name: string): Promise<RepoSummary | null> {
    const res = await this.call("GET", `/repos/${this.cfg.appsOrg}/${name}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new GiteaError(res.status, `Gitea repo lookup failed: ${res.status}`);
    return this.toSummary(await res.json());
  }

  async listRepos(): Promise<RepoSummary[]> {
    const all: RepoSummary[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.json<any[]>("GET", `/orgs/${this.cfg.appsOrg}/repos?limit=50&page=${page}`);
      all.push(...batch.map((r) => this.toSummary(r)));
      if (batch.length < 50) return all;
    }
  }

  async getFile(repo: string, path: string): Promise<RepoFile | null> {
    const res = await this.call("GET", `/repos/${this.cfg.appsOrg}/${repo}/contents/${path}?ref=main`);
    if (res.status === 404) return null;
    if (!res.ok) throw new GiteaError(res.status, `Gitea file read failed: ${res.status}`);
    const file = (await res.json()) as { content: string; sha: string };
    return { content: Buffer.from(file.content, "base64").toString("utf8"), sha: file.sha };
  }

  /** Commits a new version of a file. `sha` is the version being replaced: a stale one is rejected. */
  async putFile(repo: string, path: string, content: string, sha: string, message: string): Promise<string> {
    const out = await this.json<any>("PUT", `/repos/${this.cfg.appsOrg}/${repo}/contents/${path}`, {
      branch: "main",
      sha,
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
    });
    return out.commit.sha as string;
  }

  async dispatchBuild(repo: string): Promise<{ runId: number; url: string }> {
    const out = await this.json<any>(
      "POST",
      `/repos/${this.cfg.appsOrg}/${repo}/actions/workflows/${this.cfg.workflowFile}/dispatches?return_run_details=true`,
      { ref: "main" },
    );
    return { runId: out.workflow_run_id, url: out.html_url };
  }

  async latestRun(repo: string): Promise<RunSummary | null> {
    const out = await this.json<any>("GET", `/repos/${this.cfg.appsOrg}/${repo}/actions/runs?limit=1`);
    const run = out.workflow_runs?.[0];
    if (!run) return null;
    return {
      id: run.id,
      status: run.status,
      conclusion: run.conclusion ?? null,
      url: run.html_url,
      startedAt: run.started_at ?? null,
    };
  }

  /** True if the container image apps/<repo>:<tag> is in the registry. */
  async imageExists(repo: string, tag: string): Promise<boolean> {
    const res = await this.call(
      "GET",
      `/packages/${this.cfg.appsOrg}/container/${encodeURIComponent(repo)}/${encodeURIComponent(tag)}`,
    );
    if (res.status === 404) return false;
    if (!res.ok) throw new GiteaError(res.status, `Gitea package lookup failed: ${res.status}`);
    return true;
  }
}
