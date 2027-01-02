import { chromium, expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const DIST = path.resolve(import.meta.dirname, "../../dist");
const AXE = readFileSync(path.resolve(import.meta.dirname, "../../node_modules/axe-core/axe.min.js"), "utf8");
const SHOTS = process.env.SCREENSHOTS;

const test = base.extend<{ context: BrowserContext; origin: string; app: Page; outside: string[]; problems: string[] }>({
  context: async ({}, use) => {
    const profile = await mkdtemp(path.join(tmpdir(), "eradicatespam-"));
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium", viewport: { width: 1200, height: 850 },
      args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
    });
    await use(context);
    await context.close();
    await rm(profile, { recursive: true, force: true });
  },
  origin: async ({ context }, use) => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    await use(worker.url().replace(/\/background\.js$/, ""));
  },
  outside: async ({ context }, use) => {
    const urls: string[] = [];
    context.on("request", (r) => { if (/^https?:/.test(r.url())) urls.push(r.url()); });
    await use(urls);
  },
  problems: async ({}, use) => { await use([]); },
  app: async ({ context, origin, outside, problems }, use) => {
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(e.message));
    page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
    await page.goto(`${origin}/app.html`);
    await use(page);
    expect(problems, "errors in the page").toEqual([]);
    expect(outside, "requests to the internet").toEqual([]);
  },
});

/** Accessibility and overflow checks in both colour schemes and two widths. */
async function inspect(page: Page, name: string) {
  for (const [size, width, height] of [["wide", 1200, 850], ["phone", 375, 800]] as const) {
    await page.setViewportSize({ width, height });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      // evaluate() is not subject to the page's content security policy.
      const violations = await page.evaluate(`(async () => {
        if (!window.axe) { ${AXE} }
        const r = await axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] });
        return r.violations.map(v => v.id + ": " + v.nodes.map(n => n.target + " " + n.failureSummary).join(" | "));
      })()`);
      expect.soft(violations, `${name} ${size} ${colorScheme}`).toEqual([]);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect.soft(overflow, `${name} ${size}: sideways scrolling`).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}-${size}-${colorScheme}.png`, fullPage: !(await page.locator("dialog[open]").count()) });
    }
  }
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.emulateMedia({ colorScheme: "light" });
}

const go = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name }).click();
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
const dialog = (page: Page) => page.getByRole("dialog");

async function connectSample(page: Page) {
  await go(page, "Set up");
  await button(page, "Try the sample mailbox").click();
  await expect(page.getByText("you@sample.example is connected.")).toBeVisible();
}
async function addRule(page: Page, look: string, value: string, action: RegExp) {
  await go(page, "Rules");
  await button(page, "New rule").click();
  await page.getByLabel("Look at").selectOption({ label: look });
  await page.locator("#rule-value").fill(value);
  await page.getByRole("radio", { name: action }).check();
  await button(page, "Save and turn on").click();
  if (!String(action).includes("review")) await dialog(page).getByRole("button", { name: "Turn on rule" }).click();
  await expect(page.getByText("Rule saved and turned on.")).toBeVisible();
}

test("first run explains itself and asks for nothing up front", async ({ app, context, origin }) => {
  await expect(app.getByRole("heading", { name: "Set up EradicateSpam" })).toBeVisible();
  await expect(app.getByText("Not set up in this build")).toHaveCount(2);
  const worker = context.serviceWorkers()[0]!;
  expect(await worker.evaluate(() => chrome.permissions.getAll())).toMatchObject({ permissions: ["alarms", "identity", "storage"], origins: [] });
  await inspect(app, "1-setup");
  for (const [screen, heading] of [["Dashboard", "No accounts connected"], ["Rules", "No rules yet"], ["Review log", "The log is empty"]] as const) {
    await go(app, screen);
    await expect(app.getByRole("heading", { name: heading })).toBeVisible();
  }
  await app.goto(`${origin}/app.html#/dashboard`);
  await expect(app.getByRole("switch", { name: "Automatic actions" })).toBeDisabled();
  await inspect(app, "2-dashboard-empty");
});

test("test, apply and undo a rule by hand", async ({ app }) => {
  await connectSample(app);
  await go(app, "Rules");
  await button(app, "New rule").click();
  await expect(app.getByRole("radio", { name: /Mark for review/ })).toBeChecked();
  await app.getByLabel("Look at").selectOption({ label: "Sender domain" });
  await app.locator("#rule-value").fill("com");
  await expect(app.locator("#rule-errors .error")).toBeVisible();
  await inspect(app, "3-rule-error");
  await app.locator("#rule-value").fill("megaprizes.example");
  await app.getByRole("radio", { name: /Move to Trash/ }).check();
  await button(app, "Test against my inbox").click();
  await expect(app.getByText("2 matches in the 10 inbox messages checked.")).toBeVisible();
  await inspect(app, "4-rule-test");
  await button(app, "Save paused").click();
  await expect(app.getByText("Rule saved. It is paused")).toBeVisible();

  await button(app, /^Test or apply/).click();
  await button(app, "Test against my inbox").click();
  await button(app, "Select all").click();
  await button(app, "Apply to selected (2)").click();
  await expect(dialog(app)).toContainText("2 messages will be moved");
  await dialog(app).getByRole("button", { name: "Apply" }).click();
  await expect(app.getByText("2 moved.")).toBeVisible();

  await go(app, "Review log");
  await expect(app.getByText("Moved to Trash")).toHaveCount(2);
  await app.getByLabel("Group by").selectOption({ label: "Domain" });
  await inspect(app, "5-log-grouped");
  await button(app, "Undo 2 from megaprizes.example").click();
  await dialog(app).getByRole("button", { name: "Restore" }).click();
  await expect(app.getByText("2 messages restored.")).toBeVisible();
  await expect(app.locator(".tag", { hasText: "Restored" })).toHaveCount(2);
});

