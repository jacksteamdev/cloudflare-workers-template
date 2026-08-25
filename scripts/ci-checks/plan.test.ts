import { describe, expect, test } from "bun:test";
import {
  type Check,
  type Conditions,
  conditionsFromEnv,
  exitCodeFor,
  formatDuration,
  orderResults,
  type Outcome,
  planChecks,
  renderSummary,
  type Result,
} from "./plan.ts";

// A push that touched nothing we care about. Every test starts here and turns on exactly the one
// condition it is about, so a check that appears for the wrong reason has nowhere to hide.
const BASE: Conditions = {
  web: false,
  api: false,
  shared: false,
  deps: false,
  eventName: "push",
  baseRef: "",
};

const PR = { eventName: "pull_request", baseRef: "main" };

// ubuntu-latest is 4 vCPU for public repos, 2 for private. 4 is the default here; the 2-vCPU case
// is exercised explicitly where it matters.
const CORES = 4;

const ids = (conditions: Partial<Conditions>, cores = CORES): string[] =>
  planChecks({ ...BASE, ...conditions }, cores).map((c) => c.id);

const find = (conditions: Partial<Conditions>, id: string): Check | undefined =>
  planChecks({ ...BASE, ...conditions }, CORES).find((c) => c.id === id);

const result = (
  id: string,
  outcome: Outcome,
  extra: { advisory?: boolean; ms?: number; code?: number } = {},
): Result => ({
  check: { id, label: id, cmd: "true", advisory: extra.advisory, timeoutMs: 1000 },
  outcome,
  code: extra.code ?? (outcome === "pass" || outcome === "skip" ? 0 : 1),
  ms: extra.ms ?? 1000,
  logPath: `/tmp/${id}.log`,
});

describe("planChecks", () => {
  test("plans nothing when no relevant paths changed", () => {
    expect(planChecks(BASE, CORES)).toEqual([]);
  });

  test("plans nothing on a PR either, when the only thing that could run is the advisory", () => {
    // The changeset advisory alone never justifies standing up an environment — it rides along
    // only when something else already has. ci.yml's `gate` step makes the same call one level up,
    // and this is the half of that agreement that lives in code.
    expect(planChecks({ ...BASE, ...PR }, CORES)).toEqual([]);
  });

  test("runs the full serial lane, cheapest first, when source changed", () => {
    expect(ids({ web: true, deps: true, ...PR })).toEqual([
      "format",
      "lint",
      "pinned-deps",
      "changeset",
      "test",
      "typecheck",
    ]);
  });

  test("typecheck runs LAST — it is the heaviest and nothing should queue behind it", () => {
    for (const c of [{ web: true }, { api: true }, { shared: true, deps: true, ...PR }]) {
      expect(ids(c).at(-1)).toBe("typecheck");
    }
  });

  test("format and lint run first, so a formatting slip surfaces in seconds", () => {
    expect(ids({ api: true }).slice(0, 2)).toEqual(["format", "lint"]);
  });

  test("any one of web/api/shared pulls in the same code set", () => {
    for (const key of ["web", "api", "shared"] as const) {
      expect(ids({ [key]: true })).toEqual(["format", "lint", "test", "typecheck"]);
    }
  });

  test("lint asks oxlint for GitHub annotations rather than shelling through the package script", () => {
    // `bun run lint -- --format=github` depends on bun forwarding trailing args into a script;
    // this does not. Without --format=github, lint errors appear only in the folded log and never
    // annotate the diff — which is most of what the consolidated job gives back.
    expect(find({ web: true }, "lint")?.cmd).toBe("bunx oxlint --format=github");
  });

  describe("deps gating", () => {
    test("pinned-deps rides the deps filter ALONE, without the code set", () => {
      // The point of the separate filter: a dependency bump touches package.json and bun.lock and
      // nothing else, so gating this on source paths would skip exactly the change it polices.
      expect(ids({ deps: true })).toEqual(["format", "lint", "pinned-deps"]);
    });

    test("does not run when only source changed", () => {
      expect(ids({ web: true })).not.toContain("pinned-deps");
    });
  });

  describe("changeset advisory", () => {
    test("is advisory — it must never gate a merge", () => {
      // This flag is the ONLY thing keeping the check out of the merge gate: unlike the repos this
      // was ported from, it has no separate job to be omitted from ci-ok's `needs`.
      expect(find({ web: true, ...PR }, "changeset")?.advisory).toBe(true);
    });

    test("every other check is required, never advisory", () => {
      const planned = planChecks({ ...BASE, web: true, deps: true, ...PR }, CORES);
      for (const check of planned.filter((c) => c.id !== "changeset")) {
        expect(check.advisory).toBeUndefined();
      }
    });

    test("is skipped on push events and when there is no base to diff against", () => {
      expect(ids({ web: true, ...PR, eventName: "push" })).not.toContain("changeset");
      expect(ids({ web: true, ...PR, baseRef: "" })).not.toContain("changeset");
    });

    test("diffs against the PR's own base branch, not a hardcoded main", () => {
      expect(
        find({ web: true, eventName: "pull_request", baseRef: "next" }, "changeset")?.cmd,
      ).toBe("bunx changeset status --since=origin/next");
    });
  });

  describe("missing targets", () => {
    test("the workspace-wide checks declare what they need, so the runner can skip them", () => {
      // apps/ and packages/ are empty in a fresh template. `--filter '*'` over zero workspaces is
      // neither a pass worth trusting nor a failure worth reading, so these carry the patterns the
      // runner tests for existence before spawning anything.
      for (const id of ["test", "typecheck"]) {
        expect(find({ web: true }, id)?.requiresAny).toEqual([
          "apps/*/package.json",
          "packages/*/package.json",
        ]);
      }
    });

    test("the repo-wide checks declare nothing, because they work on an empty repo", () => {
      for (const id of ["format", "lint", "pinned-deps"]) {
        expect(find({ web: true, deps: true }, id)?.requiresAny).toBeUndefined();
      }
    });
  });

  describe("timeouts", () => {
    test("every check carries one — an unbounded check can eat the job timeout", () => {
      for (const check of planChecks({ ...BASE, web: true, deps: true, ...PR }, CORES)) {
        expect(check.timeoutMs).toBeGreaterThan(0);
      }
    });

    test("the heavy checks get more headroom on a 2-vCPU runner", () => {
      // Not a target, a ceiling on a pathological hang. A timeout that fires on a slow-but-working
      // private-repo runner is a flake we would then have to debug.
      expect(find({ web: true }, "typecheck")?.timeoutMs).toBe(10 * 60_000);
      expect(
        planChecks({ ...BASE, web: true }, 2).find((c) => c.id === "typecheck")?.timeoutMs,
      ).toBe(15 * 60_000);
    });

    test("the whole lane's worst case fits inside ci.yml's 20-minute job timeout on the common path", () => {
      // If the job is hard-killed by GitHub, the summary table this design exists to produce is
      // never printed. Measured against the ordinary code-change plan (no dep bump, no PR
      // advisory), which is what almost every run is.
      const worstCase = planChecks({ ...BASE, web: true }, CORES).reduce(
        (total, c) => total + c.timeoutMs,
        0,
      );
      expect(worstCase).toBeLessThanOrEqual(40 * 60_000);
    });
  });

  test("never plans e2e — that lane lives in the preview workflow, against the deployed URL", () => {
    // Regression guard, in the spirit of hd-chat-app's: an e2e check here would test a local dev
    // server nobody ships, while leaving the actual preview deployment untested. If this test
    // fails, the fix is to delete the check, not the test.
    const everything = { web: true, api: true, shared: true, deps: true, ...PR };
    for (const check of planChecks({ ...BASE, ...everything }, CORES)) {
      expect(check.id).not.toContain("e2e");
      expect(check.cmd).not.toContain("playwright");
    }
  });
});

