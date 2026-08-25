#!/usr/bin/env bun
// `bun run dev` — starts both Workers and ties them to one Ctrl-C.
//
// A DEV/PROD ASYMMETRY YOU NEED TO KNOW ABOUT:
//
//   apps/api  runs under `wrangler dev`, i.e. REAL workerd, with real local D1 and R2.
//   apps/web  runs under `vite dev`, i.e. NODE, with adapter-cloudflare's platformProxy
//             supplying Miniflare-backed `platform.env`.
//
// So the web Worker is NOT executing in workerd during `bun run dev`. SvelteKit is not
// among the Cloudflare Vite plugin's officially supported frameworks (that list is
// TanStack Start and React Router v8), and sveltejs/kit#16705 — which would fix this —
// is still a draft as of 2026-08.
//
// Practical consequence: a bug that depends on runtime differences (Node globals that
// workerd lacks, subtle stream behaviour) will pass `dev` and fail `dev:edge` or, worse,
// production. When something behaves oddly, reach for `bun run dev:edge` before
// reaching for a debugger.
//
// The two processes also do not share a service binding in dev — see
// apps/web/src/lib/server/api.ts, which falls back to plain HTTP on localhost:8787.

const services = [
  { name: "api", cwd: "apps/api", cmd: ["bun", "run", "dev"], port: 8787 },
  { name: "web", cwd: "apps/web", cmd: ["bun", "run", "dev"], port: 5173 },
] as const;

const children = services.map((s) => {
  console.log(`▸ ${s.name}  http://localhost:${s.port}  (${s.cwd})`);
  return Bun.spawn(s.cmd, {
    cwd: s.cwd,
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, FORCE_COLOR: "1" },
  });
});

const shutdown = () => {
  for (const child of children) child.kill();
};

// Kill both on any exit path, so a crashed api never leaves a web server behind holding
// port 5173 — which then fails confusingly on the next `bun run dev`.
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", shutdown);

const codes = await Promise.all(children.map((c) => c.exited));
shutdown();
process.exit(codes.find((c) => c !== 0) ?? 0);
