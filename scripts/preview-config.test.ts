// The preview tier's whole safety story rests on this script: if a patch silently no-ops, the PR
// preview quietly reads and writes STAGING data while every check stays green. So the tests below
// care as much about the throwing paths and the JSONC edge cases as about the happy path.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyPreviewPatches,
  defaultOutPath,
  parseArgs,
  parseJsonc,
  patchD1Database,
  patchServiceBinding,
  patchWorkerName,
  stripComments,
  stripTrailingCommas,
} from "./preview-config.ts";

const script = new URL("./preview-config.ts", import.meta.url).pathname;

const tmp = mkdtempSync(join(tmpdir(), "preview-config-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
// Each fixture gets its own directory because the script writes its output next to the source
// config — shared dirs would let cases see each other's artefacts.
const fixture = (contents: string, name = "wrangler.jsonc"): string => {
  const dir = join(tmp, `case-${seq++}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, contents);
  return path;
};

const run = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  const proc = Bun.spawn(["bun", "run", script, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  return { code: proc.exitCode ?? -1, stdout, stderr };
};

// A realistic two-Worker config: top-level is production, env.staging redeclares every binding
// (named environments do not inherit them), and it is riddled with the JSONC that JSON.parse hates.
const API_CONFIG = `{
  // The api Worker. Never reachable from the browser: no route, no workers.dev.
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "myapp-api",
  "main": "src/index.ts",
  "compatibility_date": "2026-08-01",
  "workers_dev": false,
  "preview_urls": false,
  /* Production bindings. */
  "d1_databases": [
    { "binding": "DB", "database_name": "myapp", "database_id": "prod-uuid" },
  ],
  "r2_buckets": [{ "binding": "MEDIA", "bucket_name": "myapp-media" }],
  "vars": {
    // A URL in a string value: the classic thing a regex-based comment stripper destroys.
    "DOCS_URL": "https://example.com/docs",
    "GLOB": "/* not a comment */",
  },
  "env": {
    "staging": {
      "name": "myapp-api-staging",
      "d1_databases": [
        { "binding": "DB", "database_name": "myapp-staging", "database_id": "staging-uuid" },
      ],
      "r2_buckets": [{ "binding": "MEDIA", "bucket_name": "myapp-media-staging" }],
    },
  },
}
`;

const WEB_CONFIG = `{
  "name": "myapp",
  "main": ".svelte-kit/cloudflare/_worker.js",
  "services": [{ "binding": "API", "service": "myapp-api" }],
  "env": {
    "staging": {
      "name": "myapp-staging",
      // Preview URLs only exist when the environment publishes to workers.dev.
      "workers_dev": true,
      "services": [{ "binding": "API", "service": "myapp-api-staging" }],
    },
  },
}
`;

// ---------------------------------------------------------------------------------------------
// JSONC handling
// ---------------------------------------------------------------------------------------------
test("strips line comments, including a whole-line one and a trailing one", () => {
  const parsed = parseJsonc(`{
    // whole line
    "a": 1, // trailing
    "b": 2
  }`) as Record<string, unknown>;
  expect(parsed).toEqual({ a: 1, b: 2 });
});

test("strips block comments, including multi-line and inline ones", () => {
  const parsed = parseJsonc(`{
    /* multi
       line */
    "a": /* inline */ 1,
    "b": 2
  }`) as Record<string, unknown>;
  expect(parsed).toEqual({ a: 1, b: 2 });
});

test("block comments keep their newlines so parse errors still name the right line", () => {
  const source = `{\n/* one\ntwo\nthree */\n"a": 1\n}`;
  expect(stripComments(source).split("\n").length).toBe(source.split("\n").length);
});

test("does not mangle // or /* inside string values — the URL case", () => {
  const parsed = parseJsonc(`{
    "url": "https://example.com/docs", // a real comment, this one should go
    "protocol_relative": "//cdn.example.com/x.js",
    "looks_like_block": "/* not a comment */",
    "ends_with_slash": "https://example.com//",
    "escaped_quote": "he said \\"https://a.example//b\\" loudly"
  }`) as Record<string, string>;
  expect(parsed.url).toBe("https://example.com/docs");
  expect(parsed.protocol_relative).toBe("//cdn.example.com/x.js");
  expect(parsed.looks_like_block).toBe("/* not a comment */");
  expect(parsed.ends_with_slash).toBe("https://example.com//");
  expect(parsed.escaped_quote).toBe('he said "https://a.example//b" loudly');
});

test("strips trailing commas in objects and arrays, nested and consecutive", () => {
  const parsed = parseJsonc(`{
    "list": [1, 2, 3,],
    "nested": { "a": [ { "b": 1, }, ], },
  }`) as Record<string, unknown>;
  expect(parsed).toEqual({ list: [1, 2, 3], nested: { a: [{ b: 1 }] } });
});

test("leaves a comma that lives inside a string value alone", () => {
  expect(stripTrailingCommas('{"a": "one,]", "b": "two,}"}')).toBe('{"a": "one,]", "b": "two,}"}');
});

test("parses a realistic wrangler.jsonc with comments and trailing commas together", () => {
  const parsed = parseJsonc(API_CONFIG) as Record<string, any>;
  expect(parsed.name).toBe("myapp-api");
  expect(parsed.vars.DOCS_URL).toBe("https://example.com/docs");
  expect(parsed.vars.GLOB).toBe("/* not a comment */");
  expect(parsed.env.staging.d1_databases[0].database_id).toBe("staging-uuid");
});

// ---------------------------------------------------------------------------------------------
// Patching
// ---------------------------------------------------------------------------------------------
test("patches the Worker name at the top level and inside a named environment", () => {
  const config = parseJsonc(API_CONFIG) as Record<string, any>;
  expect((patchWorkerName(config, undefined, "myapp-api-pr-7") as any).name).toBe("myapp-api-pr-7");
  const scoped = patchWorkerName(config, "staging", "myapp-api-pr-7") as any;
  expect(scoped.env.staging.name).toBe("myapp-api-pr-7");
  // The top level must be left alone — only the environment we deploy was asked for.
  expect(scoped.name).toBe("myapp-api");
});

test("patches services[binding=API].service without touching other bindings", () => {
  const config = {
    services: [
      { binding: "OTHER", service: "keep-me" },
      { binding: "API", service: "myapp-api-staging" },
    ],
  };
  const patched = patchServiceBinding(config, undefined, "API", "myapp-api-pr-7") as any;
  expect(patched.services[1].service).toBe("myapp-api-pr-7");
  expect(patched.services[0].service).toBe("keep-me");
});

test("patches d1_databases[binding=DB].database_id and database_name", () => {
  const config = parseJsonc(API_CONFIG) as Record<string, any>;
  const patched = patchD1Database(config, "staging", "DB", {
    database_id: "pr-uuid",
    database_name: "myapp-pr-7",
  }) as any;
  expect(patched.env.staging.d1_databases[0].database_id).toBe("pr-uuid");
  expect(patched.env.staging.d1_databases[0].database_name).toBe("myapp-pr-7");
  // The R2 binding rides along untouched: previews deliberately share the staging bucket.
  expect(patched.env.staging.r2_buckets[0].bucket_name).toBe("myapp-media-staging");
});

test("patching does not mutate the input config object", () => {
  const config = parseJsonc(API_CONFIG) as Record<string, any>;
  const before = JSON.stringify(config);
  patchD1Database(config, "staging", "DB", { database_id: "pr-uuid" });
  patchWorkerName(config, "staging", "myapp-api-pr-7");
  expect(JSON.stringify(config)).toBe(before);
});

test("throws when the requested service binding is absent", () => {
  expect(() =>
    patchServiceBinding({ services: [{ binding: "OTHER" }] }, undefined, "API", "x"),
  ).toThrow(/binding "API"/);
  // No services array at all is the same failure, not a different one.
  expect(() => patchServiceBinding({}, undefined, "API", "x")).toThrow(/binding "API"/);
});

test("throws when the requested D1 binding is absent", () => {
  expect(() =>
    patchD1Database({ d1_databases: [] }, undefined, "DB", { database_id: "x" }),
  ).toThrow(/binding "DB"/);
  expect(() => patchD1Database({}, undefined, "DB", { database_id: "x" })).toThrow(/STAGING/);
});

test("throws when the binding exists only at the top level but an env was requested", () => {
  // The trap this catches: named environments do not inherit bindings, so patching the top level
  // and uploading with --env staging would deploy a preview still pointed at staging's database.
  const config = { d1_databases: [{ binding: "DB", database_id: "x" }], env: { staging: {} } };
  expect(() => patchD1Database(config, "staging", "DB", { database_id: "pr" })).toThrow(
    /env\.staging/,
  );
});

test("throws when the requested environment does not exist", () => {
  expect(() => patchWorkerName({ name: "a" }, "staging", "b")).toThrow(/env\.staging/);
});

test("applyPreviewPatches composes all three patches in one pass", () => {
  const config = parseJsonc(WEB_CONFIG) as Record<string, any>;
  const patched = applyPreviewPatches(config, {
    env: "staging",
    apiService: "myapp-api-pr-7",
  }) as any;
  expect(patched.env.staging.services[0].service).toBe("myapp-api-pr-7");
  // Web previews upload a VERSION of the existing staging Worker, so the name must survive.
  expect(patched.env.staging.name).toBe("myapp-staging");
});

test("applyPreviewPatches skips patches that were never requested", () => {
  const config = { name: "myapp-api" };
  expect(applyPreviewPatches(config, {})).toEqual({ name: "myapp-api" });
});

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------
test("parseArgs accepts both --flag value and --flag=value, and rejects unknown flags", () => {
  expect(parseArgs(["--config", "a.jsonc", "--d1-id=abc"])).toEqual({
    config: "a.jsonc",
    d1DatabaseId: "abc",
  });
  expect(() => parseArgs(["--nope", "x"])).toThrow(/Unknown argument/);
  expect(() => parseArgs([])).toThrow(/--config is required/);
  expect(() => parseArgs(["--config"])).toThrow(/needs a value/);
});

test("the default output path sits next to the source config", () => {
  // Wrangler resolves main/assets/migrations_dir relative to the config file, so /tmp would break
  // every one of them.
  expect(defaultOutPath("apps/api/wrangler.jsonc", "abcd1234")).toBe(
    "apps/api/wrangler.preview.abcd1234.json",
  );
});

test("end to end: emits parseable JSON, prints only the path, and never touches the input", async () => {
  const path = fixture(API_CONFIG);
  const before = readFileSync(path, "utf8");
  const { code, stdout, stderr } = await run([
    "--config",
    path,
    "--env",
    "staging",
    "--name",
    "myapp-api-pr-7",
    "--d1-id",
    "pr-uuid",
    "--d1-name",
    "myapp-pr-7",
  ]);
  expect(code).toBe(0);

  const lines = stdout.trim().split("\n");
  expect(lines.length).toBe(1);
  const out = lines[0]!;

  // Plain JSON — no comments, no trailing commas — so wrangler and JSON.parse both accept it.
  // (Asserting on the comment TEXT, not on "//": the surviving URLs contain "//" quite legitimately,
  // which is the whole point of the string-aware scanner.)
  const written = readFileSync(out, "utf8");
  expect(written).not.toContain("Never reachable from the browser");
  expect(written).not.toContain("Production bindings");
  const patched = JSON.parse(written);
  expect(patched.env.staging.name).toBe("myapp-api-pr-7");
  expect(patched.env.staging.d1_databases[0].database_id).toBe("pr-uuid");
  expect(patched.env.staging.d1_databases[0].database_name).toBe("myapp-pr-7");
  expect(patched.vars.DOCS_URL).toBe("https://example.com/docs");

  expect(readFileSync(path, "utf8")).toBe(before);
  expect(stderr).toContain("wrangler.jsonc");
});

test("end to end: web config gets its API service binding repointed", async () => {
  const path = fixture(WEB_CONFIG);
  const { code, stdout } = await run([
    "--config",
    path,
    "--env=staging",
    "--api-service=myapp-api-pr-7",
    "--out",
    join(tmp, "web-preview.json"),
  ]);
  expect(code).toBe(0);
  expect(stdout.trim()).toBe(join(tmp, "web-preview.json"));
  const patched = JSON.parse(readFileSync(join(tmp, "web-preview.json"), "utf8"));
  expect(patched.env.staging.services[0].service).toBe("myapp-api-pr-7");
});

test("end to end: exits non-zero and explains itself when a binding is missing", async () => {
  const path = fixture('{ "name": "myapp-api" }', "wrangler.json");
  const { code, stderr, stdout } = await run(["--config", path, "--d1-id", "pr-uuid"]);
  expect(code).toBe(1);
  expect(stderr).toContain('binding "DB"');
  // Nothing on stdout means a `CFG=$(...)` capture in the workflow comes back empty rather than
  // pointing at a half-patched file.
  expect(stdout.trim()).toBe("");
});
