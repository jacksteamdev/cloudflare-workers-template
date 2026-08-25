// The typed client for apps/api. SERVER-ONLY BY CONSTRUCTION — it lives under
// `$lib/server`, which SvelteKit refuses to include in a browser bundle.
//
// That is the whole design: load functions and form actions run inside the web Worker,
// so they can reach api over the service binding. The browser never talks to api, which
// is why there is no /api/* proxy route, no CORS configuration, and no API client
// shipped to the client.
import { dev } from "$app/environment";
import { hc } from "hono/client";
import type { AppType } from "@myapp/api";

export const apiClient = (platform: App.Platform | undefined) => {
  // In dev the two Workers are separate processes (`wrangler dev` for api, `vite dev`
  // for web), so there is no service binding to resolve — go over HTTP instead. The
  // hostname below is arbitrary in production: the binding intercepts the request
  // before DNS is ever consulted.
  if (dev) return hc<AppType>("http://localhost:8787");

  const api = platform?.env.API;
  if (!api) throw new Error("API service binding is missing — check wrangler.jsonc");
  return hc<AppType>("http://api", { fetch: api.fetch.bind(api) });
};
