import { describe, expect, it, vi } from "vitest";
import type { Config } from "../src/config.js";
import type { ArgoApp } from "../src/kube.js";
import { Reconciler } from "../src/reconcile.js";

const cfg = {
  appsOrg: "apps", chartsRepo: "platform/charts", applicationSets: ["apps", "tenants"],
  reconcileSeconds: 60, reconcileGraceSeconds: 20,
} as Config;

const NOW = Date.parse("2026-12-18T12:00:00Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
const CHARTS = "http://gitea/platform/charts.git";

const repo = (name: string, createdSecondsAgo: number, updatedSecondsAgo = createdSecondsAgo) => ({
  name, description: "", htmlUrl: "", cloneUrl: `http://gitea/apps/${name}.git`,
  createdAt: ago(createdSecondsAgo), updatedAt: ago(updatedSecondsAgo),
});

/** The four Applications of one app, all having seen the given commits. */
function appsOf(id: string, seen: { repo: string; charts: string }, prodChart = "v0.2.0"): ArgoApp[] {
  const app = (env: string, rev: string): ArgoApp => ({
    name: `${id}-${env}`, appId: id,
    sources: [
      { repoURL: CHARTS, targetRevision: rev, seenRevision: seen.charts },
      // As in the real cluster: Argo CD writes the app repo without ".git", Gitea with it.
      { repoURL: `http://gitea/apps/${id}`, targetRevision: "main", seenRevision: seen.repo },
    ],
  });
  const tenant = (env: string, rev: string): ArgoApp => ({
    name: `${id}-${env}-tenant`, appId: id, sources: [{ repoURL: CHARTS, targetRevision: rev, seenRevision: seen.charts }],
  });
  return [app("uat", "main"), app("prd", prodChart), tenant("uat", "main"), tenant("prd", prodChart)];
}

function setup(opts: {
  repos: ReturnType<typeof repo>[];
  apps: ArgoApp[];
  heads?: Record<string, string>;
  chartsUpdatedSecondsAgo?: number;
  withValues?: boolean;
}) {
  const gitea = {
    appsOrg: "apps",
    repoUrl: (r: string) => `http://gitea/${r}.git`,
    listRepos: vi.fn(async () => opts.repos),
    getFile: vi.fn(async () => (opts.withValues === false ? null : { content: "", sha: "s" })),
    headOf: vi.fn(async (r: string) => opts.heads?.[r] ?? "head"),
    repoUpdatedAt: vi.fn(async () => ago(opts.chartsUpdatedSecondsAgo ?? 86_400)),
  };
  const kube = {
    enabled: true,
    listApplications: vi.fn(async () => opts.apps),
    refreshApplicationSets: vi.fn(async () => {}),
    refreshApplication: vi.fn(async () => {}),
  };
  return { gitea, kube, reconciler: new Reconciler(cfg, gitea as never, kube as never, () => NOW) };
}

describe("Reconciler", () => {
  it("does nothing, and looks nothing up, when everything is in place and quiet", async () => {
    const { reconciler, kube, gitea } = setup({
      repos: [repo("app-aaaaaa", 86_400)],
      apps: appsOf("app-aaaaaa", { repo: "head", charts: "head" }),
    });
    expect(await reconciler.runOnce()).toEqual({ missing: [], stale: [] });
    expect(kube.refreshApplicationSets).not.toHaveBeenCalled();
    expect(kube.refreshApplication).not.toHaveBeenCalled();
    expect(gitea.headOf).not.toHaveBeenCalled();
  });

  it("asks Argo CD to scan when an app repo has no Applications", async () => {
    const { reconciler, kube } = setup({ repos: [repo("app-aaaaaa", 120)], apps: [] });
    expect((await reconciler.runOnce()).missing).toEqual(["app-aaaaaa"]);
    expect(kube.refreshApplicationSets).toHaveBeenCalledTimes(1);
    expect(reconciler.stats.healedMissing).toBe(1);
  });

  it("asks Argo CD to scan when only the tenant Applications are missing", async () => {
    const apps = appsOf("app-aaaaaa", { repo: "head", charts: "head" }).filter((a) => !a.name.endsWith("-tenant"));
    const { reconciler } = setup({ repos: [repo("app-aaaaaa", 120)], apps });
    expect((await reconciler.runOnce()).missing).toEqual(["app-aaaaaa"]);
  });

  it("leaves a repo created seconds ago to the webhook", async () => {
    const { reconciler, kube } = setup({ repos: [repo("app-aaaaaa", 5)], apps: [] });
    expect((await reconciler.runOnce()).missing).toEqual([]);
    expect(kube.refreshApplicationSets).not.toHaveBeenCalled();
  });

  it("ignores repos Argo CD ignores: no values files, or not an app ID", async () => {
    const a = setup({ repos: [repo("app-aaaaaa", 120)], apps: [], withValues: false });
    expect((await a.reconciler.runOnce()).missing).toEqual([]);
    const b = setup({ repos: [repo("some-other-repo", 120)], apps: [] });
    expect((await b.reconciler.runOnce()).missing).toEqual([]);
  });

  it("refreshes the Applications that have not seen a push to the app repo", async () => {
    const { reconciler, kube } = setup({
      repos: [repo("app-aaaaaa", 86_400, 60)],
      apps: appsOf("app-aaaaaa", { repo: "old", charts: "head" }),
      heads: { "apps/app-aaaaaa": "new" },
    });
    expect((await reconciler.runOnce()).stale.sort()).toEqual(["app-aaaaaa-prd", "app-aaaaaa-uat"]);
    expect(kube.refreshApplication).toHaveBeenCalledTimes(2);
    expect(reconciler.stats.healedStale).toBe(2);
  });

  it("leaves a push made seconds ago to the webhook", async () => {
    const { reconciler, kube } = setup({
      repos: [repo("app-aaaaaa", 86_400, 5)],
      apps: appsOf("app-aaaaaa", { repo: "old", charts: "head" }),
      heads: { "apps/app-aaaaaa": "new" },
    });
    expect((await reconciler.runOnce()).stale).toEqual([]);
    expect(kube.refreshApplication).not.toHaveBeenCalled();
  });

  it("after a chart change, refreshes what follows main and leaves what is pinned to a tag", async () => {
    const { reconciler } = setup({
      repos: [repo("app-aaaaaa", 86_400)],
      apps: appsOf("app-aaaaaa", { repo: "head", charts: "old-chart" }),
      heads: { "platform/charts": "new-chart" },
      chartsUpdatedSecondsAgo: 60,
    });
    expect((await reconciler.runOnce()).stale.sort()).toEqual(["app-aaaaaa-uat", "app-aaaaaa-uat-tenant"]);
  });

  it("does not touch an Application that has never synced", async () => {
    const { reconciler } = setup({
      repos: [repo("app-aaaaaa", 86_400, 60)],
      apps: appsOf("app-aaaaaa", { repo: "", charts: "" }),
      heads: { "apps/app-aaaaaa": "new" },
    });
    expect((await reconciler.runOnce()).stale).toEqual([]);
  });
});
