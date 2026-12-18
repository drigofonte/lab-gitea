import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { GiteaError } from "../src/gitea.js";

const cfg: Config = {
  port: 0, giteaUrl: "http://gitea", giteaToken: "t", webhookSecret: "hook-secret", appsOrg: "apps",
  templateOwner: "platform", templateRepo: "nextjs-template", workflowFile: "build.yaml",
  argoNamespace: "argocd", applicationSets: ["apps", "tenants"], chartsRepo: "platform/charts",
  reconcileSeconds: 0, reconcileGraceSeconds: 20, kubeApi: "", kubeTokenFile: "",
};
const digestOf = (tag: string) => (tag ? `sha256:${tag}` : "");
const values = (tag: string) => `app:\n  id: app-abc123\nimage:\n  repository: r\n  newTag: "${tag}"\n  digest: "${digestOf(tag)}"\n`;
const repo = {
  name: "app-abc123", description: "Expenses", htmlUrl: "http://gitea/apps/app-abc123",
  cloneUrl: "http://gitea/apps/app-abc123.git", createdAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T00:00:00Z",
};
/** Earlier versions of the UAT values file, newest first: commit sha -> tag it deployed. */
const uatHistory: Record<string, string> = { c3: "cccccccccccc", c2: "bbbbbbbbbbbb", c1: "aaaaaaaaaaaa" };

function setup(tags: { uat: string; prd: string }, overrides: Record<string, unknown> = {}) {
  const gitea = {
    generateRepo: vi.fn(async (name: string, description: string) => ({ ...repo, name, description })),
    getRepo: vi.fn(async (name: string) => (name === repo.name ? repo : null)),
    listRepos: vi.fn(async () => [repo, { ...repo, name: "not-an-app" }]),
    getFile: vi.fn(async (_r: string, path: string, ref = "main") => ({
      content: values(ref !== "main" ? uatHistory[ref]! : path.includes("uat") ? tags.uat : tags.prd),
      sha: "sha1",
    })),
    fileCommits: vi.fn(async () => Object.keys(uatHistory)),
    putFile: vi.fn(async () => "commit1"),
    dispatchBuild: vi.fn(async () => ({ runId: 7, url: "http://gitea/run/7" })),
    latestRun: vi.fn(async () => null),
    ...overrides,
  };
  const kube = { enabled: true, applicationStatus: vi.fn(async () => null), refreshApplicationSets: vi.fn(async () => {}) };
  const reconciler = { stats: { runs: 3, errors: 0, healedMissing: 1, healedStale: 2, lastSuccess: 1700000000 } };
  const app = createApp(cfg, gitea as never, kube as never, reconciler as never);
  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  return { app, gitea, kube, post };
}

