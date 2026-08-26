# 0001 — Stack and repository layout

- **Status:** Accepted
- **Date:** 2026-08-25
- **Context source:** template design session; ported from patterns already running in production
  across two prior projects

## Context

This repository is a **template**: every project cloned from it inherits these decisions on day
one, and most of them will never be revisited by the person who clones it. That changes what an
ADR is for here. The files are the easy part — anyone can copy a `wrangler.jsonc`. What does not
survive a copy is _why_ the split is shaped this way, which constraint each pin is holding back,
and which of these choices are load-bearing versus merely tidy. That is what this record is.

The target is a full-stack app on Cloudflare Workers: a server-rendered frontend, an HTTP API with
a database, and an agent-friendly check loop fast enough to run on every edit. Most of these
patterns were already running in production across two prior projects, which supplied the
evidence; where those two disagreed, the newer approach wins and the disagreement is recorded
rather than smoothed over.

## Decision

### Layout: one Bun-workspaces monorepo

```
apps/
  web/         SvelteKit on Cloudflare Workers — owns the public hostname
  api/         Hono on Cloudflare Workers — private, reached only by web
packages/
  shared/      types, schemas, and pure helpers imported by both apps
```

Bun is the toolchain: install, test, scripts, workspaces. Everything is **ESM**, written in a
**reactive functional** style — no classes, no OOP scaffolding. Co-locating the two Workers means
the request/response contract is a single imported type rather than something versioned across
repos and drifting.

### Two Workers, and `apps/web` is the front door

`myapp` (SvelteKit) owns the public hostname. `myapp-api` (Hono) is configured with
`workers_dev: false`, `preview_urls: false`, and **no route at all** — it is not addressable from
the internet. Web reaches it through an `API` **service binding**, an in-process call inside
Cloudflare's runtime that never leaves the edge.

The consequences of that shape are the point:

- **No CORS**, because there is no cross-origin request. The browser only ever talks to the web
  Worker's own origin.
- **The API is private by construction**, not by a firewall rule, an allowlist, or a shared secret
  someone has to remember to rotate. There is no URL to leak.
- **One deploy surface faces the public**, so hostname, headers, and caching are configured once.

### Why `apps/api` is not optional

This is the load-bearing reason for the split, and the one most likely to be undone by someone who
thinks two Workers is one too many.

SvelteKit's `adapter-cloudflare` compiles the server into a **generated `_worker.js`**, and that
generated module **cannot carry named exports**. Everything Cloudflare's platform reaches for by
name is therefore unavailable from the web Worker:

- no **Durable Object** classes (they are named exports),
- no **`scheduled()`** handler, so no cron triggers,
- no **`WorkerEntrypoint`** RPC (so web can be a service-binding _client_, never a _server_),
- no **Workflows**.

`sveltejs/kit#13692` tracks this and is open; PR #16705 (opened 2026-08-10) is still a draft.
Until that lands and ships, _anything_ needing those exports lives in `apps/api`, which is plain
Hono with full control over its own module exports. Deleting `apps/api` therefore does not simplify
the project — it caps what the project is allowed to become, and the ceiling is invisible until the
day someone needs a cron job.

### SvelteKit over React

Recorded honestly, because the evidence does not all point one way.

**For Svelte.** svelte-bench (HumanEval-style: 9 rune-focused tests, pass@1 over 10 samples,
127+ runs during 2026) puts every 2026 Claude model at a **1.000 mean pass@1 with no documentation
context**. Read the harness before reading the number, though: its prompts explicitly name
"Svelte 5" and the runes under test, so what it measures is _"writes Svelte 5 correctly when told
to"_ — a real and relevant capability, but not the same as "picks the right idiom unprompted". It
covers nothing about SvelteKit routing, load functions, or form actions.

