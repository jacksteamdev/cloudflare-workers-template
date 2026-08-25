#!/usr/bin/env bun
// One environment, N checks, per-check red/green.
//
//   bun run scripts/ci-checks.ts
//
// This is the fan-out half of the single `ci` job. It exists because GitHub bills Actions PER JOB,
// rounded UP to the whole minute: five jobs each paying their own ~60s checkout + `bun install`
// cost strictly more than one job doing that setup once and running the checks as processes
// inside it. Splitting checks across jobs buys wall-clock and costs money; splitting them across
// processes inside one job buys wall-clock for free.
//
// What we lose by not having a job per check is the per-check red/green line in the PR checks
// pane. That is bought back here, not given up: a $GITHUB_STEP_SUMMARY table, ::group::-folded
// logs (failures deliberately left UNfolded), ::error::/::warning:: annotations, and a
// per-check log file under .ci-logs/ that ci.yml uploads as an artifact when the job fails.
//
// The decisions — which checks, what order, what is advisory — live in ./ci-checks/plan.ts so
// they can be unit-tested. This file is the part that spawns processes and talks to GitHub, and
// it is the only part that touches the filesystem, the clock, or process.env.

import { Glob } from "bun";
import { Buffer } from "node:buffer";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import {
  type Check,
  conditionsFromEnv,
  exitCodeFor,
  formatDuration,
  ICONS,
  orderResults,
  type Outcome,
  planChecks,
  type Result,
  renderSummary,
} from "./ci-checks/plan.ts";

const root = process.cwd();
const LOG_DIR = join(root, ".ci-logs");
const HEARTBEAT_MS = 30_000;

// ---------------------------------------------------------------------------- preconditions

const fail = (message: string): never => {
  console.error(`ci-checks: ${message}`);
  process.exit(2);
};

/**
 * Asserted rather than assumed, and exiting 2 (distinct from a check failure's 1) so "you ran it
 * wrong" never looks like "your code is broken". Without these the failure mode is a cascade of
 * six missing-binary errors and a summary table that blames your diff.
 *
 * Called from main(), NOT at module scope: a top-level process.exit(2) would take down anything
 * that imports this file.
 */
const assertPreconditions = async (): Promise<void> => {
  if (!(await Bun.file(join(root, "bun.lock")).exists())) {
    fail("must run from the repo root (no bun.lock here)");
  }
  if (!(await Bun.file(join(root, "node_modules/.bin/oxlint")).exists())) {
    fail("dependencies are not installed — run `bun install --frozen-lockfile` first");
  }
};

// ---------------------------------------------------------------------------- execution

const exists = (pattern: string): boolean =>
  !new Glob(pattern).scanSync({ cwd: root, onlyFiles: false }).next().done;

/**
 * A check whose target does not exist yet is SKIPPED, loudly, rather than run. This template is
 * checked out before apps/ and packages/ have anything in them, and a `--filter '*'` over zero
 * workspaces is neither a pass worth trusting nor a failure worth reading.
 */
const shouldSkip = (check: Check): boolean =>
  check.requiresAny !== undefined && !check.requiresAny.some(exists);

const skipped = (check: Check): Result => ({
  check,
  outcome: "skip",
  code: 0,
  ms: 0,
  logPath: "",
});

/** A six-minute step should never be six silent minutes. */
const startHeartbeat = (check: Check): (() => void) => {
  const began = Bun.nanoseconds();
  const timer = setInterval(() => {
    const elapsed = formatDuration((Bun.nanoseconds() - began) / 1e6);
    console.log(`[ci] ⏳ ${check.label} still running (${elapsed})`);
  }, HEARTBEAT_MS);
  return () => clearInterval(timer);
};

/**
 * A killed process does not necessarily close its stdout.
 *
 * Found by smoke-testing the timeout path: `bash -c "bun run test"` execs into bun, bun spawns the
 * real work as a grandchild, and SIGKILL to the child leaves that grandchild holding the WRITE end
 * of the pipe we are reading. `for await (const chunk of proc.stdout)` then blocks until the
 * grandchild finishes on its own — a 2-second timeout that took the full 30 seconds to return, i.e.
 * a timeout that does not time anything out.
 *
 * So: SIGTERM first, which a wrapper like `bun run` forwards to what it spawned; SIGKILL after a
 * grace period for anything that ignores it; and then, whatever is still holding the pipe, STOP
 * READING and move on. Abandoning the log tail is the right trade — the alternative is one wedged
 * check holding the whole lane hostage until GitHub's job timeout kills the run WITHOUT printing
 * the summary table this script exists to produce.
 */
