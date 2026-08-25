#!/usr/bin/env bun
// Patch a Worker's wrangler config for a PR preview, then write it out as plain JSON.
//
// WHY THIS EXISTS
// `wrangler versions upload` and `wrangler deploy` can override a handful of things from the CLI
// (`--name`, `--var`), but they have NO flag for the two overrides a PR preview cannot live without:
//   * the target of a service binding — the web preview must call THIS PR's api Worker, not staging's
//   * a D1 `database_id`  — the api preview must read and write THIS PR's database, not staging's
// So we read the committed config, patch it in memory, and hand wrangler a `--config <path>` pointing
// at the result. That is the whole job.
//
// STRICTNESS IS THE POINT
// Every patch below throws when its target binding is absent. That is deliberate and is the single
// most important behaviour in this file. A "helpful" no-op — emitting a config that still names the
// staging service or the staging database_id — produces a preview that silently reads and writes
// STAGING DATA while looking green on the PR. A loud failure costs a re-run; a silent one corrupts
// the environment everyone shares. Fail.
//
// WHERE THE OUTPUT GOES
// The patched file is written NEXT TO the source config, not into /tmp. Wrangler resolves every
// relative path in a config (`main`, `assets.directory`, `migrations_dir`, `rules`) against the
// directory the config file lives in — move the file and all of them break. The random suffix keeps
// concurrent invocations from clobbering each other; CI checkouts are ephemeral, so nothing is left
// behind. Pass `--out` if you need a deterministic path.
//
// The path is the ONLY thing written to stdout, so the caller can do:
//   CFG=$(bun run scripts/preview-config.ts --config apps/api/wrangler.jsonc --d1-id "$ID" ...)
// Everything human-facing goes to stderr.
import { basename, dirname, join } from "node:path";

// --------------------------------------------------------------------------------------------
// JSONC → JSON (pure)
// --------------------------------------------------------------------------------------------
// wrangler.jsonc is JSONC: `//` line comments, `/* */` block comments and trailing commas, none of
// which `JSON.parse` accepts. Both scanners below are STRING-AWARE on purpose. The naive fix —
// regexing out everything from `//` to end of line — silently truncates any string value containing
// a URL (`"https://example.com"` → `"https:`), which then either throws far from the real cause or,
// worse, parses into a wrong value. There is a test for exactly that.

// Copies the JSON string literal that starts at `open` (which must index the opening quote),
// honouring backslash escapes so an escaped quote does not end the literal early. Returns the
// copied text and the index just past the closing quote.
const readStringLiteral = (source: string, open: number): readonly [string, number] => {
  let out = '"';
  let i = open + 1;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      out += ch + (source[i + 1] ?? "");
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
    if (ch === '"') break;
  }
  return [out, i] as const;
};

// Removes line and block comments. Newlines inside block comments are preserved so JSON.parse's
// "at position/line N" errors still point at the right line of the original file.
export const stripComments = (source: string): string => {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === '"') {
      const [literal, next] = readStringLiteral(source, i);
      out += literal;
      i = next;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
};

// Drops any comma whose next non-whitespace character closes an object or array. Runs AFTER
// stripComments, so `[1, /* why */ ]` has already become `[1,  ]` by the time it gets here.
export const stripTrailingCommas = (source: string): string => {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === '"') {
      const [literal, next] = readStringLiteral(source, i);
      out += literal;
      i = next;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < source.length && /\s/.test(source[j] ?? "")) j += 1;
      const closer = source[j];
      if (closer === "}" || closer === "]") {
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
};

export const parseJsonc = (source: string): unknown =>
  JSON.parse(stripTrailingCommas(stripComments(source)));

