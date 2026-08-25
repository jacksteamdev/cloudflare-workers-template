// ok() is the guarantee that hc<AppType>'s inferred response type is true. If it ever
// passes an unvalidated body through, every client type silently becomes a claim nobody
// checked — so these tests exercise it through a real Hono app rather than a stub.
import { expect, test } from "bun:test";
import { type } from "arktype";
import { Hono } from "hono";
import { ok } from "./ok.ts";

const Item = type({ id: "number", name: "string" });

const app = new Hono()
  .get("/good", (c) => ok(c, Item, { id: 1, name: "x" }))
  .get("/created", (c) => ok(c, Item, { id: 2, name: "y" }, 201))
  .get("/bad-shape", (c) => ok(c, Item, { id: "not-a-number", name: "x" }))
  .get("/missing-field", (c) => ok(c, Item, { id: 3 }))
  .get("/raw-any", (c) => ok(c, Item, JSON.parse('{"id":4,"name":"z","extra":true}')));

test("a valid value is returned with its status", async () => {
  const res = await app.request("/good");
  expect(res.status).toBe(200);
  // `app.request()` on a typed Hono chain narrows .json() through ok()'s union
  // return type, so the body is read as unknown here. Real consumers get precise
  // types via hc<AppType>, which is what apps/web exercises.
  expect((await res.json()) as unknown).toEqual({ id: 1, name: "x" });

  const created = await app.request("/created");
  expect(created.status).toBe(201);
});

test("a value that fails its own schema becomes a 500, not a malformed 200", async () => {
  // This is the whole point: shipping the bad body would make the client's inferred
  // type a lie. A response that does not match its schema is a server bug.
  for (const path of ["/bad-shape", "/missing-field"]) {
    const res = await app.request(path);
    expect(res.status).toBe(500);
    expect((await res.json()) as unknown).toEqual({ error: "Internal Server Error" });
  }
});

test("the body the client receives survives a JSON round-trip", async () => {
  const res = await app.request("/raw-any");
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ id: 4, name: "z" });
  // Whatever ok() emitted must still satisfy the schema after serialisation.
  expect(Item(body) instanceof type.errors).toBe(false);
});
