import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { Gitea } from "./gitea.js";
import { Kube } from "./kube.js";
import { Reconciler } from "./reconcile.js";

const cfg = loadConfig();
const gitea = new Gitea(cfg);
const kube = new Kube(cfg);
const reconciler = new Reconciler(cfg, gitea, kube);

const server = serve({ fetch: createApp(cfg, gitea, kube, reconciler).fetch, port: cfg.port }, (info) => {
  console.log(`app-factory listening on :${info.port}, Gitea at ${cfg.giteaUrl}`);
  reconciler.start();
  if (cfg.reconcileSeconds > 0 && kube.enabled) console.log(`reconcile loop every ${cfg.reconcileSeconds}s`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    reconciler.stop();
    server.close(() => process.exit(0));
  });
}
