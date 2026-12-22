// Exercise the prepared page, worker, storage and network in real Chromium.
// The connection bridge is mocked. Only native runners exercise the OS WebViews.
import {createHash, X509Certificate} from "node:crypto";
import {once} from "node:events";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {createServer} from "node:http";
import {join} from "node:path";
import {chromium} from "playwright";

const platform = process.argv[2];
if (!["windows", "macos", "ios"].includes(platform)) throw new Error("Expected windows, macos or ios");
const root = process.env.RUNNER_TEMP;
const web = platform === "ios" ? "native/ios/WebApp" : ".local/native-web";
const csp = platform === "ios"
  ? readFileSync(join(web, "native-csp.txt"), "utf8")
  : JSON.parse(readFileSync("native/tauri.conf.json", "utf8")).app.security.csp;
const cert = new X509Certificate(readFileSync(join(root, "route.crt")));
const spki = createHash("sha256").update(cert.publicKey.export({type: "spki", format: "der"})).digest("base64");

// Keep the page origin constant across restarts. Only the fixture files are served.
const assets = new Map(["connection.html", "index.html", "diagnostics.js", "page.js", "probe.js"].map(name =>
  ["/" + name, readFileSync(join(web, name))]));
const server = createServer((req, res) => {
  if (!assets.has(req.url)) return res.writeHead(404).end();
  res.setHeader("Content-Type", req.url.endsWith(".html") ? "text/html" : "text/javascript");
  res.setHeader("Content-Security-Policy", csp);
  res.end(assets.get(req.url));
});

async function launch(profile, mode, expected) {
  const context = await chromium.launchPersistentContext(profile, {
    args: [
      "--host-resolver-rules=MAP route.arket.test 127.0.0.1",
      "--ignore-certificate-errors-spki-list=" + spki,
      mode === "tor" ? "--proxy-server=socks5://127.0.0.1:19651" : "--no-proxy-server",
    ],
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(40_000); // Let the page report its own 35-second deadline first.
    await page.addInitScript(({mode, platform}) => {
      // Chromium has no Rust command bridge. Its fixture covers WebView
      // HTTPS/WSS and the SOCKS interruption, never native onion traffic.
      window.routeWebViewOnly = true;
      window.arketTorRoute = mode === "tor";
      window.arketMobileShell = platform === "ios";
      window.__TAURI__ = {core: {async invoke(name, args) {
        if (name === "connection_choice") {
          if (location.pathname !== "/connection.html") return {saved: mode, status: "running", processRoute: mode};
          return mode === "tor" ? {saved: "tor", status: "starting"} : {saved: null, status: "first"};
        }
        if (name !== "set_connection" || !["direct", "tor"].includes(args.choice) || window.nextChoice) {
          throw new Error("Unexpected connection command " + name);
        }
        window.nextChoice = args.choice;
      }}};
    }, {mode, platform});

    const visit = async name => {
      await page.goto("http://127.0.0.1:" + server.address().port + "/" + name);
      const choice = await page.waitForFunction(() => document.title.startsWith("ARKET_ROUTE_ERROR ") || window.nextChoice);
      const title = await page.title();
      if (title.startsWith("ARKET_ROUTE_ERROR ")) throw new Error(title);
      return choice.jsonValue();
    };
    // First launch starts on the connection screen. iOS returns there to bootstrap Tor.
    if (expected === "tor" || (platform === "ios" && mode === "tor")) {
      const selected = await visit("connection.html");
      if (selected !== mode) throw new Error(`Expected the connection screen to choose ${mode}, got ${selected}`);
    }

    // Start listening before navigation so even an immediate /finished counts.
    const finished = page.waitForResponse("https://route.arket.test:19650/finished").then(response => {
      if (response.status() !== 200) throw new Error("Unexpected /finished status " + response.status());
      return "finished";
    });
    const observed = await Promise.race([visit("index.html"), finished]);
    if (observed !== expected) throw new Error(`From ${mode} expected ${expected}, got ${observed}`);
    console.log(`Chromium (${platform} fixture, mocked bridge) ${mode} → ${observed}`);
  } finally {
    await context.close();
  }
}

const profile = mkdtempSync(join(root, "route-profile-"));
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await launch(profile, "direct", "tor");
  await launch(profile, "tor", "direct");
  await launch(profile, "direct", "finished");
} finally {
  server.close();
  rmSync(profile, {recursive: true, force: true});
}
