import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { HTTPException } from "hono/http-exception";
import { VALUES_PATHS, type Config, type Env } from "./config.js";
import { Gitea, GiteaError, type RepoSummary } from "./gitea.js";
import { APP_ID_PATTERN, isValidDisplayName, mintAppId } from "./ids.js";
import { Kube } from "./kube.js";
import { decidePromotion } from "./promote.js";
import { Reconciler, renderMetrics } from "./reconcile.js";
import { readImage, writeImage, type Image } from "./values.js";
import { createdRepoName, isValidSignature } from "./webhook.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- schemas
const ErrorSchema = z.object({ error: z.string(), message: z.string() }).openapi("Error");

const IdParam = z.object({
  id: z.string().regex(APP_ID_PATTERN).openapi({ param: { name: "id", in: "path" }, example: "app-k3f9x2" }),
});

const AppSummarySchema = z
  .object({
    id: z.string().openapi({ example: "app-k3f9x2" }),
    displayName: z.string().openapi({ example: "Expenses" }),
    repoUrl: z.string(),
    createdAt: z.string(),
  })
  .openapi("AppSummary");

const EnvStatusSchema = z
  .object({
    namespace: z.string().openapi({ example: "app-k3f9x2-uat" }),
    tag: z.string().openapi({ description: "image.newTag in the values file: the commit the image was built from. Empty means nothing is deployed.", example: "a0ab6e1a5597" }),
    digest: z.string().openapi({ description: "image.digest in the values file: the exact image the environment runs.", example: "sha256:9797…5395" }),
    argo: z
      .object({ sync: z.string(), health: z.string(), images: z.array(z.string()) })
      .nullable()
      .openapi({ description: "State of the Argo CD Application, or null if Argo CD has not created it yet." }),
  })
  .openapi("EnvStatus");

const RunSchema = z
  .object({ id: z.number(), status: z.string(), conclusion: z.string().nullable(), url: z.string(), startedAt: z.string().nullable() })
  .openapi("PipelineRun");

const AppDetailSchema = AppSummarySchema.extend({
  uat: EnvStatusSchema,
  prd: EnvStatusSchema,
  promotable: z.boolean().openapi({ description: "True when UAT runs an image that prod does not." }),
  latestRun: RunSchema.nullable(),
}).openapi("AppDetail");

const CreateAppSchema = z
  .object({
    displayName: z
      .string()
      .refine(isValidDisplayName, "3 to 50 characters: letters, digits, single spaces and - _ . only")
      .openapi({ example: "Expenses" }),
  })
  .openapi("CreateApp");

const CreatedAppSchema = AppSummarySchema.extend({
  namespaces: z.object({ uat: z.string(), prd: z.string() }),
  firstBuild: z
    .object({ runId: z.number(), url: z.string() })
    .nullable()
    .openapi({ description: "The first pipeline run. Null if it could not be started; POST /app/{id}/build retries." }),
  warning: z.string().optional(),
}).openapi("CreatedApp");

const PromoteSchema = z
  .object({
    tag: z
      .string()
      .regex(/^[a-f0-9]{12}$/)
      .optional()
      .openapi({
        description: "The tag you tested. It must be one UAT ran. Leave out to promote whatever UAT runs right now.",
        example: "a0ab6e1a5597",
      }),
  })
  .openapi("Promote");

const PromotedSchema = z
  .object({
    id: z.string(),
    from: z.string().openapi({ description: "What prod ran before. Empty if nothing." }),
    to: z.string(),
    digest: z.string().openapi({ description: "The exact image prod now runs: the one UAT ran under that tag." }),
    commit: z.string(),
  })
  .openapi("Promoted");

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const errorResponse = (description: string) => json(ErrorSchema, description);

