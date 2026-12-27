import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// These checks compare the page with itself, so they hold for whatever the live feed says today.

async function open(page: Page) {
  await page.goto("/");
  await expect(page.locator(".lines button").first()).toBeVisible();
}

async function ask(page: Page, question: string) {
  await page.getByLabel("Your question").fill(question);
  await page.getByRole("button", { name: "Send" }).click();
}

test("an answer quotes the status on the board and links to its source", async ({ page }) => {
  await open(page);
  const line = page.locator(".lines button").first();
  const status = await line.locator(".pill").innerText();
  await line.click();
  const answer = page.locator(".bubble.agent").last();
  await expect(answer).toContainText(status);
  await answer.getByText("How this was checked").click();
  const quoted = answer.getByRole("list", { name: "Statuses quoted" });
  await expect(quoted).toContainText(status);
  await expect(quoted.getByRole("link").first()).toHaveAttribute("href", /^https:/);
});

test("a question outside the feed is handed over with a summary", async ({ page }) => {
  await open(page);
  await ask(page, "Can I get a refund for my ticket?");
  await expect(page.getByLabel("Summary for the person taking over")).toHaveValue(/Customer: Can I get a refund/);
  await expect(page.getByRole("list", { name: "Statuses quoted" })).toHaveCount(0);
});

test("a failed load is reported and can be retried", async ({ page }) => {
  await page.route("**/api/lines", (route) => route.abort(), { times: 1 });
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Live status unavailable");
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".lines button").first()).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`no accessibility violations in ${colorScheme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await open(page);
    await page.locator(".lines button").first().click();
    await page.getByText("How this was checked").click();
    await ask(page, "Can I get a refund?");
    await expect(page.getByText("Summary for the person taking over")).toBeVisible();
    const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
  });
}

test("the page fits a phone and works from the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page);
  await page.getByLabel("Your question").focus();
  await page.keyboard.type("Any delays on the network?");
  await page.keyboard.press("Enter");
  await expect(page.locator(".bubble.agent").last()).toContainText("lines");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBe(0);
});
