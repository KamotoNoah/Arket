import { defineConfig, chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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

export default defineConfig({
  testDir: "./test",
  outputDir: fileURLToPath(new URL("./test-results", import.meta.url)),
  workers: 1,
  fullyParallel: false,
  reporter: "list",
  timeout: 30_000,
  use: {
    actionTimeout: 8000,
    trace: "off",
    screenshot: "off",
    baseURL: "http://127.0.0.1:28195",
    headless: true,
    launchOptions: chromiumExecutable ? { executablePath: chromiumExecutable } : {},
  },
  webServer: {
    command:
      // The isolated fixture coordinator shifts its business clock so the
      // elapsed-window journey receives a genuinely signed past deadline.
      `go run ./cmd/arket -addr 127.0.0.1:28195 -origin http://127.0.0.1:28195 -web ../web/dist -fixture -fixture-clock-offset ${process.env.ARKET_TEST_CLOCK_OFFSET ?? "-18000"}`,
    cwd: fileURLToPath(new URL("../server", import.meta.url)),
    env: {
      ...artifactEnv,
      ARKET_DATABASE_URL: process.env.ARKET_TEST_DATABASE_URL ?? "",
    },
    timeout: 120_000,
    url: "http://127.0.0.1:28195",
    reuseExistingServer: false,
  },
});
