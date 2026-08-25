// These tests exist to hold two specific defects closed. Both were found by running the
// code, not by reading it, and both are silent failures — nothing type-checks wrong and
// nothing throws. If either regresses, the API lies to its own client.
import { expect, test } from "bun:test";
import { type } from "arktype";
import { NewTodo, Todo } from "./schema.ts";

const rejected = (out: unknown) => out instanceof type.errors;

test("NewTodo omits server-owned columns", () => {
  expect(rejected(NewTodo({ title: "hi" }))).toBe(false);
  expect(rejected(NewTodo({}))).toBe(true);
});

test("NewTodo rejects undeclared keys — no client-controlled mass assignment", () => {
  // Without .onUndeclaredKey('reject') these pass and reach .values() on the insert,
  // letting a client set its own primary key.
  expect(rejected(NewTodo({ title: "hi", id: 999 }))).toBe(true);
  expect(rejected(NewTodo({ title: "hi", done: true }))).toBe(true);
  expect(rejected(NewTodo({ title: "hi", createdAt: "2026-01-01T00:00:00Z" }))).toBe(true);
});

test("a validated Todo survives the JSON round-trip the client actually sees", () => {
  // The regression guard for timestamp columns. With `integer({mode:'timestamp'})` the
  // server validates a Date, c.json() stringifies it, and re-validating what the client
  // receives FAILS — while hc<AppType> still claims Date. ISO text keeps this honest.
  const row = { id: 1, title: "hi", done: false, createdAt: "2026-01-01T00:00:00.000Z" };
  const validated = Todo(row);
  expect(rejected(validated)).toBe(false);

  const overWire = JSON.parse(JSON.stringify(validated));
  expect(typeof overWire.createdAt).toBe("string");
  expect(rejected(Todo(overWire))).toBe(false);
});

test("Todo rejects a row whose shape does not match the table", () => {
  expect(rejected(Todo({ id: 1, title: "hi" }))).toBe(true);
  expect(rejected(Todo({ id: "not-a-number", title: "hi", done: false, createdAt: "x" }))).toBe(
    true,
  );
});