// --------------------------------------------------------------------------------------------
// Patching (pure)
// --------------------------------------------------------------------------------------------
export type WranglerConfig = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Named environments do NOT inherit bindings. Per Cloudflare's configuration docs, `services`,
// `d1_databases`, `r2_buckets`, `vars` and friends are non-inheritable: whatever `env.staging`
// declares is ALL that `--env staging` gets. So a preview that uploads with `--env staging` must be
// patched inside `env.staging`, not at the top level, or it patches a scope wrangler never reads.
const describeScope = (env: string | undefined): string => (env ? `env.${env}` : "the top level");

// Applies `patch` to the requested scope and rebuilds the config around it, leaving every other key
// (and every other environment) untouched.
export const inScope = (
  config: WranglerConfig,
  env: string | undefined,
  patch: (scope: WranglerConfig) => WranglerConfig,
): WranglerConfig => {
  if (env === undefined) return patch(config);
  const envs = config["env"];
  const scope = isRecord(envs) ? envs[env] : undefined;
  if (!isRecord(scope)) {
    throw new Error(
      `No "env.${env}" block in this config. Refusing to guess: patching the top level instead ` +
        `would leave the ${env} environment pointing at its own (staging) resources.`,
    );
  }
  return { ...config, env: { ...(isRecord(envs) ? envs : {}), [env]: patch(scope) } };
};

export const patchWorkerName = (
  config: WranglerConfig,
  env: string | undefined,
  name: string,
): WranglerConfig => inScope(config, env, (scope) => ({ ...scope, name }));

// Rewrites `services[].service` for the entry with the given binding. Throws if it is missing —
// see STRICTNESS IS THE POINT above: the alternative is a preview whose API calls land on staging.
export const patchServiceBinding = (
  config: WranglerConfig,
  env: string | undefined,
  binding: string,
  service: string,
): WranglerConfig =>
  inScope(config, env, (scope) => {
    const entries = scope["services"];
    const matches =
      Array.isArray(entries) &&
      entries.filter((e) => isRecord(e) && e["binding"] === binding).length;
    if (!matches) {
      throw new Error(
        `No services[] entry with binding "${binding}" in ${describeScope(env)}. ` +
          `Refusing to emit a preview config: without this rewrite the preview Worker would keep ` +
          `calling the staging api Worker, and nothing downstream would notice.`,
      );
    }
    return {
      ...scope,
      services: (entries as unknown[]).map((e) =>
        isRecord(e) && e["binding"] === binding ? { ...e, service } : e,
      ),
    };
  });

// Rewrites `database_id` (and optionally `database_name`) for the d1_databases entry with the given
// binding. Throws if it is missing — a preview that still carries the staging database_id would run
// migrations against, and write test rows into, the staging database.
export const patchD1Database = (
  config: WranglerConfig,
  env: string | undefined,
  binding: string,
  fields: { readonly database_id?: string; readonly database_name?: string },
): WranglerConfig =>
  inScope(config, env, (scope) => {
    const entries = scope["d1_databases"];
    const matches =
      Array.isArray(entries) &&
      entries.filter((e) => isRecord(e) && e["binding"] === binding).length;
    if (!matches) {
      throw new Error(
        `No d1_databases[] entry with binding "${binding}" in ${describeScope(env)}. ` +
          `Refusing to emit a preview config: without this rewrite the preview would migrate, seed ` +
          `and write into the STAGING database.`,
      );
    }
    return {
      ...scope,
      d1_databases: (entries as unknown[]).map((e) =>
        isRecord(e) && e["binding"] === binding
          ? {
              ...e,
              ...(fields.database_id === undefined ? {} : { database_id: fields.database_id }),
              ...(fields.database_name === undefined
                ? {}
                : { database_name: fields.database_name }),
            }
          : e,
      ),
    };
  });

export type PreviewPatch = {
  readonly env?: string;
  readonly name?: string;
  readonly apiService?: string;
  readonly serviceBinding?: string;
  readonly d1DatabaseId?: string;
  readonly d1DatabaseName?: string;
  readonly d1Binding?: string;
};

