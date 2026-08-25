// The pin gate is only worth having if it actually catches things: it runs from a
// PostToolUse hook and a pre-commit hook, both of which swallow a green exit
// silently. A regression here reads exactly like "no violations".
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("./check-pinned-deps.ts", import.meta.url).pathname;

const tmp = mkdtempSync(join(tmpdir(), "check-pinned-deps-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
// Writes a manifest into its own scratch dir so cases can't see each other's
// files — the no-arg mode below scans a whole tree.
const manifest = (pkg: unknown, at = `case-${seq++}`): string => {
  const dir = join(tmp, at);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "package.json");
  writeFileSync(path, typeof pkg === "string" ? pkg : JSON.stringify(pkg, null, 2));
  return path;
};

type Result = { code: number; stderr: string };

const check = async (args: string[], cwd = tmp): Promise<Result> => {
  const proc = Bun.spawn(["bun", "run", script, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = await new Response(proc.stderr).text();
  await proc.exited;
  return { code: proc.exitCode ?? -1, stderr };
};

test("accepts exact versions, including prerelease and build metadata", async () => {
  const path = manifest({
    dependencies: { hono: "4.10.3", "@myapp/shared": "workspace:*" },
    devDependencies: {
      "@typescript/native-preview": "7.0.0-dev.20260707.2",
      weird: "1.0.0+build.5",
      both: "2.0.0-rc.1+sha.abc",
    },
  });
  expect((await check([path])).code).toBe(0);
});

test("rejects every flavour of non-pin, naming file, field, dep and specifier", async () => {
  const bad = {
    caret: "^1.2.3",
    tilde: "~1.2.3",
    star: "*",
    tag: "latest",
    range: ">=1.2.3 <2.0.0",
    x: "1.x",
    partial: "1.2",
    empty: "",
    url: "github:oven-sh/bun",
  };
  const path = manifest({ dependencies: bad });
  const { code, stderr } = await check([path]);
  expect(code).toBe(2);
  for (const [name, spec] of Object.entries(bad)) {
    expect(stderr).toContain(`dependencies › ${name}: "${spec}"`);
  }
  expect(stderr).toContain("case-"); // the manifest's path, so the fix is one click away
});

test("checks all four dependency fields, not just `dependencies`", async () => {
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const path = manifest({ [field]: { oxlint: "^1.80.0" } });
    const { code, stderr } = await check([path]);
    expect(code).toBe(2);
    expect(stderr).toContain(`${field} › oxlint`);
  }
});

test("reports EVERY offender, not just the first", async () => {
  const path = manifest({ dependencies: { a: "^1.0.0", b: "~2.0.0", c: "3.0.0" } });
  const { stderr } = await check([path]);
  expect(stderr).toContain("a:");
  expect(stderr).toContain("b:");
  expect(stderr).not.toContain(" c:"); // the pinned one stays unmentioned
});

test("ignores a manifest that is not readable JSON rather than failing the run", async () => {
  // The PostToolUse hook fires on every package.json write — including the moment
  // an edit leaves the file mid-syntax. Erroring there would be pure noise.
  const path = manifest("{ not json at all,,, ");
  expect((await check([path])).code).toBe(0);
  expect((await check([join(tmp, "does-not-exist/package.json")])).code).toBe(0);
});

test("tolerates a manifest with no dependency fields at all", async () => {
  expect((await check([manifest({ name: "myapp", private: true })])).code).toBe(0);
});

test("with no args, scans every manifest under the cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "pinned-scan-"));
  try {
    mkdirSync(join(root, "apps/api"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { ok: "1.0.0" } }));
    writeFileSync(
      join(root, "apps/api/package.json"),
      JSON.stringify({ dependencies: { hono: "^4.10.3" } }),
    );
    const { code, stderr } = await check([], root);
    expect(code).toBe(2);
    // The nested offender is found, and reported repo-relative.
    expect(stderr).toContain("apps/api/package.json › dependencies › hono");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the no-arg scan skips node_modules and .claude/worktrees", async () => {
  // Both are full of manifests we don't own: vendored packages, and the ephemeral
  // worktrees whose manifests are just the root's again seen through a symlink.
  const root = mkdtempSync(join(tmpdir(), "pinned-skip-"));
  try {
    const junk = { dependencies: { anything: "^9.9.9" } };
    for (const dir of ["node_modules/left-pad", ".claude/worktrees/feature/apps/api"]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "package.json"), JSON.stringify(junk));
    }
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { ok: "1.0.0" } }));
    expect((await check([], root)).code).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the repo's own manifests are all pinned", async () => {
  // Not a fixture — the live gate over this repo, so `check:deps` failing shows up
  // in `bun test` too rather than only at commit time.
  const repo = new URL("..", import.meta.url).pathname;
  const { code, stderr } = await check([], repo);
  expect(stderr).toBe("");
  expect(code).toBe(0);
});