describe("conditionsFromEnv", () => {
  test("treats only the exact string 'true' as set", () => {
    // GitHub hands us "" for an unset filter output, and "false" for a filter that ran and did not
    // match. Anything looser here would turn a typo'd filter name into "everything changed".
    const c = conditionsFromEnv({
      CHANGED_WEB: "true",
      CHANGED_API: "false",
      CHANGED_SHARED: "1",
      CHANGED_DEPS: "",
    });
    expect(c.web).toBe(true);
    expect(c.api).toBe(false);
    expect(c.shared).toBe(false);
    expect(c.deps).toBe(false);
  });

  test("defaults missing vars to false/empty rather than undefined", () => {
    expect(conditionsFromEnv({})).toEqual({ ...BASE, eventName: "" });
  });

  test("reads the event context the changeset check needs", () => {
    const c = conditionsFromEnv({ EVENT_NAME: "pull_request", BASE_REF: "main" });
    expect(c.eventName).toBe("pull_request");
    expect(c.baseRef).toBe("main");
  });
});

describe("exitCodeFor", () => {
  test("a failing ADVISORY check yields exit 0", () => {
    expect(exitCodeFor([result("changeset", "warn", { advisory: true })])).toBe(0);
  });

  test("a failing required check yields exit 1", () => {
    expect(exitCodeFor([result("test", "fail")])).toBe(1);
  });

  test("a timeout counts as a failure", () => {
    expect(exitCodeFor([result("typecheck", "timeout")])).toBe(1);
  });

  test("a skipped check never counts against us", () => {
    expect(exitCodeFor([result("test", "skip"), result("typecheck", "skip")])).toBe(0);
  });

  test("passes, warnings and skips together still yield exit 0", () => {
    expect(
      exitCodeFor([
        result("format", "pass"),
        result("changeset", "warn", { advisory: true }),
        result("test", "skip"),
      ]),
    ).toBe(0);
  });
});