// Composes the three patches. Each is skipped only when it was never requested; a requested patch
// that cannot find its target throws rather than being dropped.
export const applyPreviewPatches = (
  config: WranglerConfig,
  patch: PreviewPatch,
): WranglerConfig => {
  const env = patch.env;
  const withName = patch.name === undefined ? config : patchWorkerName(config, env, patch.name);
  const withService =
    patch.apiService === undefined
      ? withName
      : patchServiceBinding(withName, env, patch.serviceBinding ?? "API", patch.apiService);
  const needsD1 = patch.d1DatabaseId !== undefined || patch.d1DatabaseName !== undefined;
  return needsD1
    ? patchD1Database(withService, env, patch.d1Binding ?? "DB", {
        ...(patch.d1DatabaseId === undefined ? {} : { database_id: patch.d1DatabaseId }),
        ...(patch.d1DatabaseName === undefined ? {} : { database_name: patch.d1DatabaseName }),
      })
    : withService;
};

// --------------------------------------------------------------------------------------------
// CLI (I/O)
// --------------------------------------------------------------------------------------------
const USAGE = `Usage: bun run scripts/preview-config.ts --config <wrangler.jsonc> [options]

  --config <path>          Source wrangler config (JSONC or JSON). Required.
  --env <name>             Patch inside env.<name> rather than the top level.
  --name <worker>          Rewrite the Worker name.
  --api-service <worker>   Rewrite services[binding=API].service.
  --service-binding <b>    Which service binding to rewrite (default: API).
  --d1-id <uuid>           Rewrite d1_databases[binding=DB].database_id.
  --d1-name <name>         Rewrite d1_databases[binding=DB].database_name.
  --d1-binding <b>         Which D1 binding to rewrite (default: DB).
  --out <path>             Where to write. Default: alongside --config, random suffix.

Prints the path of the patched JSON config on stdout; nothing else goes there.`;

type Options = PreviewPatch & { readonly config: string; readonly out?: string };

const FLAGS = {
  "--config": "config",
  "--env": "env",
  "--name": "name",
  "--api-service": "apiService",
  "--service-binding": "serviceBinding",
  "--d1-id": "d1DatabaseId",
  "--d1-name": "d1DatabaseName",
  "--d1-binding": "d1Binding",
  "--out": "out",
} as const;

export const parseArgs = (argv: readonly string[]): Options => {
  const collected: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i] ?? "";
    const eq = raw.indexOf("=");
    const [flag, inline] = eq > 1 ? [raw.slice(0, eq), raw.slice(eq + 1)] : [raw, undefined];
    const key = (FLAGS as Record<string, string | undefined>)[flag];
    if (key === undefined) throw new Error(`Unknown argument "${raw}".\n\n${USAGE}`);
    const value = inline ?? argv[++i];
    if (value === undefined) throw new Error(`"${flag}" needs a value.\n\n${USAGE}`);
    collected[key] = value;
  }
  const config = collected["config"];
  if (config === undefined) throw new Error(`--config is required.\n\n${USAGE}`);
  return { ...collected, config } as Options;
};

// Sits next to the source config so wrangler's relative-path resolution keeps working. See
// WHERE THE OUTPUT GOES above.
export const defaultOutPath = (configPath: string, suffix: string): string =>
  join(dirname(configPath), `wrangler.preview.${suffix}.json`);

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));
  const source = await Bun.file(options.config).text();

  let parsed: unknown;
  try {
    parsed = parseJsonc(source);
  } catch (error) {
    throw new Error(`Could not parse ${options.config} as JSONC: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) throw new Error(`${options.config} is not a JSON object.`);

  const patched = applyPreviewPatches(parsed, options);
  const out = options.out ?? defaultOutPath(options.config, crypto.randomUUID().slice(0, 8));
  // 2-space JSON so a failed CI run can be read straight out of the log.
  await Bun.write(out, `${JSON.stringify(patched, null, 2)}\n`);

  console.error(`Patched ${basename(options.config)} → ${out}`);
  console.log(out);
};

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(`preview-config: ${(error as Error).message}`);
    process.exit(1);
  }
}
