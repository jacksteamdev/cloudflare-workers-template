// The hook fails open by design, so a regression here is SILENT — nothing else in
// the repo would catch it. Hence these tests.
//
// They build a throwaway repo with a real linked worktree rather than leaning on
// the ambient checkout: CI runs from main, where there is no worktree to point at,
// and a test that quietly asserted `mainRoot === worktree` would prove nothing.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { $ } from "bun";

const script = new URL("./deny-main-checkout-edits.ts", import.meta.url).pathname;

// These vars outrank `-C`, so anything git-hook-shaped that invokes this suite
// (lefthook's pre-push does) would otherwise point the temp repos below at the
// ambient checkout. Strip them from the setup and from every spawned script.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) {
  delete process.env[key];
}

// realpath up front: macOS hands back `/var/...`, a symlink to `/private/var/...`.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "deny-main-checkout-")));
const mainRoot = join(tmp, "repo");
// Mirror the real layout — a worktree nested INSIDE the main root is exactly the
// case that must still be allowed.
const worktree = join(mainRoot, ".claude/worktrees/feature");

await $`git init -q -b main ${mainRoot}`.quiet();

// This fixture runs `commit` and `worktree add` — writes. If `mainRoot` ever
// resolved to a repo we don't own, those would land in it for real (an inherited
// GIT_DIR did exactly that once: an empty "init" commit on the actual main branch
// and a stray worktree). The env-stripping above prevents that specific cause;
// this refuses to write to ANY repo outside tmp, whatever the cause turns out to
// be next time. Cheap insurance for a fixture that mutates git state.
const resolved = (
  await $`git -C ${mainRoot} rev-parse --path-format=absolute --show-toplevel`.quiet().text()
).trim();
if (resolved !== mainRoot) {
  throw new Error(
    `refusing to run: fixture resolves to ${resolved}, not the temp repo ${mainRoot}. ` +
      `Something is redirecting git (a GIT_* env var?) — it would write to a real repo.`,
  );
}

await $`git -C ${mainRoot} -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init`.quiet();
await $`git -C ${mainRoot} worktree add -q ${worktree} -b feature`.quiet();

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Decision = { denied: boolean; reason: string };

const run = (payload: unknown, env?: Record<string, string>) =>
  Bun.spawn(["bun", "run", script], {
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    // Clear GITHUB_ACTIONS by default so the deny cases exercise the real logic. This suite
    // runs IN GitHub Actions, where the var is set — inheriting it would hand every test the
    // CI exemption and turn the whole file green for the wrong reason. Tests that want the
    // exemption opt back in via `env`.
    env: { ...process.env, GITHUB_ACTIONS: "", ...env },
  });

const decide = async (payload: unknown, env?: Record<string, string>): Promise<Decision> => {
  const proc = run(payload, env);
  const stdout = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  expect(proc.exitCode).toBe(0); // every path exits 0; a deny travels in the JSON
  if (stdout === "") return { denied: false, reason: "" };
  const parsed = JSON.parse(stdout);
  expect(parsed.hookSpecificOutput.hookEventName).toBe("PreToolUse");
  return {
    denied: parsed.hookSpecificOutput.permissionDecision === "deny",
    reason: parsed.hookSpecificOutput.permissionDecisionReason,
  };
};

const write = (cwd: string, file_path: string) => ({
  cwd,
  hook_event_name: "PreToolUse",
  tool_name: "Write",
  tool_input: { file_path },
});

test("denies a code file in the main checkout", async () => {
  const { denied, reason } = await decide(write(mainRoot, "packages/shared/src/index.ts"));
  expect(denied).toBe(true);
  expect(reason).toContain("EnterWorktree"); // the reason IS the UX — agents act on it
  expect(reason).toContain(".changeset/"); // ...and it must name the way out
});

test("denies a relative path in the main checkout", async () => {
  expect((await decide(write(mainRoot, "./apps/web/src/app.html"))).denied).toBe(true);
});

// Every Write of a NEW file lands here: neither the file nor, often, its parent
// exists yet, so the hook has to walk up to something git can resolve from. Get
// this wrong and the hook silently allows every file creation — the common case.
test("denies a new file whose parent directory does not exist yet", async () => {
  expect((await decide(write(mainRoot, "packages/nope/deeper/still/new.ts"))).denied).toBe(true);
});

test("denies an absolute path reaching into main from a worktree session", async () => {
  const { denied } = await decide(write(worktree, join(mainRoot, "apps/web/src/app.html")));
  expect(denied).toBe(true);
});

test("allows a file inside a linked worktree, nested though it is inside main", async () => {
  expect((await decide(write(worktree, "apps/api/src/index.ts"))).denied).toBe(false);
});

test("allows a worktree file addressed absolutely from a main session", async () => {
  expect((await decide(write(mainRoot, join(worktree, "apps/web/src/app.html")))).denied).toBe(
    false,
  );
});

