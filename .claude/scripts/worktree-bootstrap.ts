#!/usr/bin/env bun
// Bootstraps a linked git worktree with the gitignored env files Bun and
// Wrangler need at runtime. Those files don't propagate through `git worktree
// add`, so we symlink them from the main checkout — edits to the main repo's
// files then flow through to every worktree automatically.
//
// The set of files lives in `.claude/worktree-files` (gitignore-style: one path
// or glob per line, '#' comments, blank lines ignored), so adding a new env file
// is a one-line edit there rather than a code change.
//
// Invoked as a `post-checkout` hook on `git worktree add` (via lefthook, which
// forwards git's previous-HEAD as {1} — see `lefthook.yml`) and again from the
// EnterWorktree PostToolUse hook. Also safe to run by hand from inside any
// linked worktree.
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { $, Glob } from "bun";

// Provision only on worktree *creation*, never on a routine checkout. As a
// post-checkout hook, git hands us the previous HEAD as the first arg: `git
// worktree add` and fresh clones pass the all-zero SHA, an ordinary branch/file
// checkout passes a real one, and a manual/tool-driven run passes nothing. So
// bail on a real previous-HEAD; proceed on all-zeros or no arg.
const prevHead = process.argv[2];
if (prevHead && !/^0+$/.test(prevHead)) process.exit(0);

const sh = (out: { stdout: Buffer | string }): string =>
  (typeof out.stdout === "string" ? out.stdout : out.stdout.toString()).trim();

const wt = process.cwd();
const commonDir = sh(
  await $`git rev-parse --path-format=absolute --git-common-dir`.cwd(wt).quiet(),
);
const src = commonDir.replace(/\/\.git\/?$/, "");

// Main checkout — nothing to bootstrap. (`--git-common-dir` returns the same
// path for the main checkout and any linked worktree.)
if (src === wt) process.exit(0);

// Resolve the gitignore-style manifest into concrete relative paths. Each
// non-comment line is a glob scanned against the main checkout; scanning only
// ever yields files that exist, so an unmatched pattern contributes nothing.
const manifest = join(src, ".claude/worktree-files");
const filesToLink = new Set<string>();
if (existsSync(manifest)) {
  const patterns = readFileSync(manifest, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  for (const pattern of patterns) {
    for (const match of new Glob(pattern).scanSync({ cwd: src, dot: true })) {
      filesToLink.add(match);
    }
  }
}

for (const rel of filesToLink) {
  const from = join(src, rel);
  const to = join(wt, rel);
  if (!existsSync(from)) continue;
  // `existsSync` follows symlinks, so this leaves real files AND valid symlinks
  // alone while falling through for a dangling one.
  if (existsSync(to)) continue;
  try {
    // Dangling symlink from an earlier run whose target has since moved —
    // `symlinkSync` would throw EEXIST on it, so clear it first.
    if (lstatSync(to).isSymbolicLink()) unlinkSync(to);
  } catch {
    // path doesn't exist at all — nothing to clean up
  }
  mkdirSync(dirname(to), { recursive: true });
  symlinkSync(from, to);
}

// A worktree can be provisioned twice — the post-checkout hook fires on `git
// worktree add`, and the EnterWorktree PostToolUse hook fires for the tool-driven
// path; a tool-created worktree can hit both. The symlink loop above is already
// idempotent, and each step below is guarded on the artifact it produces, so the
// second run is a no-op. Deleting an artifact forces it to be re-provisioned.
if (!existsSync(join(wt, "node_modules"))) {
  // `CI=1` so lefthook's npm postinstall does NOT run `lefthook install` here. Git
  // hooks live in the shared common git-dir, and lefthook bakes an absolute path to
  // the installing checkout's binary into them — installing from an ephemeral
  // worktree clobbers that path for the main checkout and every other worktree
  // (lefthook#1398). The main checkout stays the sole installer (see lefthook.yml);
  // every other resolution branch in the generated hook is worktree-relative, so
  // hooks still run correctly here.
  //
  // Surface failure LOUDLY. git does NOT abort `git worktree add` when a
  // post-checkout hook fails, so a silently-swallowed install that dies mid-run
  // leaves a half-populated node_modules — and because workspace `.bin` shims are
  // linked only at the END of a full install, the tree looks provisioned (the
  // guard above will even skip repairing it) yet the first tool needing a package
  // bin dies with "command not found", far from here. `.nothrow()` + explicit
  // exit-code check turns that invisible half-provision into an actionable error at
  // creation time; stderr is left un-`.quiet()`d so the reason is visible.
  const install = await $`bun install`
    .cwd(wt)
    .env({ ...process.env, CI: "1" })
    .nothrow();

  if (install.exitCode !== 0) {
    console.error(
      `worktree-bootstrap: \`bun install\` failed (exit ${install.exitCode}) in ${wt} — ` +
        "node_modules is incomplete. Run `bun install` there before using the worktree.",
    );
    process.exit(install.exitCode);
  }
}

// SvelteKit generates `apps/web/.svelte-kit/` — the `$lib` alias and `./$types`
// live there — and it's gitignored, so `git worktree add` never brings it and
// `bun install` doesn't create it (there's no `prepare` script). Without this a
// fresh worktree fails `bun run test` and `typecheck` with "Cannot find module
// '$lib/...'" in @myapp/web, which reads as "my change broke the web app" in a
// worktree that never touched it. Needs node_modules, hence after the install.
//
// The `existsSync(web)` guard also covers a checkout that predates apps/web
// entirely — a template consumer who deleted the web app, or a branch from
// before it landed. Absent app, nothing to sync.
const web = join(wt, "apps/web");
if (existsSync(web) && !existsSync(join(web, ".svelte-kit"))) {
  const sync = await $`bunx svelte-kit sync`.cwd(web).nothrow();

  if (sync.exitCode !== 0) {
    console.error(
      `worktree-bootstrap: \`svelte-kit sync\` failed (exit ${sync.exitCode}) in ${web} — ` +
        "@myapp/web will fail to test or typecheck with missing '$lib/...' modules. " +
        "Run `bunx svelte-kit sync` there before using the worktree.",
    );
    process.exit(sync.exitCode);
  }
}
