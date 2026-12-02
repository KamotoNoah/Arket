import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("native-bootstrap.mjs", import.meta.url));
const identity = { network: "mutinynet", service: "a".repeat(64) };
const tor = `wss://${"b".repeat(56)}.onion/relay`;
const web = { ...identity, relays: ["/relay"] };
const linux = { ...identity, relays: ["ws://127.0.0.1:8196/"], torRelays: [tor] };
const android = { ...identity, relays: ["wss://relay.example.test/relay"], torRelays: [tor] };
const env = { ...process.env };
delete env.ARKET_NATIVE_TOR_RELAY;

function write(path, value) {
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
}

test("coordinated builds require aligned Mutinynet identity and usable route options", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-descriptors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const linuxPath = write(join(directory, "linux.json"), linux);
  const webPath = write(join(directory, "web.json"), web);
  const androidPath = join(directory, "android.json");
  const checks = descriptor => {
    write(androidPath, descriptor);
    return [
      run("--check-alignment", webPath, linuxPath, androidPath),
      run("--check-installed", webPath, androidPath),
    ];
  };
  for (const result of checks(android)) assert.equal(result.status, 0, result.stderr);
  for (const [descriptor, expectedError] of [
    [{ ...android, service: "c".repeat(64) }, /same network and coordinator/],
    [{ ...android, network: "bitcoin" }, /Mutinynet/],
    [{ ...android, relays: [] }, /requires Direct/],
    [{ ...android, relays: [tor] }, /requires Direct/],
    [{ ...android, relays: ["wss://127.1/relay"] }, /non-loopback WSS/],
    [{ ...android, relays: ["ws://127.0.0.1:8196/relay"] }, /non-loopback WSS/],
    [{ ...android, torRelays: [] }, /requires Tor/],
  ]) {
    for (const result of checks(descriptor)) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, expectedError);
    }
  }

  const result = run("--check-alignment", webPath, write(linuxPath, { ...linux, torRelays: [] }), write(androidPath, android));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Linux requires Tor/);
});

test("standalone native builds can still use a single route", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-descriptors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const torOnly = { ...android, relays: [] };
  const destination = join(directory, "bundled.json");
  const result = run(write(join(directory, "input.json"), torOnly), destination);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(destination, "utf8")), torOnly);
});

test("public WSS relay routes can be shared by Direct and Tor", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-descriptors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const publicRelays = ["wss://relay.primal.net/", "wss://relay.ditto.pub/"];
  const input = { ...android, relays: [...android.relays, ...publicRelays], torRelays: [...android.torRelays, ...publicRelays] };
  const destination = join(directory, "bundled.json");
  const result = run(write(join(directory, "input.json"), input), destination);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(destination, "utf8")), input);
});

test("both installed Tor wallets can read bootstrap progress", () => {
  const config = JSON.parse(readFileSync(new URL("../native/tauri.conf.json", import.meta.url), "utf8"));
  const capabilities = config.app.security.capabilities;
  const canRead = (platform, window) => capabilities.some(capability =>
    (!capability.platforms || capability.platforms.includes(platform)) &&
    capability.windows.includes(window) &&
    capability.permissions.includes("allow-tor-progress"));
  // Android reuses the setup WebView for its wallet. Linux opens a separate one.
  assert.equal(canRead("android", "connection"), true);
  assert.equal(canRead("linux", "main"), true);
  assert.equal(canRead("linux", "connection"), false);
});