test("allows a not-yet-existing file inside a worktree", async () => {
  expect((await decide(write(worktree, "packages/shared/src/brand/new.ts"))).denied).toBe(false);
});

test("allows a changeset in main", async () => {
  expect((await decide(write(mainRoot, ".changeset/lovely-pandas-shake.md"))).denied).toBe(false);
});

// Guards the exempt list against widening by accident. The exemptions must stay
// generic: a path that only makes sense for one project does not belong in a
// template, and each one added is a hole in the worktree discipline.
test("does not carry project-specific exemptions", async () => {
  expect((await decide(write(mainRoot, "content/vault/Day 225.md"))).denied).toBe(true);
});

test("allows paths outside any repo", async () => {
  for (const path of [join(tmp, "plans/some-plan.md"), join(tmpdir(), "scratch/notes.md")]) {
    expect((await decide(write(mainRoot, path))).denied).toBe(false);
  }
});

test("gates NotebookEdit's notebook_path the same way", async () => {
  const notebook = (file: string) => ({
    cwd: mainRoot,
    tool_name: "NotebookEdit",
    tool_input: { notebook_path: file },
  });
  expect((await decide(notebook(join(mainRoot, "analysis.ipynb")))).denied).toBe(true);
  expect((await decide(notebook(join(worktree, "analysis.ipynb")))).denied).toBe(false);
});

test("gates MultiEdit's payload shape (file_path, like Write)", async () => {
  const multiEdit = (file: string) => ({
    cwd: mainRoot,
    tool_name: "MultiEdit",
    tool_input: { file_path: file, edits: [{ old_string: "a", new_string: "b" }] },
  });
  expect((await decide(multiEdit("apps/web/src/app.html"))).denied).toBe(true);
  expect((await decide(multiEdit(".changeset/tidy-moons-cheer.md"))).denied).toBe(false);
});

// Git exports GIT_DIR to every hook it runs, and it outranks `-C`. Left standing,
// it resolves every path against the ambient repo and flips real decisions.
test("ignores an inherited GIT_DIR pointing at an unrelated repo", async () => {
  const strayGitDir = { GIT_DIR: join(mainRoot, ".git"), GIT_WORK_TREE: mainRoot };

  // Still allowed: the file is in the worktree, whatever GIT_DIR claims.
  expect((await decide(write(worktree, "apps/web/src/app.html"), strayGitDir)).denied).toBe(false);
  // Still denied: judged by path, not by the ambient repo.
  expect((await decide(write(mainRoot, "apps/web/src/app.html"), strayGitDir)).denied).toBe(true);
});

// --- fail-open paths ---------------------------------------------------------
// A crash that failed CLOSED would deny every edit everywhere, worktrees included,
// with no escape but hand-editing settings.json. These pin the escape hatch.

test("fails open on a malformed payload or a missing path", async () => {
  expect((await decide({ cwd: mainRoot, tool_input: {} })).denied).toBe(false);
  expect((await decide({ nonsense: true })).denied).toBe(false);
});

test("fails open (exit 0, no deny) when stdin is not JSON at all", async () => {
  const proc = Bun.spawn(["bun", "run", script], {
    stdin: new TextEncoder().encode("not json at all"),
    stdout: "pipe",
    stderr: "pipe",
    // GITHUB_ACTIONS must be cleared, exactly as the `decide` helper above does.
    // This test spawns the script directly and so bypasses that scrubbing: inherit a
    // real CI environment and the hook takes its GITHUB_ACTIONS exemption — a silent
    // allow that never reaches the parse, never logs, and makes this assertion fail
    // ONLY on CI while passing on every developer machine. Caught by the first push.
    env: { ...process.env, GITHUB_ACTIONS: "" },
  });
  await proc.exited;
  expect(proc.exitCode).toBe(0);
  expect((await new Response(proc.stdout).text()).trim()).toBe("");
  // ...and it says why, so a silent allow is at least traceable in the log.
  expect(await new Response(proc.stderr).text()).toContain("deny-main-checkout-edits");
});

test("fails open when git is not on PATH", async () => {
  // `git` missing is the realistic version of "the git call blew up". Every
  // rev-parse then fails, and the hook must allow rather than deny the world.
  const dirs = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir && !existsSync(join(dir, "git")));
  const bunDir = dirname(Bun.which("bun") ?? "/usr/local/bin/bun");
  const { denied } = await decide(write(mainRoot, "packages/shared/src/index.ts"), {
    PATH: [...new Set([bunDir, ...dirs])].join(delimiter),
  });
  expect(denied).toBe(false);
});

// The script never inspects `tool_name` — it gates whatever payload it is handed.
// So the matcher in settings.json is the WHOLE enforcement surface: a tool missing
// from it reaches the main checkout untouched, and no other test would notice.
// `MultiEdit` is listed defensively — matchers containing `|` are unanchored
// regexes, so bare `Edit` may already match it, but that is cheaper to state than
// to depend on.
type HookEntry = { command: string; asyncRewake?: boolean };