describe("POST /app", () => {
  it("creates the repo with the display name as description and starts the first build", async () => {
    const { post, gitea } = setup({ uat: "", prd: "" });
    const res = await post("/app", { displayName: "Expenses" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toMatch(/^app-[a-z0-9]{6}$/);
    expect(body.namespaces).toEqual({ uat: `${body.id}-uat`, prd: `${body.id}-prd` });
    expect(body.firstBuild).toEqual({ runId: 7, url: "http://gitea/run/7" });
    expect(gitea.generateRepo).toHaveBeenCalledWith(body.id, "Expenses");
  });
  it("mints another ID when the first is taken", async () => {
    let calls = 0;
    const { post } = setup({ uat: "", prd: "" }, {
      generateRepo: vi.fn(async (name: string, description: string) => {
        if (++calls === 1) throw new GiteaError(409, "exists");
        return { ...repo, name, description };
      }),
    });
    expect((await post("/app", { displayName: "Expenses" })).status).toBe(201);
    expect(calls).toBe(2);
  });
  it("still returns 201, with a warning, when the build cannot be started", async () => {
    const { post } = setup({ uat: "", prd: "" }, { dispatchBuild: vi.fn(async () => { throw new GiteaError(500, "boom"); }) });
    const body = await (await post("/app", { displayName: "Expenses" })).json();
    expect(body.firstBuild).toBeNull();
    expect(body.warning).toContain("/build");
  });
  it("rejects a display name that could break the values file", async () => {
    const res = await post_invalid();
    expect(res.status).toBe(400);
    async function post_invalid() { return setup({ uat: "", prd: "" }).post("/app", { displayName: 'x" y' }); }
  });
});

describe("GET /app", () => {
  it("lists only repos that are app IDs", async () => {
    const body = await (await setup({ uat: "", prd: "" }).app.request("/app")).json();
    expect(body.apps.map((a: { id: string }) => a.id)).toEqual(["app-abc123"]);
  });
});

describe("POST /app/{id}/promote", () => {
  it("commits UAT's tag and digest to the prod values file", async () => {
    const { post, gitea } = setup({ uat: "bbbbbbbbbbbb", prd: "aaaaaaaaaaaa" });
    const res = await post("/app/app-abc123/promote", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: "app-abc123", from: "aaaaaaaaaaaa", to: "bbbbbbbbbbbb", digest: "sha256:bbbbbbbbbbbb", commit: "commit1",
    });
    const [, path, content, sha] = gitea.putFile.mock.calls[0] as unknown as string[];
    expect(path).toBe("k8s/values/dev/values_prd.yaml");
    expect(content).toContain('newTag: "bbbbbbbbbbbb"');
    expect(content).toContain('digest: "sha256:bbbbbbbbbbbb"');
    expect(sha).toBe("sha1");
  });
  it("works without a request body", async () => {
    expect((await setup({ uat: "bbbbbbbbbbbb", prd: "" }).post("/app/app-abc123/promote")).status).toBe(200);
  });
  it("promotes an older tag with the digest UAT ran it under, without asking the registry", async () => {
    const { post, gitea } = setup({ uat: "cccccccccccc", prd: "aaaaaaaaaaaa" });
    const body = await (await post("/app/app-abc123/promote", { tag: "bbbbbbbbbbbb" })).json();
    expect(body).toMatchObject({ to: "bbbbbbbbbbbb", digest: "sha256:bbbbbbbbbbbb" });
    expect(gitea.getFile).toHaveBeenCalledWith("app-abc123", "k8s/values/dev/values_uat.yaml", "c2");
  });
  it("returns 400, not 500, for a body that is not JSON", async () => {
    expect((await setup({ uat: "bbbbbbbbbbbb", prd: "" }).post("/app/app-abc123/promote", "{not json")).status).toBe(400);
  });
  it("returns 409 and commits nothing when UAT is empty", async () => {
    const { post, gitea } = setup({ uat: "", prd: "" });
    expect((await post("/app/app-abc123/promote", {})).status).toBe(409);
    expect(gitea.putFile).not.toHaveBeenCalled();
  });
  it("returns 409 when prod already has the tag", async () => {
    expect((await setup({ uat: "bbbbbbbbbbbb", prd: "bbbbbbbbbbbb" }).post("/app/app-abc123/promote", {})).status).toBe(409);
  });
  it("returns 404 and commits nothing for a tag UAT never ran", async () => {
    const { post, gitea } = setup({ uat: "cccccccccccc", prd: "" });
    expect((await post("/app/app-abc123/promote", { tag: "dddddddddddd" })).status).toBe(404);
    expect(gitea.putFile).not.toHaveBeenCalled();
  });
  it("returns 409 when the prod file changed underneath it", async () => {
    const { post } = setup({ uat: "bbbbbbbbbbbb", prd: "" }, { putFile: vi.fn(async () => { throw new GiteaError(409, "sha mismatch"); }) });
    expect((await post("/app/app-abc123/promote", {})).status).toBe(409);
  });
  it("returns 404 for an unknown app", async () => {
    expect((await setup({ uat: "", prd: "" }).post("/app/app-zzzzzz/promote", {})).status).toBe(404);
  });
});

describe("POST /hooks/gitea", () => {
  const event = JSON.stringify({ action: "created", repository: { name: "app-abc123", owner: { username: "apps" } } });
  const sig = createHmac("sha256", cfg.webhookSecret).update(event).digest("hex");

  it("asks Argo CD to scan when a repo is created in the apps org", async () => {
    const { post, kube } = setup({ uat: "", prd: "" });
    const res = await post("/hooks/gitea", event, { "X-Gitea-Event": "repository", "X-Gitea-Signature": sig });
    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(kube.refreshApplicationSets).toHaveBeenCalledTimes(1));
  });
  it("rejects a bad signature and does nothing", async () => {
    const { post, kube } = setup({ uat: "", prd: "" });
    expect((await post("/hooks/gitea", event, { "X-Gitea-Event": "repository", "X-Gitea-Signature": "00" })).status).toBe(401);
    expect(kube.refreshApplicationSets).not.toHaveBeenCalled();
  });
  it("ignores other events", async () => {
    const { post, kube } = setup({ uat: "", prd: "" });
    expect((await post("/hooks/gitea", event, { "X-Gitea-Event": "push", "X-Gitea-Signature": sig })).status).toBe(200);
    expect(kube.refreshApplicationSets).not.toHaveBeenCalled();
  });
});

describe("GET /app/{id}", () => {
  it("reports tag and digest per environment, and whether there is something to promote", async () => {
    const body = await (await setup({ uat: "bbbbbbbbbbbb", prd: "aaaaaaaaaaaa" }).app.request("/app/app-abc123")).json();
    expect(body.uat).toMatchObject({ namespace: "app-abc123-uat", tag: "bbbbbbbbbbbb", digest: "sha256:bbbbbbbbbbbb" });
    expect(body.prd).toMatchObject({ namespace: "app-abc123-prd", tag: "aaaaaaaaaaaa" });
    expect(body.promotable).toBe(true);
  });
});

describe("GET /metrics", () => {
  it("exposes how often the reconcile loop had to do a webhook's job", async () => {
    const text = await (await setup({ uat: "", prd: "" }).app.request("/metrics")).text();
    expect(text).toContain('app_factory_reconcile_heals_total{kind="missing_applications"} 1');
    expect(text).toContain('app_factory_reconcile_heals_total{kind="stale_application"} 2');
    expect(text).toContain("app_factory_reconcile_runs_total 3");
  });
});

describe("docs", () => {
  it("serves an OpenAPI document that lists the app endpoints but not the webhook", async () => {
    const doc = await (await setup({ uat: "", prd: "" }).app.request("/openapi.json")).json();
    expect(Object.keys(doc.paths).sort()).toEqual(["/app", "/app/{id}", "/app/{id}/build", "/app/{id}/promote"]);
  });
});
