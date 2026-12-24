import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

test("Android builds resolve Kotlin from Central first and keep configuration caching off", t => {
  const dir = mkdtempSync(join(tmpdir(), "arket-gradle-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const project = join(dir, "gen/android");
  const properties = join(project, "gradle.properties");
  mkdirSync(join(project, "buildSrc"), {recursive:true});
  mkdirSync(join(project, "app/src/main/java/org/arket/wallet"), {recursive:true});
  mkdirSync(join(dir, "android"));
  writeFileSync(join(dir, "android/MainActivity.kt"), "");
  const settings = new URL("../native/android/buildSrc.settings.gradle.kts", import.meta.url);
  copyFileSync(settings, join(dir, "android/buildSrc.settings.gradle.kts"));
  writeFileSync(join(project, "app/build.gradle.kts"), "");
  const setup = fileURLToPath(new URL("./native-android-project.sh", import.meta.url));
  const configure = abi => {
    // Icon rendering and manifest generation have their own inputs.
    execFileSync("bash", ["-c", 'node() { :; }; source "$0"', setup, "service.json", "", abi, ""], {cwd:dir});
    const plugins = readFileSync(join(project, "buildSrc/settings.gradle.kts"), "utf8");
    assert.match(plugins, /pluginManagement\s*\{\s*repositories\s*\{\s*mavenCentral\s*\{[^]*includeGroup\("org\.jetbrains\.kotlin"\)[^]*gradlePluginPortal\(\)/);
    return readFileSync(properties, "utf8");
  };
  const disabled = "org.gradle.configuration-cache=false\n";
  assert.equal(configure("x86_64"), disabled);
  const retained = "org.gradle.jvmargs=-Xmx2048m\norg.gradle.caching=true\nandroid.useAndroidX=true";
  writeFileSync(properties, "org.gradle.configuration-cache=true\n  org.gradle.configuration-cache = true\n" + retained);
  assert.equal(configure("arm64-v8a"), retained + "\n" + disabled);
  assert.equal(configure("arm64-v8a"), retained + "\n" + disabled);
});

test("native onion routes never grant Android WebView cleartext or private CA access", t => {
  const dir = mkdtempSync(join(tmpdir(), "arket-android-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  mkdirSync(join(dir, "res/xml"), {recursive:true});
  const manifest = join(dir, "AndroidManifest.xml");
  const descriptor = join(dir, "service.json");
  const onion = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion";
  const direct = "wss://relay.example.test/relay";
  const generate = (route, tor, host = "relay.example.test") => {
    writeFileSync(descriptor, JSON.stringify({relays:[route], torRelays:[tor]}));
    writeFileSync(manifest, '<manifest><application android:usesCleartextTraffic="${usesCleartextTraffic}"><activity android:name=".MainActivity"></activity></application></manifest>');
    execFileSync(process.execPath, [fileURLToPath(new URL("./native-android-manifest.mjs", import.meta.url)), manifest, descriptor, "ca"],
      {env:{...process.env, ARKET_RELAY_HOST:host}, stdio:"pipe"});
    return readFileSync(join(dir,"res/xml/arket_network_security.xml"), "utf8");
  };
  const security = generate(direct, `ws://${onion}/relay`);
  assert.match(security, />relay\.example\.test<\/domain>/);
  assert.doesNotMatch(security, /\.onion|cleartextTrafficPermitted="true"/);
  assert.throws(() => generate(direct, `ws://${onion}/relay`, onion), /private relay CA/);
  assert.throws(() => generate(direct, "ws://relay.example.test/relay"), /requires WSS/);
  assert.throws(() => generate(`wss://${onion}/relay`, direct), /requires WSS/);
});

test("Android trade sync stays private and stops with the wallet task", t => {
  const dir = mkdtempSync(join(tmpdir(), "arket-android-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  mkdirSync(join(dir, "res/xml"), {recursive:true});
  const manifest = join(dir, "AndroidManifest.xml");
  const descriptor = join(dir, "service.json");
  writeFileSync(descriptor, JSON.stringify({relays:["wss://relay.example.test/"]}));
  writeFileSync(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC"/>
    <application android:usesCleartextTraffic="\${usesCleartextTraffic}"><activity android:name=".MainActivity"></activity></application>
</manifest>`);
  const generate = () => {
    execFileSync(process.execPath, [fileURLToPath(new URL("./native-android-manifest.mjs", import.meta.url)), manifest, descriptor]);
    return readFileSync(manifest, "utf8");
  };
  const result = generate();
  assert.equal(generate(), result);
  for (const name of ["POST_NOTIFICATIONS", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_DATA_SYNC"])
    assert.equal(result.split(`"android.permission.${name}"`).length, 2, name);
  const services = result.match(/<service\b[^>]*>/g);
  assert.equal(services?.length, 1);
  assert.match(services[0], /android:name="org\.arket\.wallet\.TradeSyncService"/);
  assert.match(services[0], /android:exported="false"/);
  assert.match(services[0], /android:stopWithTask="true"/);
  assert.match(services[0], /android:foregroundServiceType="dataSync"/);
  assert.match(result, /<receiver android:name="org\.arket\.wallet\.TradeReminders" android:exported="false">[^]*BOOT_COMPLETED[^]*<\/receiver>/);
  assert.equal(result.match(/<receiver\b/g)?.length,1);
  assert.doesNotMatch(result, /WAKE_LOCK|SCHEDULE_EXACT_ALARM|USE_EXACT_ALARM|android:process=/);
  const views = result.match(/<intent-filter>[^]*?<\/intent-filter>/g).filter(filter => filter.includes("android.intent.action.VIEW"));
  const schemes = filter => [...filter.matchAll(/android:scheme="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(views.map(schemes), [["bitcoin","lightning","ark"], ["arket-trade"]]);
  assert.doesNotMatch(views[0], /android:host|android:path/);
  assert.match(views[1], /android.intent.category.BROWSABLE/);
  assert.match(views[1], /android:host="open" android:pathPrefix="\/"/);
  assert.deepEqual([...result.matchAll(/android:mimeType="([^"]+)"/g)].map(match=>match[1]),["text/plain","image/png","image/jpeg","image/webp"]);
});
