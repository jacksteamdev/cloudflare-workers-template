// The decision half of the CI check runner: WHICH checks run, in what order, which of them are
// advisory, and how a pile of results adds up to an exit code and a summary table.
//
// Pure by design. Every process spawn, file write, timeout and GitHub annotation lives in
// ../ci-checks.ts, so the parts worth arguing about are unit-testable in plan.test.ts without
// booting a shell, a workspace, or a browser. Both repos this template is ported from
// (yosoy, hd-chat-app) arrived at this same split independently, from opposite directions —
// yosoy by extracting the planner out of a runner that had grown untestable, hd-chat-app by
// starting there. It is the one part of the design neither of them regrets.
//
// Gating is NOT decided here: .github/workflows/ci.yml's paths-filter decides, and passes the
// verdict in as CHANGED_* env vars. `conditionsFromEnv` is the only place those are interpreted.

// ---------------------------------------------------------------------------- types

export type Check = {
  readonly id: string;
  readonly label: string;
  /** Run through `bash -o pipefail -c`, with stderr folded into stdout. */
  readonly cmd: string;
  /** Relative to the repo root. Defaults to the root. */
  readonly cwd?: string;
  /** Advisory checks report ⚠️ and never contribute to the exit code. */
  readonly advisory?: boolean;
  readonly timeoutMs: number;
  /**
   * Glob patterns, relative to the repo root, of which AT LEAST ONE must match an existing file
   * or the runner SKIPS this check with a ::warning:: instead of running it.
   *
   * This exists because a template is checked out before it has any workspaces. `bun run --filter
   * '*' typecheck` against zero matching packages is not a meaningful pass or a meaningful
   * failure — it is a question nobody asked. Skipping loudly beats both a red build on an empty
   * repo and a green build that proved nothing. Patterns rather than literal paths so a workspace
   * added later (apps/worker, packages/ui) is covered without editing this list.
   */
  readonly requiresAny?: readonly string[];
};

export type Outcome = "pass" | "fail" | "warn" | "timeout" | "skip";

export type Result = {
  readonly check: Check;
  readonly outcome: Outcome;
  readonly code: number;
  readonly ms: number;
  readonly logPath: string;
};

/** The paths-filter verdict from ci.yml, plus the event context the changeset check needs. */
export type Conditions = {
  readonly web: boolean;
  readonly api: boolean;
  readonly shared: boolean;
  readonly deps: boolean;
  readonly eventName: string;
  readonly baseRef: string;
};

// ---------------------------------------------------------------------------- planning

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/**
 * A ceiling on a pathological hang, not a target: the checks below run in seconds locally. The
 * headroom is scaled because a 2-vCPU GitHub-hosted runner doing a cold typecheck of every
 * workspace is a genuinely different machine from the one you are reading this on, and a timeout
 * that fires on a slow-but-working runner is a flake we would then have to debug.
 */
const heavyTimeoutMs = (cores: number): number => (cores <= 2 ? 15 : 10) * 60_000;

/** At least one workspace manifest, or the workspace-wide checks have nothing to run against. */
const WORKSPACE_MANIFESTS = ["apps/*/package.json", "packages/*/package.json"] as const;

/**
 * ONE serial lane, cheapest first, typecheck last.
 *
 * Serial rather than concurrent: these all fan out inside a single job (see ci.yml's header for
 * the billing argument), and on a 2-vCPU runner running them concurrently just means they take
 * turns anyway, with worse logs and a memory ceiling to worry about. Cheapest-first means a
 * formatting slip surfaces in seconds instead of behind a two-minute typecheck.
 *
 * `typecheck` stays LAST because it is the heaviest CPU consumer in the repo and nothing else
 * should be stuck behind it — the cheap checks buy their fast feedback by going first.
 *
 * DELIBERATELY NOT HERE — e2e. Playwright runs in the PREVIEW workflow, against the deployed
 * preview URL, because that is the only place it exercises the thing users get: the real Worker,
 * the real ASSETS binding, the real edge routing. An e2e lane here would test a local dev server
 * that no one ships, cost the job its 20-minute timeout, and still leave the deployed preview
 * untested. If you are about to "helpfully" add it back: the check you want already exists,
 * one workflow over.
 *
 * DELIBERATELY NOT HERE — a build check. `typecheck` covers the type errors, and the deploy
 * workflows build the thing they deploy; a third build in CI would be a slower duplicate of one
 * of those two. (yosoy has one, for a reason this template does not have yet: a SvelteKit
 * server-import guard that only `vite build` fires. Add it the day apps/web grows a
 * `$lib/server/**`, and give it its own comment saying so.)
 */
