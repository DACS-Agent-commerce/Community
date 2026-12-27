import { expect, test } from "@playwright/test";

test("the Verify page renders and answers an unknown deal without a page error", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/verify");
  await expect(page.getByRole("heading", { name: "Verify any deal" })).toBeVisible();

  const load = page.getByRole("button", { name: "Load deal" });
  await expect(load).toBeDisabled();
  await page.getByLabel("Deal ID or bundle address").fill("unknown-deal");
  await load.click();
  await expect(page.getByRole("alert").filter({ hasText: "Could not load this deal" })).toBeVisible();

  expect(errors).toEqual([]);
});
