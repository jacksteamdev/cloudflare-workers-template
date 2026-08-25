#!/usr/bin/env bun
// Enforce exact, pinned versions in every package.json (no ^, ~, *, ranges, or
// dist-tags like "latest"). Floating ranges make `bun install` non-reproducible:
// two machines — or CI vs. your laptop — can resolve different trees from the
// same committed manifest, and a Workers deploy that passed locally then ships a
// dependency nobody tested. The lockfile only papers over this until someone
// regenerates it.
//
// Scans all workspace package.json files, or just the ones passed as args (the
// per-file Claude Code hook passes the single edited path). Exits 2 on any
// violation, printing every offender.
import { Glob } from "bun";
import { relative } from "node:path";

// Exact semver only: 1.2.3, with optional -prerelease / +build metadata. Bun's
// `workspace:` protocol (internal monorepo deps) is the one allowed non-pin.
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const isPinned = (spec: string): boolean => spec.startsWith("workspace:") || EXACT.test(spec);

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const root = process.cwd();
const args = process.argv.slice(2);

// Default: every committed manifest. node_modules and .claude/worktrees never
// count — the first is vendored third-party manifests we don't control, the
// second is ephemeral worktrees whose manifests are just the root's again.
const targets =
  args.length > 0
    ? args
    : [...new Glob("**/package.json").scanSync({ cwd: root })].filter(
        (p) => !p.includes("node_modules") && !p.includes(".claude/worktrees"),
      );

type Violation = { file: string; field: string; name: string; spec: string };
const violations: Violation[] = [];

for (const target of targets) {
  const file = relative(root, target) || target;
  if (file.includes("node_modules")) continue;
  let pkg: Record<string, unknown>;
  try {
    pkg = await Bun.file(target).json();
  } catch {
    continue; // not JSON / unreadable — not our concern
  }
  for (const field of DEP_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== "object") continue;
    for (const [name, spec] of Object.entries(deps as Record<string, string>)) {
      if (!isPinned(spec)) violations.push({ file, field, name, spec });
    }
  }
}

if (violations.length > 0) {
  console.error("Unpinned dependencies (use an exact version, not a range):");
  for (const v of violations) {
    console.error(`  ${v.file} › ${v.field} › ${v.name}: "${v.spec}"`);
  }
  process.exit(2);
}
