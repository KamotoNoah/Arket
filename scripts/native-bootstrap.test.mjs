import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("native-bootstrap.mjs", import.meta.url));
test("local configuration and signing files stay out of Git and native staging", t => {
  const root = mkdtempSync(join(tmpdir(), "arket-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "input");
  const stage = join(root, "stage");
  const privateFiles = [
    "walkthrough.mp4", "assets/Demo.MOV", "docs/test.webm", "web/public/capture.MkV",
    "native/gen/android/app/src/main/java/Retired.kt", "camera/export.mts", "web/public/demo.MtS", "demo.MXF", "trailer.VOB",
    "notes/draft.md", "marketing/plan.md", "recordings/cut.txt", "videos/index.html",
    "wallets/sample/Current", "profiles/user/History", "release.json", "source.bundle",
    "native/ios/dev.mobileprovision", "local.apk", "signer.nsec", "arket-preview.tar.gz", ".work/film.mp4", ".local/profile/wallet.db", ".settings/session.json",
    ".env", ".env.local", "operator/arbiter.key.standing", "operator/arbiter.key.service",
    "operator/signing.p12", "operator/secret.token", "web/playwright-report/data.zip",
  ];
  const shared = ["web/src/main.tsx", "web/src/entry.mts", "web/src/ui/catalog.d.mts", "scripts/native-bootstrap.mjs", "patches/sdk.tgz", "market.example.jsonc"];
  for (const name of [...privateFiles, ...shared, ".github/workflows/checks.yml", ".env.example"]) {
    const file = join(source, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "fixture");
  }
  writeFileSync(join(source, ".gitignore"), readFileSync(new URL("../.gitignore", import.meta.url)));
  const run = (cmd, args) => {
    const result = spawnSync(cmd, args, { cwd: source, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  run("git", ["init", "--quiet", "--template="]);
  const listed = run("git", ["-c", "core.excludesFile=/dev/null", "ls-files", "--others", "--exclude-standard"]);
  assert.deepEqual(listed.trim().split("\n").sort(),
    [".env.example", ".gitignore", ".github/workflows/checks.yml", ...shared].sort());
  if (spawnSync("rsync", ["--version"]).error?.code === "ENOENT") {
    t.diagnostic("Skipped the native staging check because rsync is unavailable.");
    return;
  }
  mkdirSync(join(stage, "web/public"), { recursive: true });
  writeFileSync(join(stage, "web/public/capture.MkV"), "stale");
  const stale = join(stage, "native/gen/android/app/src/main/java/Retired.kt");
  mkdirSync(dirname(stale), { recursive: true });
  writeFileSync(stale, "old scaffold");
  // A changed file can keep both its timestamp and its byte length.
  mkdirSync(join(stage, "web/src"), { recursive: true });
  writeFileSync(join(stage, "web/src/main.tsx"), "olddata");
  for (const dir of [source, stage]) utimesSync(join(dir, "web/src/main.tsx"), 1, 1);
  const copy = fileURLToPath(new URL("native-web.sh", import.meta.url));
  const stageSource = dir => run("bash", ["-euc", 'source "$1"; copy_build_source "$PWD" "$2"', "stage", copy, dir]);
  stageSource(stage);
  for (const name of privateFiles) assert.equal(existsSync(join(stage, name)), false, name);
  for (const name of shared) assert.equal(readFileSync(join(stage, name), "utf8"), "fixture");

  assert.throws(() => stageSource(join(source, "web")), /separate directory/);
  assert.throws(() => stageSource(source), /separate directory/);
  const cache = "build cache [1]";
  const nested = join(source, cache, "native-linux-source");
  mkdirSync(join(nested, cache), { recursive: true });
  writeFileSync(join(nested, cache, "stale"), "previous run");
  writeFileSync(join(source, cache, "toolchain"), "local");
  mkdirSync(join(source, "build cache 1"));
  writeFileSync(join(source, "build cache 1", "source"), "keep");
  for (let i = 0; i < 2; i++) {
    stageSource(nested);
    assert.equal(existsSync(join(nested, cache)), false);
    assert.equal(readFileSync(join(nested, "build cache 1", "source"), "utf8"), "keep");
    assert.equal(readFileSync(join(source, cache, "toolchain"), "utf8"), "local");
  }
});
const identity = { network: "mutinynet", coordinator: "arket-local-v1", service: "a".repeat(64) };
const tor = "wss://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion/relay";
const web = { ...identity, relays: ["/relay"] };
const linux = { ...identity, relays: ["ws://127.0.0.1:8196/"], torRelays: [tor] };
const android = { ...identity, relays: ["wss://relay.example.test/relay"], torRelays: [tor] };
const env = { ...process.env };

function write(path, value) {
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
}

test("Android stages only matching prebuilt wallets and rebuilds locally by default", t => {
  if (process.platform !== "linux" || spawnSync("rsync", ["--version"]).error)
    return t.skip("Android staging requires Linux and rsync");
  const root = mkdtempSync(join(tmpdir(), "arket-android-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const stage = join(root, "native-android-source");
  function put(path, contents) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  for (const file of [".gitignore", "package.json", "scripts/native-android.sh", "scripts/native-web.sh",
    "scripts/artifact-root.mjs", "scripts/native-onion.mjs", "scripts/native-edition.mjs", "scripts/native-bootstrap.mjs",
    "web/src/relay-url.ts", "native/tauri.conf.json",
    "native/cli/package.json", "native/cli/package-lock.json"])
    put(join(repo, file), readFileSync(new URL("../" + file, import.meta.url)));
  const wallet = join(repo, ".local/native-web");
  for (const file of ["index.html", "connection.html", "assets/app.js", "exit-verify.wasm", "wasm_exec.js",
    "licenses/AGPL-3.0-only.txt", "licenses/JS-NOTICES.txt"]) put(join(wallet, file), "wallet");
  put(join(repo, "native/icons/icon.png"), "icon");
  put(join(stage, ".local/native-web/assets/stale.js"), "stale");
  const service = { ...identity, relays: android.relays };
  const descriptor = write(join(repo, "descriptor.json"), service);
  const prepared = run(descriptor, join(wallet, "service.json"));
  assert.equal(prepared.status, 0, prepared.stderr);

  // Stop at the first npm command, before installing the CLI or rebuilding the wallet.
  function build(options, status = 42) {
    const result = spawnSync("bash", ["-c", 'npm() { echo "$1 $2"; exit 42; }; source "$0"',
      "scripts/native-android.sh", "--unsigned", descriptor], {
      cwd: repo, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, ARKET_ARTIFACTS: root, ANDROID_HOME: root, NDK_HOME: root, ...options },
    });
    assert.equal(result.status, status, result.stderr);
    return result;
  }
  const ci = { ARKET_NATIVE_PREBUILT: "1", TARGET_NETWORK: identity.network };
  assert.match(build(ci).stdout, /ci --prefix/);
  assert.equal(readFileSync(join(stage, ".local/native-web/assets/app.js"), "utf8"), "wallet");
  assert.equal(readFileSync(join(stage, "native/icons/icon.png"), "utf8"), "icon");
  assert.equal(existsSync(join(stage, ".local/native-web/assets/stale.js")), false);
  assert.match(build({ ...ci, TARGET_NETWORK: "mainnet" }, 1).stderr, /another Android network/);
  write(descriptor, { ...service, coordinator: "other" });
  assert.match(build(ci, 1).stderr, /does not match the Android service descriptor/);
  write(descriptor, service);
  rmSync(join(wallet, "wasm_exec.js"));
  assert.match(build(ci, 1).stderr, /Missing prebuilt wallet file/);
  assert.match(build().stdout, /run check:trade-consent/);
});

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
    [{ ...android, coordinator: "wrong" }, /same network and coordinator/],
    [{ ...android, network: "mainnet" }, /same network and coordinator/],
    [{ ...android, coordinator: undefined }, /Expected a public/],
    [{ ...android, network: "bitcoin" }, /Mutinynet/],
    [{ ...android, relays: [] }, /requires Direct/],
    [{ ...android, relays: [tor] }, /requires Direct/],
    [{ ...android, relays: ["wss://127.1/relay"] }, /non-loopback WSS/],
    [{ ...android, relays: ["ws://127.0.0.1:8196/relay"] }, /non-loopback WSS/],
    [{ ...android, torRelays: [] }, /requires Tor/],
    [{ ...android, torRelays: ["wss://127.0.0.1/"] }, /loopback/],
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

test("the local coordinated archive rejects three matching descriptors for a different deployment", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-local-profile-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const profile of [
    { network: "mainnet", coordinator: "arket-mainnet-v1" },
    { network: "mainnet", coordinator: "arket-local-v1" },
    { network: "mutinynet", coordinator: "other-coordinator" },
  ]) {
    const files = [web, linux, android].map((descriptor, index) =>
      write(join(directory, index + ".json"), { ...descriptor, ...profile }));
    const result = run("--check-alignment", ...files);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Mutinynet and coordinator arket-local-v1/);
  }
});

test("coordinator fee configuration stays out of installed wallet assets", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-native-treasury-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const network of ["mutinynet","mainnet"]) {
    const webPath = write(join(directory,"web.json"), {...web, network});
    const nativePath = write(join(directory,"native.json"), {...android, network, treasuryDescriptor:"coordinator only"});
    const output = join(directory,"output.json");
    assert.equal(run("--check-installed",webPath,nativePath).status,0);
    assert.equal(run(nativePath,output).status,0);
    assert.equal("treasuryDescriptor" in JSON.parse(readFileSync(output,"utf8")),false);
  }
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

test("backup authentication aliases are bundled only for installed routes", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-descriptors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const canonical = "ws://127.0.0.1:8195/relay";
  const destination = join(directory, "bundled.json");
  const input = join(directory, "input.json");
  const backupAuthRelays = { [android.relays[0]]: canonical, [tor]: canonical };
  const relays = [...android.relays, "wss://public.example.test/"];
  const result=run(write(input,{...android,relays,backupAuthRelays}),destination);
  assert.equal(result.status,0,result.stderr);
  const bundled = JSON.parse(readFileSync(destination,"utf8"));
  assert.deepEqual(bundled.backupAuthRelays,backupAuthRelays);
  assert.deepEqual(bundled.relays,relays);
  const unknown=run(write(input,{...android,backupAuthRelays:{"wss://other.example/relay":canonical}}),destination);
  assert.notEqual(unknown.status,0);
  assert.match(unknown.stderr,/installed relay routes/);
});

test("backup authentication aliases use distinct socket URLs and preserve the advertised identity", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-descriptors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const destination = join(directory, "bundled.json");
  const route = "wss://relay.example.test:8443/custom//relay/";
  const socket = "wss://relay.example.test:8443/custom/relay";
  const canonical = "ws://127.0.0.1:8195/relay/";
  const descriptor = { ...android, relays: [route], torRelays: [tor + "/"] };
  const bundle = backupAuthRelays => run(write(join(directory, "input.json"), { ...descriptor, backupAuthRelays }), destination);
  const result = bundle({ [route]: canonical, [tor]: canonical });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(destination, "utf8")), {
    ...descriptor, backupAuthRelays: { [socket]: canonical, [tor]: canonical },
  });
  for (const aliases of [
    { [route]: canonical, [socket]: canonical },
    { [socket + "2"]: canonical },
    { [socket.replace(":8443", "")]: canonical },
    { [socket.replace(":8443", ".:8443")]: canonical },
  ]) {
    const rejected = bundle(aliases);
    assert.notEqual(rejected.status, 0, JSON.stringify(aliases));
    assert.match(rejected.stderr, /distinct installed relay routes/);
  }
});