**Against Svelte.** Web-Bench (arXiv:2505.07473, 2025-05-12) is the only cross-framework
head-to-head we found, and it **leans React**: Claude-3.7 scored React 65% vs Svelte 25%; with
extended thinking, 60% vs 55%. Note the instability in those numbers — the same model, same
benchmark, one setting changed, and the gap moves 40 points while React itself drops 5. That is a
result to weigh, not to treat as a measurement.

**The claim we are NOT making.** "Leaner Svelte source beats subtly-wrong React in an agent edit
loop" is intuitive and widely repeated. It is also **unmeasured by anyone** we could find. It is
recorded here as a hypothesis, not a finding, and it did not decide anything.

**What actually decided it** — two practical facts:

1. Both existing house repos are SvelteKit. Shared idioms, shared tooling, shared muscle memory,
   and the reference implementations for anything hard already exist.
2. **Routing has no runes-native alternative outside SvelteKit.** `@sveltejs/kit` sits at 2.59M
   weekly downloads; the best-adopted third-party Svelte router is at 61k, and the only
   _runes-native_ one at 1.4k. Choosing Svelte without SvelteKit means adopting a 1.4k-download
   dependency for the single most structural piece of the app, or hand-rolling one.

### SvelteKit pinned to 2.x

SvelteKit 3's release candidate landed 2026-08-13. We stay on 2.x deliberately: 3 renames the
`$lib` alias to `#lib`, moves SvelteKit configuration into `vite.config.ts`, and requires Vite 8.
Each of those invalidates existing snippets, docs, and agent priors — and a template's value is
that its patterns match what a model has already seen. Revisit after 3.x has a stable release and
the ecosystem's docs have caught up.

### Hono RPC + arktype, consumed server-side only

`apps/api` exports an `AppType`; `apps/web` builds a typed `hc` client from it. The browser
**never** talks to the API. `+page.server.ts` load functions and form actions call it over
`platform.env.API.fetch`, so:

- no `/api/*` proxy route to write and keep in sync,
- no CORS surface,
- **no API client in the browser bundle** — the contract is a build-time type, not shipped code.

Three rules, each of which is a silent failure if broken:

1. **Routes must be chained.** `app.get(...).post(...)`, not repeated `app.get(...)` statements.
   An unchained route is silently dropped from `AppType` — the client compiles, the call 404s at
   runtime, and nothing anywhere is red.
2. **`ok(c, Schema, value)` is the only way to return JSON.** Validating on the way _out_ is what
   makes `hc`'s inferred type trustworthy. Without it the inferred type is whatever the handler's
   return expression happened to be — frequently a D1 `any` wearing a costume, which typechecks
   perfectly and is wrong.
3. **Never put a `Date` column in a derived request schema.** JSON has no `Date`; the value
   arrives as a string and the validator rejects it. See the `drizzle-arktype` note below — this
   is the same trap from the other end.

### `drizzle-arktype` pinned to exactly `0.1.3`

An honest look at a dependency we are choosing against the crowd. In its favour: it is an official
`drizzle-team` package, publishes with npm provenance, has **zero runtime dependencies**, and pulls
in no Node builtins — which is what makes it viable on Workers at all. Against it: it has been
**frozen since 2025-05-20** and sits at roughly 10k weekly downloads against `drizzle-zod`'s 2.56M.

The pin is **exact, not a range**, and that is not fussiness: `0.1.3` is specifically the release
that fixed the `Buffer is not defined` crash on Workers. A caret range that resolved to anything
earlier reintroduces a runtime crash in production, and the package is dormant enough that npm
resolution is the only thing standing between us and that.

Known trap: `integer({ mode: 'timestamp' })` derives to `type.Date`, which cannot validate the
string a JSON request body actually carries. **`drizzle-zod` has the identical problem**, so this
is a property of deriving schemas from a database column type — not a reason to switch libraries.

### Formatting and linting: oxfmt + oxlint, no Biome