test("automation needs consent, leaves old mail alone, and can be undone", async ({ app, context, origin }) => {
  await connectSample(app);
  await addRule(app, "Sender domain", "megaprizes.example", /Move to Trash/);
  await addRule(app, "Subject text", "limited time offer", /Mark for review/);
  await go(app, "Dashboard");
  const toggle = app.getByRole("switch", { name: "Automatic actions" });
  await toggle.click();
  await inspect(app, "6-consent");
  await app.keyboard.press("Escape");
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeFocused();
  await toggle.click();
  await dialog(app).getByRole("button", { name: "Turn on" }).click();
  await expect(toggle).toBeChecked();
  await button(app, "Check now").click();
  await expect(app.getByText("Check finished.")).toBeVisible();
  await expect(app.getByText("Nothing yet")).toBeVisible();

  await button(app, "Receive sample mail").click();
  await expect(app.getByText("Moved to Trash")).toHaveCount(1);
  await expect(app.locator(".tag", { hasText: "Needs review" })).toHaveCount(1);
  const worker = context.serviceWorkers()[0]!;
  expect(await worker.evaluate(() => chrome.alarms.get("check-mail"))).toMatchObject({ periodInMinutes: 5 });
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe("1");
  await inspect(app, "7-dashboard-active");

  const popup = await context.newPage();
  await popup.goto(`${origin}/popup.html`);
  await expect(popup.getByText("1 message waiting for review.")).toBeVisible();
  if (SHOTS) { await popup.setViewportSize({ width: 320, height: 300 }); await popup.screenshot({ path: `${SHOTS}/8-popup.png` }); }
  await popup.close();

  await button(app, "Undo: One last chance to win").click();
  await expect(app.getByText("1 message restored.")).toBeVisible();
  await button(app, "Check now").click();
  await expect(app.getByText("Check finished.")).toBeVisible();
  await expect(app.getByText("Moved to Trash")).toHaveCount(0);

  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect.poll(() => worker.evaluate(() => chrome.alarms.get("check-mail"))).toBeFalsy();
});

test("the safety limit stops a bulk move", async ({ app }) => {
  await connectSample(app);
  await addRule(app, "Sender domain", "megaprizes.example", /Move to Trash/);
  await addRule(app, "Sender domain", "cheapmeds.example", /Move to Spam/);
  await go(app, "Settings");
  await app.getByLabel("Most messages at once").fill("1");
  await app.keyboard.press("Tab");
  await expect(app.getByText("Saved.")).toBeVisible();
  await go(app, "Dashboard");
  const toggle = app.getByRole("switch", { name: "Automatic actions" });
  await toggle.click();
  await dialog(app).getByRole("button", { name: "Turn on" }).click();
  await button(app, "Receive sample mail").click();
  await expect(toggle).not.toBeChecked();
  await expect(app.locator(".tag", { hasText: "Needs review" })).toHaveCount(2);
  await expect(app.getByText(/Moved to/)).toHaveCount(0);
  await inspect(app, "9-limit");
});

test("manage rules, settings and data", async ({ app }) => {
  await connectSample(app);
  await addRule(app, "Sender domain", "megaprizes.example", /Move to Trash/);
  await button(app, "New rule").click();
  await app.locator("#rule-value").fill("deals@megaprizes.example");
  await expect(app.locator("#rule-errors .note")).toBeVisible();
  await app.getByLabel("Look at").selectOption({ label: "Sender domain" });
  await app.locator("#rule-value").fill("megaprizes.example");
  await expect(app.locator("#rule-errors .note.bad")).toBeVisible();
  await button(app, "Save paused").click();
  await expect(app.getByRole("heading", { name: "New rule" })).toBeVisible();
  await button(app, "Cancel").click();
  await button(app, /^Pause/).click();
  await expect(app.getByText("Rule paused.")).toBeVisible();
  await button(app, "Look at my inbox").click();
  await expect(app.getByText("From 10 messages.")).toBeVisible();
  await inspect(app, "10-rules");
  await button(app, /^Delete:/).click();
  await dialog(app).getByRole("button", { name: "Delete rule" }).click();
  await expect(app.getByText("No rules yet")).toBeVisible();

  await go(app, "Settings");
  await app.getByLabel("Address or domain").fill("family.example");
  await button(app, "Protect").click();
  await expect(app.getByText("family.example is protected.")).toBeVisible();
  await inspect(app, "11-settings");
  await button(app, "Disconnect you@sample.example").click();
  await dialog(app).getByRole("button", { name: "Disconnect" }).click();
  await expect(app.getByText("No accounts connected.")).toBeVisible();
  await button(app, "Erase everything").click();
  await dialog(app).getByRole("button", { name: "Erase everything" }).click();
  await expect(app.getByRole("heading", { name: "Set up EradicateSpam" })).toBeVisible();
  expect(await app.evaluate(() => chrome.storage.local.get(null))).toEqual({});
});
