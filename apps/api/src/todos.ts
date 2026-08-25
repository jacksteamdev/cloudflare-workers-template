// DELETE ME — the example slice. This is the reference for adding your own resource.
import { arktypeValidator } from "@hono/arktype-validator";
import { NewTodo, Todo, todos } from "@myapp/shared/schema";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { getDb } from "./db.ts";
import { ok } from "./ok.ts";
import type { Env } from "./env.ts";

// ROUTES MUST STAY CHAINED. `AppType` accumulates through `.get().post()`; writing
// these as separate `app.get(...)` statements silently drops them from the exported
// type, and the web client goes untyped without a single error anywhere.
export const todosRoutes = new Hono<{ Bindings: Env }>()
  .get("/", async (c) => {
    const rows = await getDb(c.env.DB).select().from(todos).orderBy(desc(todos.createdAt));
    return ok(c, Todo.array(), rows);
  })
  .post("/", arktypeValidator("json", NewTodo), async (c) => {
    const [row] = await getDb(c.env.DB).insert(todos).values(c.req.valid("json")).returning();
    return ok(c, Todo, row, 201);
  })
  .patch("/:id/done", async (c) => {
    const id = Number(c.req.param("id"));
    const [row] = await getDb(c.env.DB)
      .update(todos)
      .set({ done: true })
      .where(eq(todos.id, id))
      .returning();
    return row ? ok(c, Todo, row) : c.json({ error: "Not Found" } as const, 404);
  });
