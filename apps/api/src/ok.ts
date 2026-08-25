// The ONLY way to return JSON from a handler.
//
// Why it exists: Hono RPC infers the client's response type from whatever the handler
// returns. A D1 row arrives as `any`, so without this the client would be handed `any`
// wearing a costume — `hc<AppType>` would confidently report a type nothing validated.
// Passing every response through its schema makes the handler's return type genuinely
// the schema, which is what makes the inferred client type trustworthy.
//
// arktype implements Standard Schema v1, so these same schemas also plug straight into
// @hono/arktype-validator on the request side.
import { type } from "arktype";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export const ok = <const T>(
  c: Context,
  schema: { (data: unknown): T | type.errors },
  value: unknown,
  status: ContentfulStatusCode = 200,
) => {
  const validated = schema(value);
  if (validated instanceof type.errors) {
    // A response that does not match its own schema is a server bug, not a client
    // one — surface it as a 500 rather than shipping a malformed body.
    console.error("response failed its schema", validated.summary);
    return c.json({ error: "Internal Server Error" } as const, 500);
  }
  return c.json(validated, status);
};
