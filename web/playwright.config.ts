import { defineConfig, chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { fileURLToPath } from "node:url";

const chromiumExecutable =
  process.env.ARKET_CHROMIUM ||
  (!existsSync(chromium.executablePath()) && existsSync("/usr/bin/chromium")
    ? "/usr/bin/chromium"
    : undefined);
// Browser checks use the same configurable artifact root as the build scripts.
const artifactRoot = execFileSync("node", [fileURLToPath(new URL("../scripts/artifact-root.mjs", import.meta.url))], {encoding: "utf8"}).trim();
const artifactEnv: Record<string, string> = existsSync(artifactRoot)
  ? {
      TMPDIR: process.env.TMPDIR || `${artifactRoot}/tmp`,
      GOTMPDIR: process.env.GOTMPDIR || `${artifactRoot}/tmp`,
      GOCACHE: process.env.GOCACHE || `${artifactRoot}/go-build-cache`,
      GOMODCACHE: process.env.GOMODCACHE || `${artifactRoot}/go-mod-cache`,
    }
  : {};

const workersByCPU = availableParallelism() - 1;
const memory = Math.min(totalmem(), process.constrainedMemory() || totalmem());
// Leave capacity for PostgreSQL, the coordinator and the Playwright runner.
const workersByMemory = Math.floor((memory - 1024 ** 3) / (2 * 1024 ** 3));
const workers = Math.max(1, Math.min(8, workersByCPU, workersByMemory));
const serial = !!(process.env.ARKET_UI_REVIEW || process.env.ARKET_UI_LIGHTNING || process.env.ARKET_TRADE_PROFILE);
// These cases use private fixtures or read-only visual scenes. Keep cases
// that mutate the shared coordinator or share writable files serialized.
const isolatedSpecs = ["async-trade", "bitcoin-dispute-product", "bitcoin-recovery", "boarding-recovery", "early-cancel",
  "lightning", "live-trade", "market-settings", "offer-availability", "offer-renewal", "offer-wizard", "ordinary-restore", "payment-window",
  "post-match-pairing", "premium", "publish-responsive", "range-market", "telegram", "trade",
  "sdk-maintenance", "sdk-withdrawal", "standing", "standing-adversity", "standing-window", "unattended-alerts", "web-push"].map(name => `**/${name}.spec.ts`);

const labAddress = "127.0.0.1:28197";
const adminAddress = "127.0.0.1:28193";
process.env.ARKET_TEST_LAB_URL = "http://" + labAddress;
process.env.ARKET_TEST_ADMIN_URL = "http://" + adminAddress;

export default defineConfig({
  testDir: "./test",
  outputDir: fileURLToPath(new URL("./test-results", import.meta.url)),
  workers: serial ? 1 : workers,
  projects: [
    {name: "shared", testIgnore: isolatedSpecs, workers: 1},
    {name: "isolated", testMatch: isolatedSpecs, fullyParallel: !serial},
  ],
  fullyParallel: false,
  reporter: "list",
  timeout: 30_000,
  use: {
    actionTimeout: 8000,
    trace: "off",
    screenshot: "off",
    baseURL: "http://127.0.0.1:28195",
    headless: true,
    launchOptions: {
      executablePath: chromiumExecutable,
      // Receiver tests intercept registration. Other fixture wallets must
      // never register with a live provider or wait for its network timeout.
      args: ["--host-resolver-rules=MAP lnurl.mutinynet.arkade.sh ~NOTFOUND, MAP lnurl.arkade.sh ~NOTFOUND, MAP arkade.money ~NOTFOUND"],
    },
  },
  webServer: [{
    command:
      // The isolated fixture coordinator shifts its business clock so the
      // elapsed-window journey receives a genuinely signed past deadline.
      // Match the normal package build so clean worktrees can reuse its Go cache.
      `go run -trimpath -ldflags=-w ./cmd/arket -addr 127.0.0.1:28195 -origin http://127.0.0.1:28195 -web ../web/dist -admin-addr ${adminAddress} -admin-pubkey ${"ab".repeat(32)} -fixture -fixture-clock-offset ${process.env.ARKET_TEST_CLOCK_OFFSET ?? "-18000"}`,
    cwd: fileURLToPath(new URL("../server", import.meta.url)),
    env: {
      ...artifactEnv,
      ARKET_DATABASE_URL: process.env.ARKET_TEST_DATABASE_URL ?? "",
    },
    timeout: 120_000,
    url: "http://127.0.0.1:28195",
    reuseExistingServer: false,
  }, {
    command: `go run -trimpath -ldflags=-w ./cmd/arket -trade-lab -addr ${labAddress}`,
    cwd: fileURLToPath(new URL("../server", import.meta.url)),
    env: artifactEnv,
    timeout: 120_000,
    url: process.env.ARKET_TEST_LAB_URL,
    reuseExistingServer: false,
  }],
});
