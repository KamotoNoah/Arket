import { expect, test, type Page } from "@playwright/test";
import { openSettingsSection } from "../../scripts/live-browser";
import { createWallet } from "./helpers";

test("the browser can install a standalone Arket without retaining the current URL or controlling the wallet", async ({ page }) => {
  await page.goto("/?temporary=1#help/start/install");
  await expect(page.getByRole("heading", {name: "Install the Arket web app"})).toBeVisible();
  const session = await page.context().newCDPSession(page);
  const {url, errors, data} = await session.send("Page.getAppManifest");
  expect(url).toBe(new URL("/manifest.json", page.url()).href);
  expect(errors).toEqual([]);
  const manifest = JSON.parse(data!);
  expect(manifest).toMatchObject({name: "Arket Mutinynet", short_name: "Arket Test",
    id: "/", start_url: "/", scope: "/", display: "standalone"});
  expect(manifest.icons).toEqual([
    {sizes: "192x192", type: "image/png", src: "/assets/brand/arket-192.png"},
    {sizes: "512x512", type: "image/png", src: "/assets/brand/arket-512.png"},
    {sizes: "512x512", type: "image/png", src: "/assets/brand/arket-maskable.png", purpose: "maskable"},
  ]);
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", manifest.icons[0].src);
  for (const {src, sizes} of manifest.icons) {
    const dimensions = await page.evaluate(async path => {
      const image = new Image();
      image.src = path;
      await image.decode();
      return image.naturalWidth + "x" + image.naturalHeight;
    }, src);
    expect(dimensions).toBe(sizes);
  }
  expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true);
  expect(page.workers()).toHaveLength(0);
});

function offer(page: Page, result: "accepted" | "dismissed" | "expired") {
  return page.evaluateHandle(result => {
    const gestures: boolean[] = [];
    const event = Object.assign(new Event("beforeinstallprompt", {cancelable: true}), {
      async prompt() {
        gestures.push(navigator.userActivation.isActive);
        if (result === "expired") throw new Error("private browser error");
        return {outcome: result};
      },
    });
    window.dispatchEvent(event);
    return gestures;
  }, result);
}

test("install is optional before sign-in and survives a lazy Help load, dismissal and expiry", async ({ page }) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.goto("/");
  const help = page.getByRole("button", {name: "Help", exact: true});
  await expect(help).toBeVisible();
  const first = await offer(page, "dismissed");
  await help.click();
  await page.getByRole("link", {name: "Install Arket", exact: true}).click();
  const install = page.getByRole("button", {name: "Install Arket"});
  await expect(install).toBeVisible();
  expect(await first.jsonValue()).toEqual([]);
  await install.click();
  expect(await first.jsonValue()).toEqual([true]);
  await expect(install).toHaveCount(0);
  await expect(page.getByText("Add to Home Screen", {exact: false}).first()).toBeVisible();
  await offer(page, "expired");
  await install.click();
  await expect(page.getByRole("article").getByRole("status")).toContainText("Try your browser’s menu");
  await expect(page.getByText(/private browser error/)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(help).toBeFocused();
  expect(page.workers()).toHaveLength(0);
});

test("wallet settings reuse the browser offer once and hide it after installation", async ({ page }) => {
  await page.goto("/");
  await createWallet(page, false);
  await openSettingsSection(page, "wallet");
  const maintenance = page.getByRole("checkbox", {name: "Allow Arkade to renew funds"});
  await expect(maintenance).toBeChecked();
  const app = page.getByRole("region", {name: "Web app"});
  await app.getByRole("link", {name: "Installation instructions"}).click();
  await expect(page.getByRole("heading", {name: "Install the Arket web app"})).toBeVisible();
  await page.keyboard.press("Escape");
  const accepted = await offer(page, "accepted");
  await app.getByRole("button", {name: "Install Arket"}).click();
  expect(await accepted.jsonValue()).toEqual([true]);
  await expect(app).toHaveCount(0);
  await expect(maintenance).toBeChecked();
});

test("a home screen launch never offers to install again", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", {value: true}));
  await page.goto("/");
  await page.getByRole("button", {name: "Help", exact: true}).click();
  await offer(page, "accepted");
  await expect(page.getByRole("link", {name: "Help Center", exact: true})).toBeVisible();
  await expect(page.getByRole("link", {name: "Install Arket", exact: true})).toHaveCount(0);
});