test("a v3 onion WebSocket is a shared installed Tor route and backup alias", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-descriptors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const onion = tor.replace("wss:", "ws:");
  const canonical = "ws://127.0.0.1:8195/relay";
  const descriptor = { ...android, torRelays: [onion], backupAuthRelays: { [onion]: canonical } };
  const input = join(directory, "input.json");
  const output = join(directory, "bundled.json");
  write(input, descriptor);
  const shared = run("--check-installed", write(join(directory, "web.json"), web), input);
  assert.equal(shared.status, 0, shared.stderr);
  const result = run(input, output);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), descriptor);

  for (const invalid of [
    { ...descriptor, relays: [onion] },
    { ...descriptor, relays: [tor] },
    { ...descriptor, relays: [tor.replace(".onion/",".onion./")] },
    { ...descriptor, torRelays: [onion.replace("aea37ead", "aea37eaa")] },
    { ...descriptor, torRelays: [onion.replace("aea37ead", "aea37fad")] },
    { ...descriptor, torRelays: ["ws://relay.example.test/relay"] },
    { ...descriptor, torRelays: [`${onion}?secret=invalid`] },
    { ...descriptor, torRelays: [onion + "€".repeat(60)] },
  ]) {
    delete invalid.backupAuthRelays; // Reject the route even without an alias to cross-check.
    assert.notEqual(run(write(input, invalid), output).status, 0);
  }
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