`oxfmt` is the single formatter across TS/JS/Markdown/`.svelte`, `oxlint` is the linter. One
toolchain family, Rust-fast, and fast enough to run inside a per-edit agent hook rather than only
at commit time. This follows the more recent of the two prior projects, which moved off Biome; the
older one still runs Biome plus oxfmt for Markdown, and the split toolchain was the thing it
disliked.

### Typechecking: official `svelte-check --tsgo`, and TypeScript 6 alongside tsgo 7

The starting concern was latency, and latency here is a correctness property of the agent loop
rather than a comfort: an unaccelerated `svelte-check` measures **30–51 seconds** on a real
frontend, and `sveltejs/svelte#17798` records a user deliberately moving it _out_ of their agent
loop for exactly that reason. A check an agent cannot afford to run is a check that does not run.

We first adopted **`svelte-check-rs`** — a third-party Rust reimplementation — and **reverted it
the same day, 2026-08-25.** Recording why, because the surface evidence was genuinely good and
someone will propose it again.

What held up: its template-expression checking is real (it reimplements the svelte2tsx transform
rather than skipping markup), and a differential test against the official tool produced
byte-identical diagnostics across TS errors in script and template, `{#each}` item typing, Svelte
compiler warnings, 13 a11y rules, and unused CSS selectors.

What disqualified it, both reproduced directly:

1. **It can exit 0 having checked nothing.** When `tsgo` exits non-zero — an OOM on a constrained
   CI runner is routine — it prints to stderr but never increments its error count. Shadowing
   `node_modules/.bin/tsgo` with a stub that exits 137, against a file holding three real type
   errors, produced `found 0 errors and 0 warnings`, `[]` from `--output json`, and **exit 0**.
   Upstream issue #173, open since 2026-07-29, no maintainer reply. Official `svelte-check` with
   the same crashing `tsgo` still reported every error and exited 1.
2. **The shipped binary contains `curl -fsSL https://bun.sh/install | bash`** — an unpinned,
   unverified remote-install path inside a typechecker that runs in CI. Undocumented in its README.

It also demotes missing-required-prop and wrong-snippet-signature to warnings at position `0:0`,
which `--threshold error` does not filter on and therefore does not catch.

The latency argument did not survive either — but not for the reason we first thought, and the
correction matters more than the original point.

Official `svelte-check@4.7.6` ships its own `--tsgo` flag, and the obvious move was to take it:
same tool, most of the speed. Testing it revealed that **`svelte-check --tsgo` reproduces the
silent green exactly** — crashing `tsgo`, three real errors present, `found 0 errors`, exit 0.
The defect is a property of **delegating to `tsgo`**, not of svelte-check-rs specifically; the
Rust wrapper was the first place we happened to see it. Adopting `--tsgo` would have reintroduced
the precise bug we were reverting to escape.

So we run `svelte-check` **without** `--tsgo`, on its own svelte2tsx + TypeScript path, which
exits 1 correctly under the same conditions. Measured cost of soundness on this project: **570ms**
(1.59s → 2.16s). The 30–51s figure that started this whole line of reasoning is a large-codebase
number and does not describe a template-sized app.

**The lesson worth keeping** is about how the two tools were tested. Feeding both a deliberately
broken file proves only that the diagnostics agree — it cannot find an infrastructure failure,
because the infrastructure is working during that test. The test that mattered was breaking the
_runner_, not the _input_.

**TypeScript `6.0.3` and `@typescript/native-preview` (tsgo 7) are both installed. This is not a
mistake.** `@sveltejs/kit@2.70.3` peer-requires `typescript ^5.3.3 || ^6.0.0` and rejects 7, so
TS 6 stays as SvelteKit's compiler-services dependency, while tsgo is the engine behind
`svelte-check --tsgo`. They have different jobs.