// Reads `settings.hooks.json` until the lead merges it into `settings.json` (see
// that file's `_README`), then the live file — whichever exists.
const settings = async (): Promise<Record<string, any>> => {
  const live = new URL("../settings.json", import.meta.url).pathname;
  const staged = new URL("../settings.hooks.json", import.meta.url).pathname;
  return await Bun.file(existsSync(live) ? live : staged).json();
};

const writeEditHooks = (s: Record<string, any>): HookEntry[] =>
  (s.hooks?.PostToolUse ?? [])
    .filter((entry: { matcher: string }) => entry.matcher.includes("Edit"))
    .flatMap((entry: { hooks: HookEntry[] }) => entry.hooks);

const typecheckHook = (s: Record<string, any>): HookEntry => {
  const found = writeEditHooks(s).filter((h) => h.command.includes("--noEmit"));
  expect(found).toHaveLength(1); // one router, not one hook per package
  return found[0] as HookEntry;
};

test("settings routes every file-editing tool to this hook", async () => {
  const entries = ((await settings()).hooks?.PreToolUse ?? []).filter(
    (entry: { hooks: { command: string }[] }) =>
      entry.hooks.some((h) => h.command.includes("deny-main-checkout-edits")),
  );
  expect(entries).toHaveLength(1);

  const matcher = new RegExp(entries[0].matcher);
  for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
    expect(matcher.test(tool)).toBe(true);
  }
});

// --- settings assertions that have nowhere else to live -----------------------
// The hooks file is data, not code, so nothing else in the repo parses it. These
// two pin decisions that would otherwise regress silently, and they sit here
// because the test above already resolves and reads that file.

// Two things this pins, both reverting a change made and undone on 2026-08-25:
//
// 1. NOT svelte-check-rs. It looks like a straight upgrade — genuinely good template
//    checking, diagnostics byte-identical to the official tool across TS errors, {#each}
//    typing, a11y and unused CSS, and ~2x faster. But when tsgo exits non-zero (an OOM on
//    a constrained CI runner is routine) it reports "found 0 errors", emits [] for
//    --output json, and EXITS 0 with real errors present. Its binary also carries
//    `curl -fsSL https://bun.sh/install | bash`.
// 2. NOT --tsgo either. Official svelte-check accepts that flag and inherits the SAME
//    silent green when it does — the defect belongs to delegating to tsgo, not to any one
//    wrapper. Verified: crashing tsgo, 3 real errors, `found 0 errors`, exit 0. Without
//    the flag svelte-check uses its own svelte2tsx + TypeScript path and exits 1.
//
// The speed argument that motivated both is ~570ms on a template-sized app (1.59s vs
// 2.16s). The 30-51s figure from svelte#17798 describes a large codebase, not this one.
test("the per-edit typecheck hook uses official svelte-check, without --tsgo", async () => {
  const { command, asyncRewake } = typecheckHook(await settings());
  expect(command).toMatch(/bunx svelte-check(?!-rs)/);
  expect(command).not.toContain("svelte-check-rs");
  // The flag that would silently reintroduce the bug.
  expect(command).not.toContain("--tsgo");
  // Errors must fail the hook; warnings (a11y, unused CSS) must not.
  expect(command).toContain("--threshold error");
  // Without asyncRewake a whole-package check blocks every single edit.
  expect(asyncRewake).toBe(true);
});

// A shell hook cannot invoke an MCP tool, so this one only ever reminds. Turning it
// into a gate would block every .svelte edit on a fix the hook itself cannot apply.
test("the svelte-autofixer hook is advisory — it can never block an edit", async () => {
  const hooks = writeEditHooks(await settings()).filter((h) =>
    h.command.includes("svelte-autofixer"),
  );
  expect(hooks).toHaveLength(1);
  const [advisory] = hooks as [HookEntry];
  expect(advisory.command).not.toContain("exit 2");
  // The reminder has to reach the MODEL, and on a zero exit stderr does not —
  // additionalContext is the channel that does.
  expect(advisory.command).toContain("additionalContext");
});

// CI is exempt: `actions/checkout` gives a plain clone whose toplevel IS the main root, so
// without this a `@claude` workflow could never edit in place. What bounds CI is the
// workflow's own permissions and deny list, not this hook.
test("allows an edit in the main checkout when running in GitHub Actions", async () => {
  const inCi = { GITHUB_ACTIONS: "true" };
  expect((await decide(write(mainRoot, "packages/shared/src/index.ts"), inCi)).denied).toBe(false);
});

test("still denies that same edit outside CI", async () => {
  // Guards the exemption against becoming unconditional — the failure that would be silent.
  expect((await decide(write(mainRoot, "packages/shared/src/index.ts"))).denied).toBe(true);
});
