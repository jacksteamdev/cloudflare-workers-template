# myapp

A template for a full-stack app on **Cloudflare Workers**: SvelteKit on the front, Hono + D1
behind it, Bun workspaces around both, and CI that stays green on a fresh clone.

> Rename `myapp` throughout (package names, Worker names, D1/R2 names, the review markers in
> `.github/workflows/claude-code-review.yml`) when you start a real project.

## Architecture

```
browser ──▶ myapp (apps/web)  SvelteKit ── service binding ──▶ myapp-api (apps/api)  Hono ──▶ D1 / R2
              public hostname                    "API"              private: no route, no
                                                                    workers.dev, no preview URL
```

**Web is the only front door.** The API Worker has no public route at all — the browser never
talks to it, so there is no CORS, no API proxy route, and no API client in the browser bundle.
`+page.server.ts` load functions and form actions reach it over `platform.env.API.fetch` with a
typed Hono RPC client.

Why two Workers rather than one, and the reasoning behind every pinned version:
**[`docs/adr/0001-stack-and-layout.md`](docs/adr/0001-stack-and-layout.md)**.

## Prerequisites

- **[Bun](https://bun.sh) 1.3.14+** — toolchain, workspaces, test runner, scripts.
- A **Cloudflare account** _(only when you want to deploy — local dev and CI work without one)_.

Wrangler comes in as a workspace dependency; no global install needed.

## Quickstart

```bash
bun install
bun run setup     # provisions and configures — see below
bun run dev       # web on :5173, api on :8787
```

### What `bun run setup` does

One idempotent script that takes a fresh clone to a running dev environment. Re-run it any time;
it skips whatever is already done.

- Copies `.env.example` → `.env` and each `.dev.vars.example` → `.dev.vars` (all gitignored).
- Installs the git hooks (`lefthook install`) — **run it from the main checkout, never a
  worktree**, or the hook bakes in that worktree's path and silently stops firing when it is
  pruned.
- Creates the Cloudflare resources it needs (D1 databases, R2 buckets) and writes the real ids
  into `apps/*/wrangler.jsonc`, replacing the `00000000-…` placeholders. Those placeholders are
  what the deploy workflows grep for to decide whether the project is provisioned yet, so an
  unprovisioned clone skips deploys with a notice instead of failing.
- Applies migrations to the local D1 and loads `apps/api/seed.sql`.

Skip it if you only want to read the code — `bun install` alone is enough for typecheck and lint.

### Everyday commands

| Command                                          | What it does                                           |
| ------------------------------------------------ | ------------------------------------------------------ |
| `bun run dev`                                    | both dev servers (web :5173, api :8787)                |
| `bun run dev:edge`                               | web through Wrangler, against the real Workers runtime |
| `bun run format` / `lint` / `typecheck` / `test` | the check suite, individually                          |
| `bun run test:e2e`                               | Playwright against a local build                       |
| `bun run db:generate`                            | new migration from a schema change                     |
| `bun run db:migrate:local`                       | apply migrations to the local D1                       |
| `bun run changeset`                              | record a change for the next release                   |

## Deploying

| Trigger                | Tier           | Target                                        |
| ---------------------- | -------------- | --------------------------------------------- |
| Pull request           | **preview**    | per-PR Workers + a fresh D1, seeded from zero |
| Push to `main`         | **staging**    | `myapp-staging`, `myapp-api-staging`          |
| changesets release tag | **production** | `myapp`, `myapp-api`                          |

Each PR gets its **own** D1 database, migrated from scratch — never a clone of staging, so a bad
migration cannot reach real data. R2 is shared with staging under a `pr-N/` key prefix.

> **Watch the D1 free-plan cap:** 100,000 rows written _per day, account-wide, across every
> database_. A large per-PR seed can exhaust it and make production start erroring. Keep
> `apps/api/seed.sql` small.

Every tier **skips with a notice** when its secrets are missing, so a freshly cloned template has
green CI before you have a Cloudflare account.

## GitHub secrets

Set these under **Settings → Secrets and variables → Actions**:

| Secret                    | Needed for                                    | Required?   |
| ------------------------- | --------------------------------------------- | ----------- |
| `CLOUDFLARE_API_TOKEN`    | all three deploy tiers                        | for deploys |
| `CLOUDFLARE_ACCOUNT_ID`   | all three deploy tiers                        | for deploys |
| `CLAUDE_CODE_OAUTH_TOKEN` | the `@claude` bot and the automatic PR review | optional    |
| `RELEASE_APP_CLIENT_ID`   | release PRs that re-trigger CI                | optional    |
| `RELEASE_APP_PRIVATE_KEY` | ditto — a GitHub App private key              | optional    |

`RELEASE_APP_PRIVATE_KEY` must be piped from the `.pem` file, not pasted:

```bash
gh secret set RELEASE_APP_PRIVATE_KEY --repo <owner>/<repo> < key.pem
```

A pasted key loses its newlines and fails at signing time.

## Branch protection

Two jobs exist purely to be the required checks — they aggregate everything else, so you never
have to keep a list of job names in sync with a settings page.

**Settings → Branches → Add rule** for `main`, then require:

- **`ci-ok`** — format, lint, typecheck, unit tests, dependency pinning
- **`e2e-ok`** — Playwright against the deployed preview

> Mark **only** those two. Never mark `ci` itself: it is path-gated, and a skipped job reports
> "Skipped" (which satisfies a required check) while a workflow-level `paths:` filter would leave
> the check stuck on "expected" forever.

With protection on, `main` is merge-only — which is also what bounds the `@claude` bot, since it
can push to PR branches but cannot merge.

## The agent side

Two workflows put Claude in CI:

- **`.github/workflows/claude.yml`** — mention `@claude` in an issue, a PR comment, or a review
  and it reads, reasons, comments, and can push commits to that PR's branch. Only OWNER / MEMBER /
  COLLABORATOR can trigger it.
- **`.github/workflows/claude-code-review.yml`** — reviews every PR push automatically, and
  reviews _incrementally_: it remembers the last commit it reviewed and only looks at what has
  landed since.

Both run under a three-layer permission model (auto-mode classifier, read-only allow list,
whole-subcommand deny list). If you are changing either file, read the long comment block in
`claude.yml` first — it is the reasoning, not decoration.

Agent-facing conventions live in `CLAUDE.md`; architecture decisions live in
[`docs/adr/`](docs/adr/).