for (const permission of ["allow-trade-notification", "allow-open-telegram", "allow-sync-reminders",
  "allow-take-payment-request", "allow-copy-private", "allow-protect-screen", "allow-onion-relay", "allow-leave-wallet"])
test(`${permission} is limited to the installed wallet windows`, () => {
  const config = JSON.parse(readFileSync(new URL("../native/tauri.conf.json", import.meta.url), "utf8"));
  const windows = platform => config.app.security.capabilities
    .filter(capability => (!capability.platforms || capability.platforms.includes(platform)) &&
      capability.permissions.includes(permission))
    .flatMap(capability => capability.windows);
  for (const platform of ["linux", "macOS", "windows"]) assert.deepEqual(windows(platform), ["main"]);
  // Android reuses the setup WebView. The command also checks route admission.
  assert.deepEqual(windows("android"), ["connection"]);
  assert.deepEqual(windows("iOS"), []);
});

test("native wallets can reach the operator, explorer and renewal executor on each network", () => {
  const config = JSON.parse(readFileSync(new URL("../native/tauri.conf.json", import.meta.url), "utf8"));
  const sources = config.app.security.csp.split(";").map(rule => rule.trim().split(/\s+/))
      .find(([directive]) => directive === "connect-src");
  assert.ok(!sources.some(source => source.startsWith("ws:")));
  for (const host of ["arkade.computer", "mempool.arkade.sh", "executor.arkade.sh",
      "mutinynet.arkade.sh", "mempool.mutinynet.arkade.sh", "executor.mutinynet.arkade.sh"]) {
    assert.ok(sources.includes("https://" + host), "CSP must permit " + host);
  }
});