export const planChecks = (c: Conditions, cores: number): readonly Check[] => {
  const code = c.web || c.api || c.shared;
  // The changeset advisory alone never justifies standing up an environment; it rides along only
  // when something else already has. ci.yml's `gate` step makes the same call one level up.
  if (!code && !c.deps) return [];

  const checks: Check[] = [
    {
      id: "format",
      label: "Format (oxfmt)",
      cmd: "bun run format:check",
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
    // `bunx oxlint --format=github` rather than `bun run lint`, so the --format flag is ours to
    // set and does not depend on bun forwarding trailing args into a package script. `github`
    // makes oxlint emit ::error file=…,line=… itself, so lint failures annotate the diff instead
    // of only appearing in the log. Same binary, same config, same exit code as the root script.
    {
      id: "lint",
      label: "Lint (oxlint)",
      cmd: "bunx oxlint --format=github",
      timeoutMs: DEFAULT_TIMEOUT_MS,
    },
  ];

  if (c.deps) {
    // Exact-pin enforcement (scripts/check-pinned-deps.ts). Its own filter rather than folded into
    // the code filters: a Renovate-style bump touches package.json and bun.lock and nothing else,
    // so gating it on source paths would skip exactly the change it exists to police.
    checks.push({
      id: "pinned-deps",
      label: "Pinned deps",
      cmd: "bun run check:deps",
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  }

  // Meaningless without a base to diff against, so pushes and detached refs skip it.
  if (c.eventName === "pull_request" && c.baseRef !== "") {
    checks.push({
      id: "changeset",
      label: "Changeset present",
      cmd: `bunx changeset status --since=origin/${c.baseRef}`,
      // ADVISORY, and this flag is the ONLY thing keeping it out of the merge gate — it is not
      // additionally held out by omission from ci-ok's `needs`, because it does not have its own
      // job to omit. Covered by a test, so nobody deletes the flag as redundant.
      //
      // Advisory is also why there is no PR_AUTHOR_TYPE plumbing here: the release Version PR
      // deletes changesets by design and will warn every time, which costs a yellow row in a table
      // nobody merges on. A bot-author exclusion would be a second env var, a second filter in
      // ci.yml and a second thing to get wrong, to suppress a warning that blocks nothing.
      advisory: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  }

  if (code) {
    checks.push(
      {
        id: "test",
        label: "Unit tests (bun test)",
        cmd: "bun run test",
        timeoutMs: heavyTimeoutMs(cores),
        requiresAny: WORKSPACE_MANIFESTS,
      },
      {
        id: "typecheck",
        label: "Typecheck",
        cmd: "bun run typecheck",
        timeoutMs: heavyTimeoutMs(cores),
        requiresAny: WORKSPACE_MANIFESTS,
        // NOTE: `bunx svelte-kit sync` in apps/web is NOT part of this command. The runner does it
        // once, before the lane, because on a fresh checkout .svelte-kit/tsconfig.json does not
        // exist yet and every `$lib/...` import fails to resolve — a wall of red that has nothing
        // to do with the diff. Keeping the generate step out of the check keeps the check
        // read-only, which is what lets it be re-run or reordered without side effects.
      },
    );
  }

  return checks;
};

/** Only the exact string "true" counts: GitHub hands us "" for an unset filter output. */
export const conditionsFromEnv = (env: Record<string, string | undefined>): Conditions => ({
  web: env.CHANGED_WEB === "true",
  api: env.CHANGED_API === "true",
  shared: env.CHANGED_SHARED === "true",
  deps: env.CHANGED_DEPS === "true",
  eventName: env.EVENT_NAME ?? "",
  baseRef: env.BASE_REF ?? "",
});

// ---------------------------------------------------------------------------- rendering

export const ICONS: Record<Outcome, string> = {
  pass: "✅",
  fail: "❌",
  warn: "⚠️",
  timeout: "⏱️",
  skip: "⏭️",
};

export const formatDuration = (ms: number): string => {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
};

const RANK: Record<Outcome, number> = { fail: 0, timeout: 0, warn: 1, pass: 2, skip: 3 };

/** Failures first — the thing you opened the page to find should not be below the fold. */
export const orderResults = (results: readonly Result[]): readonly Result[] =>
  results.toSorted((a, b) => RANK[a.outcome] - RANK[b.outcome]);

const detailFor = (r: Result): string => {
  if (r.outcome === "pass") return "—";
  if (r.outcome === "skip") return "no target in this repo yet";
  // The configured LIMIT, not the elapsed wall time: elapsed includes the grace period the
  // runner spends waiting on a killed process, and the limit is the number you would go and change.
  if (r.outcome === "timeout") return `timed out (limit ${formatDuration(r.check.timeoutMs)})`;
  return `exit ${r.code}`;
};

export const renderSummary = (results: readonly Result[]): string => {
  const rows = orderResults(results)
    .map((r) => {
      const label = `${r.check.label}${r.check.advisory ? " _(advisory)_" : ""}`;
      return `| ${ICONS[r.outcome]} | ${label} | ${formatDuration(r.ms)} | ${detailFor(r)} |`;
    })
    .join("\n");
  return `## CI checks\n\n| | Check | Duration | |\n|---|---|---:|---|\n${rows}\n`;
};

/**
 * Only non-advisory failures count. This is the merge gate's whole contract: `advisory: true` and
 * a skipped check are both invisible here, and everything else that went wrong is fatal.
 */
export const exitCodeFor = (results: readonly Result[]): number =>
  results.some((r) => r.outcome === "fail" || r.outcome === "timeout") ? 1 : 0;
