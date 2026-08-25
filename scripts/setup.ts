#!/usr/bin/env bun
// `bun run setup` — turns this template into a project.
//
// Three phases, each independently skippable, because they need different things:
//   1. RENAME     — pure text, works offline, always safe to re-run.
//   2. PROVISION  — needs a logged-in wrangler. Creates D1 + R2, writes the ids back.
//   3. SLICE      — deletes the `todos` example.
//
// The placeholder guards in the deploy workflows stay in place afterwards regardless:
// they key off the literal database_id `00000000-...`, so a repo that skips phase 2 still
// has green CI with every deploy politely inert.

import { $ } from "bun";

const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const TOKEN = "myapp";

const ask = async (question: string, fallback = "") => {
  process.stdout.write(question);
  const line = (await new Response(Bun.stdin.stream()).text()).split("\n")[0] ?? "";
  return line.trim() || fallback;
};

const confirm = async (question: string) =>
  ["y", "yes"].includes((await ask(`${question} [y/N] `)).toLowerCase());

// Worker names are DNS labels — they become hostnames. Reject anything that would only
// fail later, at deploy time, with a much worse error message.
const validName = (name: string) => /^[a-z][a-z0-9-]{1,52}[a-z0-9]$/.test(name);

const trackedTextFiles = async () => {
  const out = await $`git ls-files`.text();
  return out
    .split("\n")
    .filter(Boolean)
    .filter((f) => !/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|lock)$/.test(f));
};

const rename = async (name: string) => {
  let changed = 0;
  for (const file of await trackedTextFiles()) {
    const before = await Bun.file(file)
      .text()
      .catch(() => null);
    if (before === null || !before.includes(TOKEN)) continue;
    await Bun.write(file, before.replaceAll(TOKEN, name));
    changed++;
  }
  console.log(`  renamed ${TOKEN} → ${name} in ${changed} files`);
};

const wranglerAuthed = async () => {
  const r = await $`npx wrangler whoami`.quiet().nothrow();
  return r.exitCode === 0;
};

/** Returns the new database's uuid, or null if creation failed. */
const createD1 = async (dbName: string) => {
  const r = await $`npx wrangler d1 create ${dbName}`.quiet().nothrow();
  const text = r.stdout.toString() + r.stderr.toString();
  // Re-running setup should not be destructive: if it already exists, look it up.
  const found = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  if (found) return found[0];

  const list = await $`npx wrangler d1 list --json`.quiet().nothrow();
  if (list.exitCode !== 0) return null;
  const existing = JSON.parse(list.stdout.toString()).find(
    (d: { name: string; uuid: string }) => d.name === dbName,
  );
  return existing?.uuid ?? null;
};

/** Replaces the Nth placeholder id — production first, then staging. */
const writeDatabaseId = async (configPath: string, ids: string[]) => {
  let text = await Bun.file(configPath).text();
  for (const id of ids) text = text.replace(PLACEHOLDER_ID, id);
  await Bun.write(configPath, text);
};

const deleteSlice = async () => {
  const paths = [
    "apps/api/src/todos.ts",
    "apps/api/seed.sql",
    "apps/web/src/routes/todos",
    "apps/web/e2e/todos.e2e.ts",
    "packages/shared/src/schema.test.ts",
    "apps/api/migrations",
  ];
  for (const p of paths) await $`rm -rf ${p}`.quiet().nothrow();

  // The schema cannot simply be deleted — everything imports it. Leave a stub that still
  // demonstrates the two conventions that are easy to get wrong.
  await Bun.write(
    "packages/shared/src/schema.ts",
    `import { createInsertSchema, createSelectSchema } from 'drizzle-arktype'
import { sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// Define your tables here. Two conventions worth keeping — see CLAUDE.md for why:
//
//   1. Timestamps are ISO text, never \`integer({ mode: 'timestamp' })\`. Timestamp mode
//      derives type.Date, which serialises to a string and makes the client's inferred
//      type a lie.
//   2. Every insert/update schema needs .onUndeclaredKey('reject'), or a client can set
//      columns you never exposed — including the primary key.
//
// export const things = sqliteTable('things', {
//   id: integer().primaryKey({ autoIncrement: true }),
//   name: text().notNull(),
//   createdAt: text('created_at').notNull().default(sql\`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))\`),
// })
//
// export const Thing = createSelectSchema(things)
// export const NewThing = createInsertSchema(things).omit('id', 'createdAt').onUndeclaredKey('reject')
`,
  );

  // api/index.ts still routes /todos; strip it back to just the health check.
  const index = "apps/api/src/index.ts";
  const src = await Bun.file(index).text();
  await Bun.write(
    index,
    src
      .replace(/import \{ todosRoutes \}.*\n/, "")
      .replace(/\n\s*\.route\('\/todos', todosRoutes\)/, ""),
  );

  console.log(`  removed the example slice`);
  console.log(`  NOTE: migrations were deleted with it — run \`bun run db:generate\` once`);
  console.log(`        you have defined a table, or the first deploy applies nothing.`);
};

// ── run ───────────────────────────────────────────────────────────────────────

const argName = process.argv[2];
const name = argName ?? (await ask("Project name (lowercase, hyphens): "));

if (!validName(name)) {
  console.error(`\n"${name}" is not a valid Worker name.`);
  console.error("Use lowercase letters, digits and hyphens; start with a letter.");
  process.exit(1);
}

console.log(`\n▸ Renaming`);
await rename(name);

console.log(`\n▸ Provisioning Cloudflare resources`);
if (!(await wranglerAuthed())) {
  console.log("  wrangler is not logged in — skipping.");
  console.log("  Run `npx wrangler login`, then `bun run setup` again to provision.");
} else if (await confirm(`  Create D1 databases and R2 buckets for "${name}"?`)) {
  const prod = await createD1(name);
  const staging = await createD1(`${name}-staging`);
  if (prod && staging) {
    await writeDatabaseId("apps/api/wrangler.jsonc", [prod, staging]);
    console.log(`  D1: ${name} (${prod})`);
    console.log(`  D1: ${name}-staging (${staging})`);
  } else {
    console.log("  Could not resolve both database ids — edit apps/api/wrangler.jsonc by hand.");
  }
  for (const bucket of [`${name}-media`, `${name}-media-staging`]) {
    await $`npx wrangler r2 bucket create ${bucket}`.quiet().nothrow();
    console.log(`  R2: ${bucket}`);
  }
}

console.log(`\n▸ Example slice`);
if (await confirm("  Delete the `todos` example slice?")) await deleteSlice();
else console.log("  Kept. Files carrying a DELETE ME header are the ones to remove later.");

console.log(`
▸ Next steps

  Secrets:
    gh secret set CLOUDFLARE_API_TOKEN
    gh secret set CLAUDE_CODE_OAUTH_TOKEN
    # optional — lets the release PR trigger its own checks:
    gh secret set RELEASE_APP_CLIENT_ID
    gh secret set RELEASE_APP_PRIVATE_KEY

  Git hooks (from the MAIN checkout, never a worktree — lefthook#1398):
    bunx lefthook install

  Branch protection — ci-ok and e2e-ok are the two statuses to require:
    gh api -X PUT repos/:owner/${name}/branches/main/protection \\
      -F required_status_checks[strict]=true \\
      -f 'required_status_checks[contexts][]=ci-ok' \\
      -f 'required_status_checks[contexts][]=e2e-ok' \\
      -F enforce_admins=false \\
      -F required_pull_request_reviews[required_approving_review_count]=0 \\
      -F restrictions=null

  Then: bun install && bun run db:migrate:local && bun run dev
`);
