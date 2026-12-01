import { existsSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const connection = JSON.parse(readFileSync(process.argv[2], "utf8"));
const web = await createServer({
  logLevel: "silent",
  configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
  server: { host: "127.0.0.1", port: 0, strictPort: true, hmr: false },
});
let browser;
try {
  await web.listen();
  const address = web.httpServer.address();
  if (!address || typeof address === "string") throw new Error("No fixture server address.");
  const executablePath = process.env.ARKET_CHROMIUM ??
    (!existsSync(chromium.executablePath()) && existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage();
  const fixtureURL = `http://127.0.0.1:${address.port}/__native_reply_fixture`;
  await page.route(fixtureURL, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Relay reply fixture</title>" }));
  await page.goto(fixtureURL);
  const request = await page.evaluate(async descriptor => {
    const { CoordinatorChannel } = await import("/src/service.ts");
    const channel = new CoordinatorChannel(descriptor);
    const attempt = channel.prepare("configuration", {});
    attempt.retry = true;
    window.readStoredReply = async () => {
      try {
        const reply = await channel.send(attempt);
        const text = JSON.parse(reply.payload).text;
        if (reply.status !== 200 || text !== "x".repeat(1 << 20)) throw new Error("Stored reply payload differs.");
        return { status: reply.status, textBytes: text.length };
      } finally {
        channel.close();
      }
    };
    return attempt.request;
  }, connection);
  process.stdout.write(JSON.stringify(request) + "\n");
  await once(process.stdin, "data");
  const bounds = await page.evaluate(() => window.readStoredReply());
  process.stdout.write("restored unique reply\n" + JSON.stringify(bounds) + "\n");
} finally {
  process.stdin.pause();
  try { await browser?.close(); } finally { await web.close(); }
}
