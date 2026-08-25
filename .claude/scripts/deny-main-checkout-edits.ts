#!/usr/bin/env bun
// PreToolUse hook: deny Write/Edit/NotebookEdit when the target file lives in the
// MAIN checkout. Implementation work belongs in a linked worktree — agent-team
// workers contend on the shared checkout, and a dirty main tree turns every
// parallel agent's `git status` into someone else's half-finished change.
//
// Judges the FILE being written, not the session's cwd, so an absolute path
// reaching from a worktree session back into main is still caught.
//
// Exempt: `.changeset/**` — a changeset is repo-level release metadata, and
// changesets written inside a worktree would be invisible to the release flow
// until that branch merges. Bash is deliberately NOT gated.
//
// Registered as a PreToolUse hook in `.claude/settings.json`.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { $ } from "bun";

type HookPayload = {
  cwd?: string;
  tool_input?: { file_path?: string; notebook_path?: string };
};

// Repo-relative prefixes that stay writable in the main checkout.
const EXEMPT_PREFIXES = [".changeset/"];

const allow = (): void => process.exit(0);

const deny = (reason: string): void => {
  console.log(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
};

// Git's own env vars OUTRANK `-C`, so an inherited `GIT_DIR` would silently
// resolve every path against the ambient repo — flipping real allow/deny calls.
// Git exports these to any hook it runs, so they are routinely present. Strip
// them and let `-C` be the only thing that decides which repo we're asking about.
const {
  GIT_DIR: _gd,
  GIT_WORK_TREE: _gwt,
  GIT_INDEX_FILE: _gif,
  GIT_COMMON_DIR: _gcd,
  ...GIT_ENV
} = process.env;

// Absolute path for a rev-parse flag, or null when `cwd` isn't in a git repo.
// `--path-format=absolute` matters for `--git-common-dir`, which is otherwise
// returned relative (a bare `.git`).
const gitPath = async (cwd: string, flag: string): Promise<string | null> => {
  const out = await $`git -C ${cwd} rev-parse --path-format=absolute ${flag}`
    .env(GIT_ENV)
    .quiet()
    .nothrow();
  return out.exitCode === 0 ? out.stdout.toString().trim() || null : null;
};

// The file may not exist yet, and neither may its parent — walk up to the
// nearest directory that does, so git has something to resolve from.
const nearestExistingDir = (dir: string): string | null =>
  existsSync(dir) ? dir : dirname(dir) === dir ? null : nearestExistingDir(dirname(dir));

const main = async (): Promise<void> => {
  // CI is exempt. This hook exists so concurrent agent-team workers don't contend on the
  // shared checkout — which never applies to a GitHub Actions runner, where the job gets a
  // throwaway clone all to itself. Without this, `actions/checkout` produces a plain clone
  // whose toplevel IS the main root, so a `@claude` workflow could only edit by inventing a
  // worktree inside the runner. What bounds CI is the workflow's own permissions and deny
  // list, not this hook.
  if (process.env.GITHUB_ACTIONS === "true") return allow();

  const payload = JSON.parse(await Bun.stdin.text()) as HookPayload;

  const filePath = payload.tool_input?.file_path ?? payload.tool_input?.notebook_path;
  if (!filePath) return allow();

  const cwd = payload.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const target = resolve(cwd, filePath); // resolve() passes absolute paths through
  const anchor = nearestExistingDir(dirname(target));
  if (!anchor) return allow();

  // Canonicalize through the nearest real directory: git always reports realpaths,
  // so a symlinked path (macOS `/var` -> `/private/var`, a symlinked checkout)
  // would otherwise compare unequal to `mainRoot` and — worse — produce a bogus
  // repo-relative path that silently misses the exempt prefixes.
  const realAnchor = realpathSync(anchor);
  const realTarget = join(realAnchor, relative(anchor, target));

  // `--git-common-dir` resolves to the SAME path from the main checkout and from
  // every linked worktree, so the main root is stable wherever the session sits.
  // (Same trick as `.claude/scripts/worktree-bootstrap.ts`.)
  const [toplevel, commonDir] = await Promise.all([
    gitPath(realAnchor, "--show-toplevel"),
    gitPath(cwd, "--git-common-dir"),
  ]);
  if (!toplevel || !commonDir) return allow(); // outside any repo

  const mainRoot = commonDir.replace(/\/\.git\/?$/, "");
  // A linked worktree's toplevel is the worktree itself, so worktrees under
  // `.claude/worktrees/` fall out here despite sitting inside the main root.
  // A different repo's toplevel won't match either.
  if (toplevel !== mainRoot) return allow();

  const rel = relative(mainRoot, realTarget);
  if (EXEMPT_PREFIXES.some((prefix) => rel.startsWith(prefix))) return allow();

  return deny(
    `${rel} is in the MAIN checkout (${mainRoot}). Implementation work belongs in a worktree — ` +
      `call EnterWorktree, then retry the edit there. ` +
      `Exempt paths, editable in main: ${EXEMPT_PREFIXES.join(", ")}`,
  );
};

// Fail OPEN. This hook hard-denies with no escape hatch, so a crash that failed
// closed would brick editing everywhere — including inside worktrees — with no
// way out but hand-editing `.claude/settings.json`. Only a confident
// main-checkout match denies.
try {
  await main();
} catch (error) {
  console.error(`deny-main-checkout-edits: allowing edit after internal error — ${error}`);
  process.exit(0);
}
