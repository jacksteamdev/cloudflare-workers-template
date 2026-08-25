import { defineConfig } from "@playwright/test";

// BASE_URL is set by deploy-preview.yml to the deployed PR preview. When it is absent
// (a developer running `bun run test:e2e` locally) we boot a production build under
// wrangler instead — that is `dev:edge`, real workerd, so local e2e matches CI's
// runtime rather than the Node-backed `vite dev` path.
const baseURL = process.env.BASE_URL;

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.{ts,js}",
  use: { baseURL: baseURL ?? "http://localhost:4173" },
  // A preview URL is remote and shared; retry once to absorb cold starts.
  retries: baseURL ? 1 : 0,
  ...(baseURL
    ? {}
    : {
        webServer: {
          command: "bun run build && bunx wrangler dev --port 4173",
          port: 4173,
          reuseExistingServer: true,
        },
      }),
});
