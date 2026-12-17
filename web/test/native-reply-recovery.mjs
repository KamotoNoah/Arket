import { existsSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const connection = JSON.parse(readFileSync(process.argv[2], "utf8"));
const web = await createServer({
  logLevel: "silent",
  configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
  // Serve only the relay fixture. The SPA fallback boots the full wallet and
  // requests its own service descriptor before the test can open its channel.
  appType: "custom",
  cacheDir: "../.local/vite-native-reply",
  optimizeDeps: { entries: ["src/service.ts"] },
  server: { host: "127.0.0.1", port: 0, strictPort: true, hmr: false },
});
let browser;
try {
  web.middlewares.use("/__native_reply_fixture", (_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end("<!doctype html><title>Relay reply fixture</title>");
  });
  await web.listen();
  const address = web.httpServer.address();
  if (!address || typeof address === "string") throw new Error("No fixture server address.");
  const executablePath = process.env.ARKET_CHROMIUM ??
    (!existsSync(chromium.executablePath()) && existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage();
  let reads = 0, events = 0, bytes = 0;
  const subscriptions = new Set();
  page.on("websocket", socket => {
    socket.on("framesent", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      if (frame[0] === "REQ" && frame.slice(2).some(filter => filter["#X"])) {
        reads++; subscriptions.add(frame[1]);
      }
    });
    socket.on("framereceived", ({payload}) => {
      const frame = JSON.parse(payload.toString());
      if (frame[0] === "EVENT" && subscriptions.has(frame[1])) {
        events++; bytes += Buffer.byteLength(payload);
      }
    });
  });
  const fixtureURL = `http://127.0.0.1:${address.port}/__native_reply_fixture`;
  await page.goto(fixtureURL);
  const request = await page.evaluate(async descriptor => {
    globalThis.__ARKET_NATIVE_IDENTITY__ = descriptor;
    const { CoordinatorChannel, coordinatorPool } = await import("/src/service.ts");
    // Preparing a request needs the channel's reply key. Keep the relay offline
    // until Go has stored every wrapper, or a late live copy of the last part
    // can satisfy the assembly without an indexed read for that position.
    const pool = coordinatorPool();
    const connect = pool.ensureRelay.bind(pool);
    const { promise: stored, resolve: resume } = Promise.withResolvers();
    pool.ensureRelay = async (...args) => {
      await stored;
      return connect(...args);
    };
    const channel = new CoordinatorChannel(descriptor, pool);
    const attempt = channel.prepare("configuration", {});
    attempt.retry = true;
    window.readStoredReply = async () => {
      try {
        resume();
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
  const bounds = await page.evaluate(() => window.readStoredReply()).catch(error => {
    throw new Error(`Stored reply failed after ${reads} reads, ${events} events, ${bytes} bytes`, {cause:error});
  });
  process.stdout.write("restored unique reply\n" + JSON.stringify({...bounds,reads,events,bytes}) + "\n");
} finally {
  process.stdin.pause();
  try { await browser?.close(); } finally { await web.close(); }
}
