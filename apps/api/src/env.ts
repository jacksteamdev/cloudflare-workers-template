// This Worker's bindings, declared EXPLICITLY rather than taken from the global `Env` /
// `Cloudflare.Env` that `wrangler types` generates.
//
// That is not a style preference, it is a monorepo requirement. apps/web imports
// `AppType` from this package for Hono RPC, which pulls these source files into web's
// compilation — where web's OWN generated global `Env` (ASSETS, API) is in scope and
// shadows this one. The result is `Property 'DB' does not exist on type 'Env'` reported
// against api's source, from web's typecheck, with nothing wrong in either package.
//
// A global type only works when exactly one package compiles it. An explicit exported
// type travels correctly into any consumer's compilation.
export type Env = {
  DB: D1Database;
  MEDIA: R2Bucket;
  /** Not a wrangler binding — injected per-deploy by deploy-preview.yml as
   *  `--var KEY_PREFIX:pr-42/`, so PR previews can share the staging R2 bucket
   *  without colliding. See src/storage.ts. */
  KEY_PREFIX?: string;
};
