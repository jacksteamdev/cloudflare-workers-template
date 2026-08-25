// The api Worker.
//
// It has no route and no workers.dev subdomain (see wrangler.jsonc): the ONLY way in is
// the `API` service binding held by the web Worker. That is why there is no auth
// middleware here — the network topology is the boundary.
//
// This Worker also exists so that Durable Objects, `scheduled()` cron handlers,
// WorkerEntrypoint RPC and Workflows have somewhere to live: SvelteKit's
// adapter-cloudflare compiles apps/web into a generated `_worker.js` that cannot carry
// named exports (sveltejs/kit#13692, still open). Add those here, not there.
import { Hono } from "hono";
import { todosRoutes } from "./todos.ts";
import type { Env } from "./env.ts";

const app = new Hono<{ Bindings: Env }>()
  .get("/health", (c) => c.json({ ok: true } as const))
  .route("/todos", todosRoutes);

export type AppType = typeof app;
export default app;
