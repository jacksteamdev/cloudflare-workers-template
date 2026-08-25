# CLAUDE.md

Human-facing setup lives in `README.md`. This file is the working contract for agents.

## Project shape

```
apps/web          SvelteKit 2 + Svelte 5 (runes) + adapter-cloudflare + Tailwind v4.
                  Worker `myapp`. The FRONT DOOR — owns the public hostname and is
                  the only thing the browser talks to.
apps/api          Hono. Worker `myapp-api`. No route, no workers.dev, no preview URL.
                  Reachable ONLY through web's `API` service binding. Owns D1 + R2.
packages/shared   Drizzle tables + the arktype types derived from them. No runtime
                  behaviour; both apps import from here.
```

Browser → web Worker → (service binding) → api Worker → D1 / R2.

**Why `apps/api` is not optional.** `adapter-cloudflare` compiles apps/web into a generated
`_worker.js` that **cannot carry named exports** — so Durable Objects, `scheduled()` cron
handlers, `WorkerEntrypoint` RPC and Workflows cannot live in web at all
(`sveltejs/kit#13692`, open; PR #16705 still a draft). Put them in api.

## Local dev

| Command                    | What it does                                           |
| -------------------------- | ------------------------------------------------------ |
| `bun run dev`              | Both Workers, one Ctrl-C. api :8787, web :5173.        |
| `bun run dev:edge`         | web built and run under `wrangler dev` — real workerd. |
| `bun run db:migrate:local` | Apply migrations to the Miniflare D1.                  |

**`bun run dev` does not run web in workerd.** api does (`wrangler dev`), but web runs under
Node via `vite dev` with adapter-cloudflare's `platformProxy`. SvelteKit is not among the
Cloudflare Vite plugin's supported frameworks. So a runtime-dependent bug can pass `dev` and
fail `dev:edge` or production — when something is strange, try `dev:edge` before debugging.

The two processes also share no service binding in dev; `$lib/server/api.ts` falls back to
HTTP on localhost:8787.

## Rules that will bite you

These are all things that fail **silently** — nothing throws, nothing mistypes.

1. **Hono routes must stay chained.** `AppType` accumulates through `.get().post()`. Writing
   them as separate `app.get(...)` statements drops them from the exported type and the web
   client goes untyped with no error anywhere. Split across files by exporting chained
   sub-apps and composing with `app.route()`.

2. **`ok(c, Schema, value)` is the only way to return JSON.** It validates on the way out, so
   the handler's return type is genuinely the schema instead of a D1 `any` in a costume —
   which is what makes `hc<AppType>`'s inferred client type trustworthy. See `apps/api/src/ok.ts`.

3. **Every insert/update schema needs `.onUndeclaredKey('reject')`.** arktype is
   non-exhaustive by default, so without it `{ title, id: 999 }` validates cleanly and both
   keys reach `.values()` — client-controlled mass assignment over the primary key.

4. **Timestamps are ISO text, never `integer({ mode: 'timestamp' })`.** Timestamp mode derives
   `type.Date`, which validates server-side and then serialises to a string — so the client
   receives a string while `hc<AppType>` promises a `Date`. Guarded by
   `packages/shared/src/schema.test.ts`; don't weaken those tests.

5. **`apps/api` declares its bindings explicitly**, not via the global `Env` that
   `wrangler types` generates. web imports `AppType`, which pulls api's source into web's
   compilation, where web's own global `Env` shadows api's and reports errors in a package
   that is fine. A global type only works when exactly one package compiles it.

6. **Shared reactive state is a module, never a class.** `class Store { items = $state([]) }`
   dominates blogs and therefore training data, and it breaks the no-classes rule. Export a
   `$state` object or accessor functions from a `.svelte.ts` module.

7. **SvelteKit 2, not 3.** The 3 RC landed 2026-08-13 (`$lib`→`#lib`, config into
   `vite.config.ts`, Vite 8). Do not follow its migration guidance.

Runes mode is forced at the compiler level in `apps/web/vite.config.ts`, so Svelte 4 idioms
fail to compile rather than silently working.

## Checks — you do not need to run these by hand

Three tiers, and the first one runs on every edit you make:

- **Per edit** (`.claude/settings.json`): oxfmt, oxlint, pinned-deps, and a package-scoped
  typecheck. A Svelte edit also nudges you to run the `svelte-autofixer` MCP tool — do it,
  and keep applying its fixes until it reports clean.
- **pre-commit / pre-push** (`lefthook.yml`): staged-file format/lint, then typecheck + tests.
- **CI** (`ci.yml`): the full suite via `scripts/ci-checks.ts`, behind one `ci-ok` status.

So don't run `bun run typecheck` or `bunx oxlint` after every change — the hooks already did.

**e2e is not in CI.** It runs in `deploy-preview.yml` against the deployed PR preview, where
it exercises real workerd, a real service binding and a real per-PR database. `e2e-ok` is the
required status and reports _why_ when the tier is inert.

## Type checking

`typescript@6.0.3` and `@typescript/native-preview` (tsgo 7) coexist deliberately, with
different jobs. `@sveltejs/kit` peer-requires `typescript ^5.3.3 || ^6.0.0` and rejects 7, so
TS 6 is what SvelteKit and `svelte-check` compile against. **tsgo checks `apps/api` and
`packages/shared` only** — plain TypeScript packages, where it is fast and there is no wrapper
between it and its exit code. It is deliberately not in apps/web's path; see below.

apps/web uses the **official `svelte-check`**, deliberately **without `--tsgo`**.

That flag exists and is tempting — it is faster. It also makes the official tool inherit the
same silent-green failure described below: with a crashing `tsgo`, `svelte-check --tsgo` reports
"0 errors" and exits 0, verified 2026-08-25. The bug belongs to _delegating to tsgo_, not to any
one wrapper. Without the flag, svelte-check uses its own svelte2tsx + TypeScript path and exits 1
correctly. The flag buys ~570ms (1.59s vs 2.16s here) — not worth a gate that can go green blind.

**Do not switch to `svelte-check-rs`.** It was tried and reverted on 2026-08-25. Its
template-expression checking is genuinely good and its diagnostics matched the official tool
across TS errors, `{#each}` typing, a11y and unused CSS — but two defects disqualify it:

- When `tsgo` exits non-zero — an OOM on a constrained CI runner is routine — it prints to
  stderr, never increments its error count, reports **"found 0 errors and 0 warnings"**, emits
  `[]` for `--output json`, and **exits 0** with real type errors present. Upstream issue #173,
  open since 2026-07-29. A gate that can pass having checked nothing is worse than a slow one.
- The shipped binary contains `curl -fsSL https://bun.sh/install | bash` — an unpinned
  remote-install path inside a typechecker that runs in CI.

It also demotes missing-required-prop and wrong-snippet-signature to warnings at position
`0:0`, which `--threshold error` does not catch.

If you ever reconsider, the test that matters is not "does it find errors in a broken file" —
it does. Shadow `node_modules/.bin/tsgo` with a script that exits 137 and confirm the checker
still exits non-zero.

`worker-configuration.d.ts` is generated by `wrangler types` and gitignored; each package's
`typecheck` script regenerates it.

## Deploys

| Tier       | Trigger                                                               |
| ---------- | --------------------------------------------------------------------- |
| preview    | PR — own D1 (`myapp-pr-N`), own api Worker, R2 under a `pr-N/` prefix |
| staging    | push to `main`                                                        |
| production | a changesets release tag, dispatched by `release.yml`                 |

Migrations always run **before** the deploy. Every tier skips with a `::notice::` rather than
failing when unprovisioned, so a freshly-cloned repo has green CI.

**Wrangler named-env traps**, both documented in the config files: `vars` and bindings are
**not** inherited by named environments and must be redeclared; `routes` **is** inherited, so
a named env that doesn't override it steals the production domain.

**D1's free tier caps writes at 100,000/day account-wide**, shared across every database — a
chatty preview seed can make production start erroring.

## Changesets

Write the changeset file with the Write tool. **Do not run `bunx changeset add`** — it
requires a TTY and will hang. The CI check is advisory on purpose.

Packages are private and tag-only; nothing is published to npm. The tag is the release
artifact and it drives the production deploy dispatch.

## Worktrees

A `PreToolUse` hook denies Write/Edit anywhere in the main checkout — use `EnterWorktree`.
`.changeset/` and `GITHUB_ACTIONS=true` are exempt. Two accepted gaps, stated plainly:

- **Bash is not gated.** A shell command can still write to the main checkout.
- **There is no escape hatch.** The hook fails _open_ on error for exactly this reason.

## Env files

`.env` is read by Vite (apps/web). **Wrangler does not read `.env`** — Worker secrets are
`apps/*/.dev.vars` locally and `wrangler secret put` in production. `.claude/worktree-files`
lists what gets symlinked into new worktrees.

## Pointers

- `docs/adr/0001-stack-and-layout.md` — why this stack, with the evidence on both sides.
- `docs/adr/README.md` — the ADR convention (supersede, don't edit).
- No `CONTEXT.md` yet. Create one with `/grill-with-docs` when the domain language starts to matter.

@AGENTS.md
