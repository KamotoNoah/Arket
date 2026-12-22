import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";

function descriptor(network) {
  const relays = ["wss://relay.example.test/"];
  return {network, coordinator: "example", service: "a".repeat(64), relays, torRelays: relays};
}
const mainnet = descriptor("mainnet");
const both = JSON.stringify({mainnet, mutinynet: descriptor("mutinynet")});

function plan(platform, options = {}, failure) {
  const dir = mkdtempSync(join(tmpdir(), "package-plan-"));
  const output = join(dir, "outputs");
  try {
    const result = spawnSync(process.execPath, ["scripts/native-plan.mjs"], {
      encoding: "utf8",
      env: {...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(dir, "summary"),
        GITHUB_EVENT_NAME: "workflow_dispatch", PLATFORM: platform, ENABLE_APPLE_BUILDS: "",
        WEB_DESCRIPTOR: both, DESCRIPTOR: both, ...options},
    });
    if (failure) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, failure);
      assert.throws(() => readFileSync(output), {code: "ENOENT"});
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const fields = readFileSync(output, "utf8").trim().split("\n").map(line => {
      const [name, value] = line.split("=");
      return [name, JSON.parse(value)];
    });
    return Object.fromEntries(fields);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

test("the default plan needs no Apple machines", () => {
  const result = plan("all");
  assert.deepEqual(result.networks, ["mainnet", "mutinynet"]);
  assert.deepEqual(result.packages.include.map(p => p.platform + "-" + p.network).sort(), [
    "android-mainnet", "android-mutinynet", "linux-mainnet", "linux-mutinynet", "windows-mainnet",
  ]);
  for (const value of ["false", "1", "yes"]) {
    assert.deepEqual(plan("all", {ENABLE_APPLE_BUILDS: value}), result);
  }
  assert.deepEqual(plan("all", {ENABLE_APPLE_BUILDS: "true"}).packages.include, [
    ...result.packages.include, {network: "mainnet", platform: "macos"}, {network: "mainnet", platform: "ios"},
  ]);
});

test("manual selection only requests the assets and signers it needs", () => {
  const one = JSON.stringify({mainnet});
  for (const platform of ["windows", "macos", "ios"]) {
    assert.deepEqual(plan(platform, {WEB_DESCRIPTOR: one, DESCRIPTOR: one, ENABLE_APPLE_BUILDS: "TRUE"}), {
      networks: ["mainnet"], packages: {include: [{network: "mainnet", platform}]},
    });
  }
  for (const platform of ["linux", "android"]) {
    const networks = ["mainnet", "mutinynet"];
    assert.deepEqual(plan(platform), {
      networks, packages: {include: networks.map(network => ({network, platform}))},
    });
  }
});

test("only a published release moves Android out of the independent matrix", () => {
  for (const apple of ["false", "true"]) {
    const options = {ENABLE_APPLE_BUILDS: apple};
    const requested = plan("all", options).packages.include;
    const {networks, packages} = plan("all", {...options, GITHUB_EVENT_NAME: "release"});
    assert.deepEqual(packages.include, requested.filter(p => p.platform !== "android"));
    assert.deepEqual(networks.map(network => ({network, platform: "android"})),
      requested.filter(p => p.platform === "android"));
  }
});

test("invalid platform or descriptor fails before publishing a matrix", () => {
  plan("ios", {ENABLE_APPLE_BUILDS: "false"}, /disabled platform/);
  plan("macos", {}, /ENABLE_APPLE_BUILDS=true/);
  plan("unknown", {}, /Unknown/);
  plan("all", {DESCRIPTOR: ""}, /ARKET_NATIVE_DESCRIPTORS/);
  plan("android", {WEB_DESCRIPTOR: JSON.stringify({mainnet})}, /mutinynet/);
  plan("windows", {DESCRIPTOR: JSON.stringify({mainnet: {...mainnet, coordinator: "other"}})}, /coordinator/);
});
