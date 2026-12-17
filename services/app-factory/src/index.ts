import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const cfg = loadConfig();
const server = serve({ fetch: createApp(cfg).fetch, port: cfg.port }, (info) => {
  console.log(`app-factory listening on :${info.port}, Gitea at ${cfg.giteaUrl}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