test("mainnet packages pin the selected coordinator and reject a Mutinynet web descriptor", t => {
  const directory = mkdtempSync(join(tmpdir(), "arket-mainnet-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const main = { ...android, network: "mainnet", coordinator: "arket-production" };
  const nativePath = write(join(directory, "native.json"), main);
  const webPath = write(join(directory, "web.json"), { ...main, relays: ["/relay"] });
  const bundled = join(directory, "bundled.json");
  assert.equal(run("--check-installed", webPath, nativePath).status, 0);
  assert.equal(run(nativePath, bundled).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(bundled, "utf8")), main);
  write(webPath, web);
  assert.notEqual(run("--check-installed", webPath, nativePath).status, 0);
});

test("native tray controls and biometric credentials are isolated by platform", () => {
  const {app} = JSON.parse(readFileSync(new URL("../native/tauri.conf.json", import.meta.url), "utf8"));
  const targets = name => app.security.capabilities.filter(c => c.permissions.includes(name))
    .flatMap(c => c.platforms.flatMap(platform => c.windows.map(label => platform + "/" + label))).sort();
  assert.deepEqual(targets("allow-device-vault"), ["android/connection"]);
  assert.deepEqual(targets("allow-desktop-status"), ["linux/main", "macOS/main", "windows/main"]);
  assert.deepEqual(targets("allow-share-payment-request"), ["android/connection"]);
  assert.ok(app.security.capabilities.every(c => !c.remote));
});

test("scheduled and live alerts use a packaged title and body", () => {
  const catalog = JSON.parse(readFileSync(new URL("../native/notice-content.json", import.meta.url), "utf8"));
  for (const name of ["funding_due", "payment_due", "statement_due", "recover_due", "offer_due", "escrow_due", "exit_available", "private"])
    assert.ok(Object.hasOwn(catalog,name));
  for (const name of Object.keys(catalog)) {
    assert.equal(catalog[name].length, 2);
    for (const text of catalog[name]) assert.ok(typeof text === "string" && text.length && text.length < 130);
  }
  assert.doesNotMatch(catalog.private.join(" "), /payment|trade|escrow|message|funds|deposit|offer/i);
});

test("installed routes must use different, usable WebSocket addresses", t => {
  const dir = mkdtempSync(join(tmpdir(), "arket-routes-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const route = "wss://relay.example/path";
  for (const relays of [[route, route + "/"], [route + "?"], [route + "#"], ["wss://relay.example:0"]]) {
    for (const field of ["relays", "torRelays"]) {
      const input = write(join(dir, "input"), {...android, [field]: relays});
      assert.notEqual(run(input, join(dir, "output")).status, 0, JSON.stringify({field, relays}));
    }
  }
});

test("installed builds reject unusable companion web descriptors before packaging", t => {
  const dir = mkdtempSync(join(tmpdir(), "arket-web-routes-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const check = config => run("--check-installed", write(join(dir, "web"), {...web, ...config}), write(join(dir, "app"), android));
  const relay = "wss://relay.example/path";
  const twin = tor.replace("wss:", "ws:");
  assert.equal(check({relays: ["/relay", relay], onionRelays: [twin]}).status, 0);
  assert.equal(check({relays: ["/relay", relay], expirationRelays: [relay]}).status, 0);
  for (const config of [
    {onionRelays:[tor]}, {onionRelays:[twin, twin+"2"]}, {onionRelays:["ws://relay.example"]},
    {onionRelays:[twin.replace("37ead","37eaa")]}, {relays:["/relay",relay],onionRelays:[twin,twin+"/"]},
    {relays: [false]}, {relays: ["/relay", "/relay"]}, {relays: ["/other"]},
    {relays: ["ws://relay.example"]}, {relays: ["ws://localhost:8196"]},
    {relays: [relay, relay + "/"]}, {relays: [relay, "/relay", tor, android.relays[0]]},
    {expirationRelays: [relay]}, {expirationRelays: ["/relay", "/relay"]},
  ]) {
    const result = check(config);
    assert.notEqual(result.status, 0, JSON.stringify(config));
    assert.match(result.stderr, /relay/i);
  }
  const loopback = write(join(dir, "web"), {...web, relays:["ws://127.0.0.1:8196"]});
  const local = run("--check-alignment",loopback,write(join(dir, "linux"),linux),write(join(dir, "app"),android));
  assert.equal(local.status, 0, local.stderr);
});

test("native packaging checks both current and separately built Cargo binaries", t => {
  const dir = mkdtempSync(join(tmpdir(), "arket-native-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("native-web.sh", import.meta.url));
  const check = text => {
    const binary = join(dir, "fixture");
    writeFileSync(binary, "\0" + text);
    return spawnSync("bash", ["-euc", 'source "$1"; verify_native_paths "$2" "$3"', "check", script, binary, dir]);
  };
  for (const leaked of [dir+"/native/src/main.rs", "/build/native-cargo/registry/src/dep", "/build/android-arti-source/src/main.rs"])
    assert.notEqual(check(leaked).status, 0);
  assert.equal(check("cargo/registry/src/dep").status, 0);
});
