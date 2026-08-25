// drizzle-kit is used for ONE thing here: turning packages/shared's table definitions
// into SQL migration files. Applying them is `wrangler d1 migrations apply`, never
// `drizzle-kit migrate` — wrangler owns the migrations table and the local/remote split,
// and mixing the two leaves D1 with two disagreeing ideas of what has been applied.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "../../packages/shared/src/schema.ts",
  out: "./migrations",
  dialect: "sqlite",
  driver: "d1-http",
  verbose: true,
  strict: true,
});