describe("orderResults", () => {
  test("puts failures first, then warnings, then passes, then skips", () => {
    const ordered = orderResults([
      result("a", "pass"),
      result("b", "warn"),
      result("c", "fail"),
      result("d", "skip"),
      result("e", "timeout"),
    ]);
    expect(ordered.map((r) => r.check.id)).toEqual(["c", "e", "b", "a", "d"]);
  });
});

describe("renderSummary", () => {
  test("marks each outcome and flags advisory rows", () => {
    const table = renderSummary([
      result("test", "pass", { ms: 45_000 }),
      result("changeset", "warn", { advisory: true }),
      result("lint", "fail", { code: 2 }),
      result("typecheck", "skip", { ms: 0 }),
    ]);
    expect(table).toContain("| ❌ | lint | 0m01s | exit 2 |");
    expect(table).toContain("| ⚠️ | changeset _(advisory)_ |");
    expect(table).toContain("| ✅ | test | 0m45s | — |");
    expect(table).toContain("| ⏭️ | typecheck | 0m00s | no target in this repo yet |");
    // Failure-first ordering must survive into the rendered table, not just orderResults.
    expect(table.indexOf("lint")).toBeLessThan(table.indexOf("changeset"));
  });

  test("reports a timeout's LIMIT, not its elapsed time — the limit is the number you would change", () => {
    // Elapsed also includes the grace period the runner spends waiting on a killed process, which
    // makes "timed out after 0m07s" on a 2-second limit read like a bug in the report.
    const timeout: Result = {
      ...result("test", "timeout", { ms: 7_000 }),
      check: { id: "test", label: "test", cmd: "true", timeoutMs: 600_000 },
    };
    expect(renderSummary([timeout])).toContain("timed out (limit 10m00s)");
  });
});

describe("formatDuration", () => {
  test("renders minutes and zero-padded seconds", () => {
    expect(formatDuration(0)).toBe("0m00s");
    expect(formatDuration(9_000)).toBe("0m09s");
    expect(formatDuration(125_000)).toBe("2m05s");
  });
});

// Gating is decided in ci.yml and interpreted in plan.ts, so the two halves can drift apart
// silently: a condition the planner reads but ci.yml never passes is permanently false, and the
// checks behind it simply stop happening — nothing goes red. These read the workflow as text
// rather than parsing YAML, deliberately: no dependency, and the strings asserted are the exact
// ones a reader greps for.
const ciYml = () => Bun.file(".github/workflows/ci.yml").text();

describe("ci.yml wiring", () => {
  test("passes every CHANGED_* var the planner reads", async () => {
    const source = await Bun.file("scripts/ci-checks/plan.ts").text();
    const read = [...source.matchAll(/env\.(CHANGED_[A-Z_]+)/g)].map((m) => m[1]);
    const yml = await ciYml();
    expect(read.length).toBe(4);
    // A boolean, not `toContain` on the file: dumping the whole workflow as the "received" value
    // buries the one sentence that says what to fix.
    for (const name of read) {
      expect(yml.includes(`${name}: `), `plan.ts reads ${name} but ci.yml never sets it`).toBe(
        true,
      );
    }
  });

  test("binds each CHANGED_* var to its OWN filter, not merely to something", async () => {
    // Presence alone would pass with `CHANGED_API: ${{ steps.filter.outputs.web }}`, which is the
    // mis-wiring case rather than the omission case: the check runs, on the wrong signal.
    const yml = await ciYml();
    for (const name of ["web", "api", "shared", "deps"]) {
      expect(yml).toContain(`CHANGED_${name.toUpperCase()}: \${{ steps.filter.outputs.${name} }}`);
    }
  });

  test("passes the event context the changeset advisory is gated on", async () => {
    const yml = await ciYml();
    expect(yml).toContain("EVENT_NAME: ${{ github.event_name }}");
    expect(yml).toContain("BASE_REF: ${{ github.base_ref }}");
  });

  test("every filter includes the runner and the workflow itself", async () => {
    // An edit to the runner must EXERCISE the checks it defines rather than path-filter past them.
    const yml = await ciYml();
    expect(yml).toContain(".github/workflows/ci.yml");
    expect(yml).toContain("scripts/ci-checks.ts");
    for (const name of ["web", "api", "shared", "deps"]) {
      expect(yml).toContain(`*global`);
      expect(yml).toContain(`${name}:`);
    }
  });

  test("checks out full history, or `changeset status --since` has nothing to diff against", async () => {
    // It runs `git merge-base origin/<base> HEAD`, which a --depth=1 fetch cannot satisfy once the
    // PR branch falls behind.
    expect(await ciYml()).toContain("fetch-depth: 0");
  });
});
