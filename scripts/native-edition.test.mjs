import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./native-edition.mjs", import.meta.url));

test("macOS retains the app used to verify the mounted disk image", () => {
  const config = new URL("../native/tauri.macos.conf.json", import.meta.url);
  const {bundle} = JSON.parse(readFileSync(config, "utf8"));
  // Tauri removes the intermediate .app after a DMG-only build.
  assert.ok(bundle.active && bundle.targets.includes("app") && bundle.targets.includes("dmg"));
});

test("reusing a packaging checkout keeps each edition and its integrations consistent", t => {
  const cwd = mkdtempSync(join(tmpdir(), "native-edition-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  mkdirSync(join(cwd, "native/ios"), {recursive: true});
  mkdirSync(join(cwd, ".local/native-web"), {recursive: true});
  const config = "native/tauri.conf.json", links = "native/install-links.sh", project = "native/ios/project.yml";
  for (const file of [config, links, project]) {
    copyFileSync(new URL("../" + file, import.meta.url), join(cwd, file));
  }
  const read = file => readFileSync(join(cwd, file), "utf8");
  const configure = (network, platform) =>
    execFileSync(process.execPath, [script, network, platform], {cwd, stdio: "pipe"});

  for (const network of ["mainnet", "mainnet", "mutinynet"]) {
    writeFileSync(join(cwd, ".local/native-web/service.json"), JSON.stringify({network}));
    const mainnet = network === "mainnet";
    const id = mainnet ? "org.arket.mainnet" : "org.arket.wallet";
    const label = mainnet ? "Arket Mainnet" : "Arket";
    const previousProject = read(project);
    for (const platform of ["windows", "android", "macos", "linux"]) {
      configure(network, platform);
      const {identifier, productName} = JSON.parse(read(config));
      assert.equal(identifier, platform === "android" ? "org.arket.wallet" : id);
      assert.equal(productName, platform === "android" ? "Arket" : label);
    }
    assert.equal(read(project), previousProject);
    assert.ok(read(links).split(/\r?\n/).includes("id=" + id));
    assert.ok(read(links).split(/\r?\n/).includes(mainnet ? "name='Arket Mainnet'" : "name=Arket"));

    configure(network, "ios");
    const fields = key => read(project).split(/\r?\n/).map(line => line.trim())
      .filter(line => line.startsWith(key + ": ")).map(line => line.slice(key.length + 2));
    assert.deepEqual(fields("CFBundleDisplayName"), [label, label]);
    assert.deepEqual(fields("CFBundleURLSchemes"), ["[bitcoin, lightning, ark]", "[arket-trade]"]);
    assert.deepEqual(fields("PRODUCT_BUNDLE_IDENTIFIER"), [id, id + ".share"]);
    assert.deepEqual(fields("com.apple.security.application-groups"), ["[group." + id + "]", "[group." + id + "]"]);
  }
  assert.throws(() => configure("mainnet", "ios"), /networks differ/);
  assert.throws(() => configure("mutinynet", "other"), /Unknown native platform/);
});
