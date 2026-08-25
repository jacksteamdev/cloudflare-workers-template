-- Seed data for PR-preview databases, applied after migrations run from empty.
--
-- Deliberately a committed file rather than a clone of staging: it is deterministic,
-- it is reviewable in the PR diff, it keeps the rows-written meter cheap (D1's free
-- tier caps at 100k writes/day ACCOUNT-WIDE — a chatty seed can make production start
-- erroring), and it means every preview exercises the migration chain from zero.
--
-- DELETE ME along with the rest of the todos slice.
INSERT INTO todos (title, done) VALUES
  ('Read the README', 1),
  ('Run bun run setup', 0),
  ('Delete the example slice', 0);