// ---------------------------------------------------------------- app
export function createApp(cfg: Config, gitea = new Gitea(cfg), kube = new Kube(cfg), reconciler = new Reconciler(cfg, gitea, kube)) {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        const message = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
        return c.json({ error: "invalid_request", message }, 400);
      }
    },
  });

  app.onError((err, c) => {
    // Raised by Hono itself, for example for a body that is not valid JSON.
    if (err instanceof HTTPException) return c.json({ error: "invalid_request", message: err.message }, err.status);
    console.error(err);
    const status = err instanceof GiteaError ? 502 : 500;
    return c.json({ error: status === 502 ? "gitea_error" : "internal_error", message: err.message }, status);
  });

  const summary = (r: RepoSummary) => ({ id: r.name, displayName: r.description, repoUrl: r.htmlUrl, createdAt: r.createdAt });
  const namespaces = (id: string) => ({ uat: `${id}-uat`, prd: `${id}-prd` });

  async function readValues(id: string, env: Env) {
    const file = await gitea.getFile(id, VALUES_PATHS[env]);
    if (!file) throw new GiteaError(404, `${VALUES_PATHS[env]} is missing in ${id}`);
    return file;
  }

  /**
   * The image UAT ran under `tag`, from the history of the UAT values file (newest 50
   * changes). Null if UAT never ran it. The registry is deliberately not asked: a tag
   * there can be pushed over, the history cannot.
   */
  async function imageUatRan(id: string, tag: string): Promise<Image | null> {
    for (const sha of await gitea.fileCommits(id, VALUES_PATHS.uat, 50)) {
      const file = await gitea.getFile(id, VALUES_PATHS.uat, sha);
      if (!file) continue;
      const image = readImage(file.content);
      if (image.tag === tag) return image;
    }
    return null;
  }

  /** Waits until a freshly generated repo has its content. Generation is not instant. */
  async function waitForValues(id: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [uat, prd] = await Promise.all([gitea.getFile(id, VALUES_PATHS.uat), gitea.getFile(id, VALUES_PATHS.prd)]);
      if (uat && prd) return true;
      await sleep(500);
    }
    return false;
  }

  // ---- POST /app
  app.openapi(
    createRoute({
      method: "post",
      path: "/app",
      tags: ["Apps"],
      summary: "Create an app",
      description:
        "Mints an app ID, creates its repo in Gitea from the Next.js template and starts the first build. " +
        "Argo CD then creates the `-uat` and `-prd` namespaces, and UAT gets the first image when the build finishes.",
      request: { body: { required: true, content: { "application/json": { schema: CreateAppSchema } } } },
      responses: {
        201: json(CreatedAppSchema, "The app was created."),
        400: errorResponse("The request is not valid."),
        502: errorResponse("Gitea refused or failed."),
      },
    }),
    async (c) => {
      const { displayName } = c.req.valid("json");
      let repo: RepoSummary | undefined;
      for (let attempt = 0; attempt < 5 && !repo; attempt++) {
        try {
          repo = await gitea.generateRepo(mintAppId(), displayName);
        } catch (err) {
          if (!(err instanceof GiteaError && err.status === 409)) throw err; // 409: ID taken, mint another
        }
      }
      if (!repo) throw new Error("Could not find a free app ID after 5 attempts");

      let firstBuild: { runId: number; url: string } | null = null;
      let warning: string | undefined;
      try {
        if (!(await waitForValues(repo.name, 15_000))) throw new Error("the repo content did not appear within 15 seconds");
        firstBuild = await gitea.dispatchBuild(repo.name);
      } catch (err) {
        warning = `The repo exists but the first build was not started (${(err as Error).message}). Retry with POST /app/${repo.name}/build.`;
      }
      return c.json({ ...summary(repo), namespaces: namespaces(repo.name), firstBuild, ...(warning ? { warning } : {}) }, 201);
    },
  );

  // ---- GET /app
  app.openapi(
    createRoute({
      method: "get",
      path: "/app",
      tags: ["Apps"],
      summary: "List apps",
      responses: { 200: json(z.object({ apps: z.array(AppSummarySchema) }), "Every app, newest first.") },
    }),
    async (c) => {
      const repos = (await gitea.listRepos()).filter((r) => APP_ID_PATTERN.test(r.name));
      repos.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return c.json({ apps: repos.map(summary) }, 200);
    },
  );

  // ---- GET /app/{id}
  app.openapi(
    createRoute({
      method: "get",
      path: "/app/{id}",
      tags: ["Apps"],
      summary: "Show one app",
      description: "What each environment is set to run, what Argo CD reports, and the latest pipeline run.",
      request: { params: IdParam },
      responses: { 200: json(AppDetailSchema, "The app."), 404: errorResponse("No such app.") },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const repo = await gitea.getRepo(id);
      if (!repo) return c.json({ error: "not_found", message: `No app ${id}.` }, 404);
      const ns = namespaces(id);
      const [uatFile, prdFile, uatArgo, prdArgo, latestRun] = await Promise.all([
        gitea.getFile(id, VALUES_PATHS.uat),
        gitea.getFile(id, VALUES_PATHS.prd),
        kube.applicationStatus(ns.uat),
        kube.applicationStatus(ns.prd),
        gitea.latestRun(id),
      ]);
      const none: Image = { tag: "", digest: "" };
      const uat = uatFile ? readImage(uatFile.content) : none;
      const prd = prdFile ? readImage(prdFile.content) : none;
      return c.json(
        {
          ...summary(repo),
          uat: { namespace: ns.uat, ...uat, argo: uatArgo },
          prd: { namespace: ns.prd, ...prd, argo: prdArgo },
          promotable: uat.tag !== "" && (uat.tag !== prd.tag || uat.digest !== prd.digest),
          latestRun,
        },
        200,
      );
    },
  );

  // ---- POST /app/{id}/build
  app.openapi(
    createRoute({
      method: "post",
      path: "/app/{id}/build",
      tags: ["Apps"],
      summary: "Start a build",
      description: "Runs the app's pipeline on `main`. Pushes to `main` do this by themselves; use this to retry.",
      request: { params: IdParam },
      responses: {
        202: json(z.object({ runId: z.number(), url: z.string() }), "The run was started."),
        404: errorResponse("No such app."),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      if (!(await gitea.getRepo(id))) return c.json({ error: "not_found", message: `No app ${id}.` }, 404);
      return c.json(await gitea.dispatchBuild(id), 202);
    },
  );

  // ---- POST /app/{id}/promote
  app.openapi(
    createRoute({
      method: "post",
      path: "/app/{id}/promote",
      tags: ["Apps"],
      summary: "Promote to prod",
      description:
        "Sets prod to an image UAT ran; nothing is rebuilt. Send the `tag` you tested: " +
        "without it, prod gets whatever UAT runs at this moment, which may be newer than what you tested. " +
        "Prod is pinned to the image's digest as UAT ran it, so it is the same image even if the tag was pushed over since.",
      request: { params: IdParam, body: { required: false, content: { "application/json": { schema: PromoteSchema } } } },
      responses: {
        200: json(PromotedSchema, "Prod was set to the tag."),
        400: errorResponse("The request is not valid."),
        404: errorResponse("No such app, or UAT never ran that tag."),
        409: errorResponse("Nothing to promote: UAT is empty, prod already has the tag, or another promotion won the race."),
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const requestedTag = c.req.valid("json")?.tag;
      if (!(await gitea.getRepo(id))) return c.json({ error: "not_found", message: `No app ${id}.` }, 404);

      const [uatFile, prdFile] = await Promise.all([readValues(id, "uat"), readValues(id, "prd")]);
      const uat = readImage(uatFile.content);
      const prd = readImage(prdFile.content);
      const fromHistory = requestedTag && requestedTag !== uat.tag ? await imageUatRan(id, requestedTag) : undefined;
      const decision = decidePromotion({ uat, prd, requestedTag, fromHistory });
      if (!decision.ok) {
        return c.json({ error: decision.code, message: decision.message }, decision.code === "never_in_uat" ? 404 : 409);
      }
      const { image } = decision;
      try {
        const commit = await gitea.putFile(
          id,
          VALUES_PATHS.prd,
          writeImage(prdFile.content, image),
          prdFile.sha,
          `Promote ${image.tag} to prd\n\nImage: ${image.digest || "(no digest recorded)"}`,
        );
        return c.json({ id, from: decision.from.tag, to: image.tag, digest: image.digest, commit }, 200);
      } catch (err) {
        // The file changed between our read and our write: someone else promoted.
        if (err instanceof GiteaError && (err.status === 409 || err.status === 422)) {
          return c.json({ error: "conflict", message: "The prod values changed while promoting. Check the app and retry." }, 409);
        }
        throw err;
      }
    },
  );

  // ---- POST /hooks/gitea (not in the API docs: it is called by Gitea, not by people)
  app.post("/hooks/gitea", async (c) => {
    const raw = await c.req.text();
    if (!isValidSignature(raw, c.req.header("x-gitea-signature"), cfg.webhookSecret)) {
      return c.json({ error: "bad_signature", message: "The webhook signature does not match." }, 401);
    }
    const repo = createdRepoName(c.req.header("x-gitea-event"), JSON.parse(raw), cfg.appsOrg);
    if (!repo) return c.json({ status: "ignored" }, 200);

    // Answer Gitea now; do the waiting in the background. Scanning before the values
    // files exist would find nothing, so wait for them first.
    void (async () => {
      const ready = await waitForValues(repo, 30_000);
      await kube.refreshApplicationSets();
      console.log(`new repo ${repo}: asked Argo CD to scan${ready ? "" : " (values files not seen yet)"}`);
    })().catch((err) => console.error(`new repo ${repo}: could not ask Argo CD to scan`, err));
    return c.json({ status: "accepted", repo }, 202);
  });

  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/metrics", (c) => c.text(renderMetrics(reconciler.stats)));

  // ---- docs
  app.doc("/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "App Factory",
      version: "0.1.0",
      description:
        "Creates apps and promotes them to prod.\n\n" +
        "1. `POST /app` creates the app. Wait for the first build (a few minutes).\n" +
        "2. `GET /app/{id}` shows what UAT and prod run.\n" +
        "3. Push to the app's repo: UAT follows automatically.\n" +
        "4. `POST /app/{id}/promote` puts the tested image in prod.",
    },
  });
  app.get("/docs", Scalar({ url: "/openapi.json", pageTitle: "App Factory API" }));
  app.get("/", (c) => c.redirect("/docs"));

  return app;
}