const KILL_GRACE_MS = 5_000;

/** Cap the in-memory log so a check stuck in a print loop cannot OOM the runner. */
const LOG_CAP_BYTES = 8 * 1024 * 1024;

const spawnCheck = async (check: Check): Promise<Result> => {
  const logPath = join(LOG_DIR, `${check.id}.log`);
  const started = Bun.nanoseconds();
  const stopHeartbeat = startHeartbeat(check);

  // `2>&1` inside the shell rather than pumping two streams: one stream keeps the interleaving
  // faithful to what you would see running the command yourself. `-o pipefail` so a failure on the
  // left of a pipe is not swallowed by a successful `tee`.
  const proc = Bun.spawn(["bash", "-o", "pipefail", "-c", `${check.cmd} 2>&1`], {
    cwd: check.cwd ? join(root, check.cwd) : root,
    env: { ...process.env, FORCE_COLOR: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGTERM");
    setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
  }, check.timeoutMs);

  // Buffered rather than streamed to a file writer: the drain below can be abandoned mid-flight
  // (see above), and a writer whose .end() has already run would throw on the next chunk.
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  const drain = (async () => {
    try {
      for await (const chunk of proc.stdout) {
        // Past the cap we keep draining but stop keeping: a reader that stops reading fills the
        // pipe buffer and blocks the child, turning a noisy check into a hung one.
        if (bytes >= LOG_CAP_BYTES) {
          truncated = true;
          continue;
        }
        chunks.push(chunk);
        bytes += chunk.byteLength;
      }
    } catch {
      // The pipe died with the process. Whatever we have is the log.
    }
  })();

  const code = await proc.exited;
  clearTimeout(timer);
  await (timedOut ? Promise.race([drain, Bun.sleep(KILL_GRACE_MS)]) : drain);
  stopHeartbeat();

  const ms = (Bun.nanoseconds() - started) / 1e6;
  const notes = [
    truncated ? `\n[ci-checks] log truncated at ${LOG_CAP_BYTES / 1024 / 1024} MiB` : "",
    timedOut ? `\n[ci-checks] killed after ${formatDuration(check.timeoutMs)}` : "",
  ].join("");
  await Bun.write(logPath, `${Buffer.concat(chunks).toString()}${notes}`);

  const outcome: Outcome =
    code === 0 ? "pass" : timedOut ? "timeout" : check.advisory ? "warn" : "fail";

  console.log(`[ci] ${ICONS[outcome]} ${check.label} (${formatDuration(ms)})`);
  return { check, outcome, code, ms, logPath };
};

const runCheck = async (check: Check): Promise<Result> => {
  if (shouldSkip(check)) {
    console.log(`[ci] ${ICONS.skip} ${check.label} — no target in this repo yet, skipping`);
    return skipped(check);
  }
  return spawnCheck(check);
};

/**
 * SvelteKit generates .svelte-kit/tsconfig.json, which is where the `$lib/*` path alias lives. On
 * a fresh checkout that directory does not exist, so every `$lib/...` import in apps/web fails to
 * resolve and typecheck returns a wall of red that has nothing to do with the diff. Generating it
 * here — once, before the lane, rather than inside the typecheck command — keeps the check itself
 * read-only.
 *
 * Silent no-op when apps/web is not there yet: other agents are still building it, and a template
 * that cannot run its own CI before every app exists is a template nobody can bisect.
 */
const syncSvelteKit = async (): Promise<void> => {
  if (!(await Bun.file(join(root, "apps/web/package.json")).exists())) return;
  console.log("[ci] svelte-kit sync (apps/web)");
  const proc = Bun.spawn(["bunx", "svelte-kit", "sync"], {
    cwd: join(root, "apps/web"),
    env: { ...process.env, FORCE_COLOR: "0" },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  // A warning, not a failure: if sync is broken the typecheck below will say so with a far better
  // error than this step could. Failing here would swap a specific message for a vague one.
  if (code !== 0) console.log(`::warning::svelte-kit sync exited ${code} before typecheck`);
};

// ---------------------------------------------------------------------------- reporting

/** Passing logs fold away; failing logs stay open where a tired human will actually read them. */
const replayLogs = async (results: readonly Result[]): Promise<void> => {
  for (const r of results) {
    if (r.outcome === "skip") continue;
    const log = (await Bun.file(r.logPath).text()).trimEnd();
    const heading = `${ICONS[r.outcome]} ${r.check.label} (${formatDuration(r.ms)})`;
    if (r.outcome === "pass") {
      // GitHub ALWAYS renders a ::group:: collapsed, so this is only ever correct for passes —
      // burying the one error you opened the log to find would throw away the whole exercise.
      console.log(`::group::${heading}`);
      console.log(log);
      console.log("::endgroup::");
    } else {
      console.log(`\n===== ${heading}, exit ${r.code} =====`);
      console.log(log);
    }
  }
};

const annotate = async (results: readonly Result[]): Promise<void> => {
  for (const r of results) {
    if (r.outcome === "pass") continue;
    if (r.outcome === "skip") {
      console.log(`::warning::${r.check.label} was skipped — no target in this repo yet`);
      continue;
    }
    // Advisory failures are ::warning:: and must NEVER render as ::error::. A red annotation on a
    // check that cannot fail the build teaches people to ignore red annotations.
    const level = r.outcome === "warn" ? "warning" : "error";
    const note =
      r.outcome === "timeout"
        ? `${r.check.label} timed out (limit ${formatDuration(r.check.timeoutMs)})`
        : `${r.check.label} failed (exit ${r.code}) — see the "${r.check.label}" section above`;
    console.log(`::${level}::${note}`);

    // oxlint annotates itself via --format=github. oxfmt only lists the offending paths, so turn
    // each into a file-level annotation. GitHub renders at most 10 per level per step — capped so
    // the first ten survive rather than being crowded out by the eleventh.
    if (r.check.id === "format") {
      const paths = (await Bun.file(r.logPath).text())
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /\.(ts|tsx|svelte|js|mjs|cjs|jsx|json|css|md)$/.test(line))
        .slice(0, 10);
      for (const path of paths) {
        console.log(`::error file=${path}::Not formatted — run \`bun run format\``);
      }
    }
  }
};

// ---------------------------------------------------------------------------- main

const main = async (): Promise<void> => {
  await assertPreconditions();

  const cores = availableParallelism();
  const checks = planChecks(conditionsFromEnv(process.env), cores);
  if (checks.length === 0) {
    console.log("[ci] Nothing to check for this change.");
    return;
  }

  await rm(LOG_DIR, { recursive: true, force: true });
  await mkdir(LOG_DIR, { recursive: true });
  console.log(
    `[ci] ${cores} vCPU · ${checks.length} check(s): ${checks.map((c) => c.id).join(", ")}`,
  );

  if (checks.some((c) => c.id === "typecheck")) await syncSvelteKit();

  // Serial, and never fail-fast: red/green for EVERY check is the entire point of the design, and
  // stopping at the first failure would hand back exactly the information the consolidation was
  // supposed to preserve. CI_FAIL_FAST opts into the cheaper behaviour for local runs, where you
  // usually only want the first error.
  const results: Result[] = [];
  for (const check of checks) {
    const result = await runCheck(check);
    results.push(result);
    if (
      process.env.CI_FAIL_FAST === "1" &&
      (result.outcome === "fail" || result.outcome === "timeout")
    ) {
      console.log("[ci] CI_FAIL_FAST=1 — stopping at the first failure.");
      break;
    }
  }

  // 1. The step summary table — the at-a-glance replacement for the per-job check lines. Appended
  //    rather than written, because $GITHUB_STEP_SUMMARY is shared with every other step in the job.
  const summary = renderSummary(results);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) await appendFile(summaryPath, `${summary}\n`);
  console.log(`\n${summary}`);

  // 2. Replayed logs, then 3. annotations — both failure-first, same order as the table.
  const ordered = orderResults(results);
  await replayLogs(ordered);
  await annotate(ordered);

  const bad = results.filter((r) => r.outcome === "fail" || r.outcome === "timeout");
  console.log(
    bad.length > 0
      ? `\n${bad.length} required check(s) failed: ${bad.map((r) => r.check.id).join(", ")}`
      : "\nAll required checks passed.",
  );
  process.exit(exitCodeFor(results));
};

// `import.meta.main` keeps this file importable (by a test, or by a future wrapper) without
// running the whole suite as a side effect of the import.
if (import.meta.main) await main();
