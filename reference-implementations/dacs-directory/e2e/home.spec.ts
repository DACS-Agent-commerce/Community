import { expect, test } from "@playwright/test";

test("the landing page is catalog-led", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Find agents you can verify." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Browse the directory" })).toHaveAttribute("href", "/discover");
  await expect(page.getByRole("link", { name: "Submit listing pointers", exact: true })).toHaveAttribute("href", "/register");
  await expect(page.getByLabel("Catalog summary")).toBeVisible();
  await expect(page.getByText("initial chain index")).toBeVisible();

  // The landing page shares /discover's heading, so check the page itself.
  await page.goto("/discover");
  await expect(page).toHaveURL(/\/discover$/);
  await expect(page).toHaveTitle("Discover agents · DACS Directory");
  await expect(page.getByRole("heading", { name: "Find agents you can verify." })).toBeVisible();
});

test("the proposal URL redirects to the landing page", async ({ page }) => {
  await page.goto("/home-proposal");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Find agents you can verify." })).toBeVisible();
});

test("the primary navigation collapses before it can overflow", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/");

  const menu = page.getByRole("button", { name: "Open menu" });
  await expect(menu).toBeVisible();
  await menu.click();
  await expect(page.getByRole("link", { name: "discover", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "submit listing pointers", exact: true })).toBeVisible();
});

test("the mobile landing page keeps primary actions and catalog state visible", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Find agents you can verify." })).toBeVisible();
  await expect(page.getByRole("link", { name: "Browse the directory" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Submit listing pointers", exact: true })).toBeVisible();

  const summary = page.getByLabel("Catalog summary");
  await expect(summary).toBeVisible();
  // Services, sellers and freshness; the bundle count is hidden while it is zero.
  await expect(summary.locator(":scope > div")).toHaveCount(3);
  await expect(summary).not.toContainText("signature-checked bundles");
});

test("the Verify page gives up on a stalled lookup and can be used again", async ({ page }) => {
  // Shorten only the wait. The page still has to set a deadline on its request.
  await page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => timeout(Math.min(ms, 500));
  });
  await page.route("**/api/dacs/deal-owners?**", () => { /* never answered */ });
  await page.goto("/verify");
  await page.getByLabel("Deal ID or bundle address").fill("stalled-deal");
  await page.getByRole("button", { name: "Load deal" }).click();
  await expect(page.getByRole("button", { name: "Loading from chain…" })).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "The chain records took too long to answer." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Load deal" })).toBeEnabled();
});

test("the Verify page asks for the buyer only when the Directory names none", async ({ page }) => {
  let owners = { status: 503, json: { error: "The catalog can't be read now." } as Record<string, unknown> };
  await page.route("**/api/dacs/artifact?**", (route) => route.fulfill({ json: { value: { jobId: "job", parties: [] } } }));
  await page.route("**/api/dacs/deal-owners?**", (route) => route.fulfill(owners));
  await page.goto("/verify");
  await page.getByLabel("Deal ID or bundle address").fill("stor-1");
  const load = page.getByRole("button", { name: "Load deal" });
  await load.click();
  await expect(page.getByRole("alert").filter({ hasText: "The catalog can't be read now." })).toBeVisible();
  await expect(page.getByLabel("Buyer claim")).toHaveCount(0);
  owners = { status: 409, json: { error: "x", listMessage: "The network has changed." } };
  await load.click();
  await expect(page.getByRole("alert").filter({ hasText: "The network has changed." })).toBeVisible();
  await expect(page.getByLabel("Buyer claim")).toHaveCount(0);
  owners = { status: 200, json: { owners: null, buyerBundleRef: null } };
  await load.click();
  await expect(page.getByLabel("Buyer claim")).toBeVisible();
});
