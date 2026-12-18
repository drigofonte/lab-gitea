import { VALUES_PATHS, type Config } from "./config.js";
import type { Gitea } from "./gitea.js";
import { APP_ID_PATTERN } from "./ids.js";
import type { Kube } from "./kube.js";

/** Counters for /metrics. Every heal means a webhook did not do its job. */
export interface ReconcileStats {
  runs: number;
  errors: number;
  healedMissing: number;
  healedStale: number;
  lastSuccess: number; // unix seconds, 0 if never
}

export interface ReconcileResult {
  /** App repos whose Applications did not exist; Argo CD was asked to scan. */
  missing: string[];
  /** Applications that had not seen the newest commit; Argo CD was asked to look again. */
  stale: string[];
}

/** How far back a push is still this loop's business. */
const LOOKBACK_MS = 30 * 60 * 1000;

/** Argo CD and Gitea write the same repo with and without ".git"; compare them without. */
export const sameRepoKey = (url: string): string => url.replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();

const PARTS = (id: string) => [`${id}-uat`, `${id}-prd`, `${id}-uat-tenant`, `${id}-prd-tenant`];

/**
 * Catches what a lost webhook would have done. Normally Gitea's webhooks make Argo CD
 * act within seconds, and this finds nothing to do. When a webhook is lost, this
 * notices within one pass, where Argo CD's own polling takes minutes.
 *
 * It keeps no state: each pass compares Gitea (what should be) with Argo CD (what is).
 *   1. An app repo without its Applications    -> ask Argo CD to scan Gitea.
 *   2. An Application that has not seen the newest commit of a branch it follows
 *      -> ask Argo CD to look at that Application again.
 * Changes younger than the grace period are left to the webhook.
 */
export class Reconciler {
  readonly stats: ReconcileStats = { runs: 0, errors: 0, healedMissing: 0, healedStale: 0, lastSuccess: 0 };
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private cfg: Config,
    private gitea: Gitea,
    private kube: Kube,
    private now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.cfg.reconcileSeconds <= 0 || !this.kube.enabled) return;
    this.timer = setInterval(() => void this.tick(), this.cfg.reconcileSeconds * 1000);
    this.timer.unref();
  }
  stop(): void {
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.running) return; // a slow pass must not overlap the next
    this.running = true;
    try {
      const { missing, stale } = await this.runOnce();
      if (missing.length) console.warn(`reconcile: no Applications for ${missing.join(", ")}; asked Argo CD to scan (a "repository created" webhook was missed)`);
      if (stale.length) console.warn(`reconcile: ${stale.join(", ")} had not seen the newest commit; asked Argo CD to refresh (a push webhook was missed)`);
    } catch (err) {
      this.stats.errors++;
      console.error("reconcile failed", err);
    } finally {
      this.running = false;
    }
  }

  async runOnce(): Promise<ReconcileResult> {
    this.stats.runs++;
    const graceMs = this.cfg.reconcileGraceSeconds * 1000;
    const settled = (iso: string) => this.now() - Date.parse(iso) > graceMs;

    const [repos, apps] = await Promise.all([this.gitea.listRepos(), this.kube.listApplications()]);
    const appRepos = repos.filter((r) => APP_ID_PATTERN.test(r.name));
    const existing = new Set(apps.map((a) => a.name));

    // 1. Repos without Applications. Only repos that hold both values files count:
    //    Argo CD ignores the others on purpose.
    const missing: string[] = [];
    for (const repo of appRepos) {
      if (!settled(repo.createdAt) || PARTS(repo.name).every((n) => existing.has(n))) continue;
      const [uat, prd] = await Promise.all([
        this.gitea.getFile(repo.name, VALUES_PATHS.uat),
        this.gitea.getFile(repo.name, VALUES_PATHS.prd),
      ]);
      if (uat && prd) missing.push(repo.name);
    }
    if (missing.length) await this.kube.refreshApplicationSets();

    // 2. Applications behind a branch they follow. The newest commit is looked up only
    //    for repos pushed to recently: older misses are caught by Argo CD's own polling.
    const recent = (iso: string) => settled(iso) && this.now() - Date.parse(iso) < LOOKBACK_MS;
    const heads = new Map<string, string | null>(); // repo (see sameRepoKey) -> newest commit on main
    const charts = await this.gitea.repoUpdatedAt(this.cfg.chartsRepo);
    if (charts && recent(charts)) {
      heads.set(sameRepoKey(this.gitea.repoUrl(this.cfg.chartsRepo)), await this.gitea.headOf(this.cfg.chartsRepo));
    }
    for (const repo of appRepos) {
      if (recent(repo.updatedAt)) heads.set(sameRepoKey(repo.cloneUrl), await this.gitea.headOf(`${this.gitea.appsOrg}/${repo.name}`));
    }
    const stale = apps
      .filter((app) =>
        app.sources.some((s) => {
          if (s.targetRevision !== "main") return false; // tags do not move
          const head = heads.get(sameRepoKey(s.repoURL));
          return !!head && s.seenRevision !== "" && s.seenRevision !== head;
        }),
      )
      .map((app) => app.name);
    await Promise.all(stale.map((name) => this.kube.refreshApplication(name)));

    this.stats.healedMissing += missing.length;
    this.stats.healedStale += stale.length;
    this.stats.lastSuccess = Math.floor(this.now() / 1000);
    return { missing, stale };
  }
}

/** Prometheus text format. */
export function renderMetrics(s: ReconcileStats): string {
  return [
    "# HELP app_factory_reconcile_runs_total Reconcile passes started.",
    "# TYPE app_factory_reconcile_runs_total counter",
    `app_factory_reconcile_runs_total ${s.runs}`,
    "# HELP app_factory_reconcile_errors_total Reconcile passes that failed.",
    "# TYPE app_factory_reconcile_errors_total counter",
    `app_factory_reconcile_errors_total ${s.errors}`,
    "# HELP app_factory_reconcile_heals_total Times the reconcile loop had to do a webhook's job. Alert when this grows.",
    "# TYPE app_factory_reconcile_heals_total counter",
    `app_factory_reconcile_heals_total{kind="missing_applications"} ${s.healedMissing}`,
    `app_factory_reconcile_heals_total{kind="stale_application"} ${s.healedStale}`,
    "# HELP app_factory_reconcile_last_success_timestamp_seconds When the last pass finished without error.",
    "# TYPE app_factory_reconcile_last_success_timestamp_seconds gauge",
    `app_factory_reconcile_last_success_timestamp_seconds ${s.lastSuccess}`,
    "",
  ].join("\n");
}