**TypeScript `6.0.3` and `@typescript/native-preview` (tsgo 7) are both installed. This is not a
mistake.** `@sveltejs/kit@2.70.3` peer-requires `typescript ^5.3.3 || ^6.0.0` and rejects 7, so
TS 6 stays as SvelteKit's compiler-services dependency, while **tsgo is the checker engine** that
makes per-edit typechecking fast. They have different jobs. Removing either one breaks something
that will not obviously point back here.

### Per-PR isolation: a fresh database, a shared bucket

Every PR gets a **fresh D1 database, migrated from zero and then seeded from a committed
`seed.sql`** — never a clone of staging. The reason is blast radius: a bad migration on a PR branch
must not be able to corrupt staging. Migrating from zero also means every PR exercises the full
migration chain, which is the only way a broken migration is caught before it reaches an
environment that matters.

R2 shares the **staging bucket** under a `pr-N/` key prefix — object storage has no schema to
corrupt, and a per-PR bucket costs more to provision and clean up than the isolation is worth.

**Watch the D1 free-plan cap:** 100,000 rows written **per day, account-wide, shared across every
database**. A chatty preview seed multiplied by a busy PR day can exhaust that quota and make
**production** start erroring, from a limit nothing in production consumed. Keep `seed.sql` small
and deliberate.

### Deploy tiers

| Trigger                | Target     |
| ---------------------- | ---------- |
| Pull request           | preview    |
| Push to `main`         | staging    |
| changesets release tag | production |

Production is gated on a release tag rather than a branch push: shipping should be an explicit act
with a version number attached, and changesets is what produces both.

### Graceful guards everywhere

Every deploy tier, and both Claude workflows, **skip with a `::notice::` when unprovisioned**
rather than failing. A freshly-cloned template has no Cloudflare account, no API token, and no
Claude OAuth token, and it must still show **green CI on the first push**. A red badge on a clean
clone teaches everyone who sees it that red means nothing here — which is how a real failure gets
ignored later. Provisioning turns each tier on; nothing needs to be commented out first.

## Consequences

- Two Workers to deploy, two `wrangler.jsonc` files, one service binding to keep in sync. This is
  the price of the export ceiling described above, and it is paid up front.
- The API cannot be reached from a browser, curl, or Postman without going through web. That is
  the point, but it does change how you debug: use `wrangler dev` against `apps/api` locally.
- Several exact pins (`drizzle-arktype@0.1.3`, `svelte-check@4.7.6`, SvelteKit 2.x) will go
  stale. Each one records the constraint that put it there, so a future upgrade is a decision with
  evidence rather than a coin flip. `bun run check:deps` enforces that every manifest pins exact
  versions.
- Two TypeScript compilers in `node_modules`. Documented above so it survives the next dependency
  audit.

## What would change our mind

- **`sveltejs/kit#13692` ships.** If `adapter-cloudflare` can emit named exports, the export
  ceiling disappears and `apps/api` becomes a genuine choice rather than a requirement. The
  same-origin and no-CORS benefits would still argue for the split, but the argument would be much
  weaker.
- **A cross-framework agent benchmark that measures unprompted, multi-file, routing-inclusive
  work.** Web-Bench is the only head-to-head evidence we have and it does not measure that. A
  better one pointing decisively at React would be worth a re-decision.
- **`drizzle-arktype` stays dormant while arktype or Drizzle moves.** The pin protects us from
  regression, not from abandonment. If a Drizzle release breaks `0.1.3`, migrating to `drizzle-zod`
  is the fallback — with the `Date` trap unchanged.
- **`svelte-check-rs` fixes issue #173** — that is, a failed `tsgo` becomes a non-zero exit rather
  than a silent "0 errors" — **and drops the `curl | bash` path from its binary.** Both, not
  either. Its diagnostics were never the problem, so a parity report alone does not reopen this;
  the crashing-`tsgo` test described above is the bar.
- **A third public surface appears** (a marketing site, a native shell). That is a new `apps/*`
  entry, not a change to this decision — but it would be the moment to check whether web should
  still be the only front door.
