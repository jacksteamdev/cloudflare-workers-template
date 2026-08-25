// Pulls in the Cloudflare binding types that `wrangler types` writes to
// ../worker-configuration.d.ts. It is referenced from here rather than via
// `compilerOptions.types` because that field takes PACKAGE names, not relative file
// paths — sv scaffolds it the wrong way and svelte-check warns about it.
//
// Overriding `include` in tsconfig.json would work too, but that REPLACES the list
// SvelteKit generates in .svelte-kit/tsconfig.json rather than adding to it, and that
// list changes between SvelteKit versions.
/// <reference path="../worker-configuration.d.ts" />

declare global {
  namespace App {
    interface Platform {
      env: Env;
      ctx: ExecutionContext;
      caches: CacheStorage;
      cf?: IncomingRequestCfProperties;
    }
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface PageState {}
  }
}

export {};
