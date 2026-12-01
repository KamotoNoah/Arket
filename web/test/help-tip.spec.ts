import { test, expect } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer, origin: string;
test.beforeAll(async () => {
  server = await createServer({ configFile: "web/vite.config.ts", server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false } });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No isolated controls port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); });

for (const touch of [false, true]) test(`help is readable, dismissible and keeps payment drafts (${touch ? "touch" : "keyboard and pointer"})`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: touch ? 320 : 1440, height: 844 }, hasTouch: touch, isMobile: touch, reducedMotion: "reduce" });
  try {
    const page = await context.newPage(), errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/wasm_exec.js");
    await page.evaluate(async () => { const { mountHelpControls } = await import(/* @vite-ignore */ "/test/" + "help-tip-browser.tsx"); mountHelpControls(); });
    const dialog = page.getByRole("dialog", { name: "Payment review" }), input = dialog.getByLabel("Amount", { exact: true }), help = dialog.getByRole("button", { name: "About Amount" });
    await expect(input).toBeFocused();
    await input.fill("4321");
    await expect(dialog.getByText("1,000 sats + 10 sats fee = 1,010 sats total.")).toBeVisible();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    if (touch) await help.tap(); else await help.focus();
    const tip = page.getByRole("tooltip");
    await expect(tip).toBeVisible();
    await expect(help).toHaveAccessibleDescription("Review the exact amount and fee before approving.");
    expect(await page.locator("body").getAttribute("data-submitted")).toBeNull();
    const box = (await tip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(15); expect(box.x + box.width).toBeLessThanOrEqual((touch ? 320 : 1440) - 15);
    if (touch) {
      await help.tap(); await expect(tip).toHaveCount(0);
      await help.tap(); await expect(tip).toBeVisible();
      await input.tap(); await expect(tip).toHaveCount(0);
    } else {
      await page.keyboard.press("Escape"); await expect(tip).toHaveCount(0); await expect(dialog).toBeVisible();
      // Moving onto the text keeps hover help readable and selectable.
      await input.focus(); await help.hover(); await tip.hover(); await expect(tip).toBeVisible();
      await page.mouse.move(5, 5); await expect(tip).toHaveCount(0);
      // Pinned help survives pointer exit; Escape dismisses only that top layer.
      await help.click(); await page.mouse.move(5, 5); await expect(tip).toBeVisible();
      await page.keyboard.press("Escape"); await expect(tip).toHaveCount(0); await expect(dialog).toBeVisible();
    }
    await expect(input).toHaveValue("4321");
    await input.focus(); await page.keyboard.press("Escape"); await expect(dialog).not.toBeVisible();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
