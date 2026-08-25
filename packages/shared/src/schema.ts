// The single source of truth for the domain. Drizzle table definitions live here, and
// every request/response schema is DERIVED from them via drizzle-arktype — so a schema
// can never silently drift from the migration that shapes the column.
//
// This package owns no runtime behaviour: apps/api imports the tables to query D1,
// apps/web imports the arktype types for forms and optimistic state.
//
// DELETE ME — `todos` is the example slice. Replace it with your own domain.
import { type } from "arktype";
import { createInsertSchema, createSelectSchema } from "drizzle-arktype";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const todos = sqliteTable("todos", {
  id: integer().primaryKey({ autoIncrement: true }),
  title: text().notNull(),
  done: integer({ mode: "boolean" }).notNull().default(false),

  // TIMESTAMPS ARE ISO TEXT, NOT `integer({ mode: 'timestamp' })`. This is deliberate
  // and it is the single most important convention in this file.
  //
  // Drizzle's timestamp mode derives `type.Date`, which demands a real Date instance.
  // That schema then validates fine on the server — and `c.json()` immediately
  // serialises the Date to a string, so the CLIENT receives a string while
  // `hc<AppType>` reports `Date`. The inferred type is a lie, which defeats the entire
  // point of routing responses through `ok()`. Verified in schema.test.ts.
  //
  // ISO text is honest end-to-end: string in SQLite, string over the wire, string in
  // the client. It also sorts lexicographically, which is what you want for ordering.
  // SQLite has no native date type either way.
  createdAt: text("created_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

/** Response shape. Derived, so it always matches the table. */
export const Todo = createSelectSchema(todos);

// `.onUndeclaredKey('reject')` is NOT optional. arktype is non-exhaustive by default,
// so without it `{ title, id: 999, done: true }` validates cleanly and both extra keys
// flow through `c.req.valid('json')` into `.values()` — client-controlled mass
// assignment over the primary key. Every insert/update schema needs this.
export const NewTodo = createInsertSchema(todos)
  .omit("id", "createdAt", "done")
  .onUndeclaredKey("reject");

/** List envelope. Hand-written: derivation covers row shapes, not aggregates. */
export const TodoList = type({ todos: Todo.array() });

export type Todo = typeof Todo.infer;
export type NewTodo = typeof NewTodo.infer;
