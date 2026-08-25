// Named *.e2e.ts, not *.spec.ts — deliberately, so a bare `bun test` at the repo root
// never sweeps Playwright specs into bun's runner and fails on unknown globals.
//
// In CI this runs against a DEPLOYED PR PREVIEW (BASE_URL), not a local server. That is
// why there is no e2e lane in ci.yml: e2e lives in deploy-preview.yml, where it
// exercises real workerd, a real service binding and a real per-PR D1 database.
import { expect, test } from "@playwright/test";

test("a todo can be added and completed", async ({ page }) => {
  await page.goto("/todos");
  await expect(page.getByRole("heading", { name: "Todos" })).toBeVisible();

  const title = `write the docs ${Date.now()}`;
  await page.getByPlaceholder("What needs doing?").fill(title);
  await page.getByRole("button", { name: "Add" }).click();

  const item = page.getByRole("listitem").filter({ hasText: title });
  await expect(item).toBeVisible();

  await item.getByRole("button", { name: "Done" }).click();
  await expect(item.getByRole("button", { name: "Done" })).toHaveCount(0);
});
