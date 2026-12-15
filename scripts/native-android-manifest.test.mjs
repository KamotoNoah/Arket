import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";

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
  assert.deepEqual([...result.matchAll(/android:scheme="([^"]+)"/g)].map(match=>match[1]),["bitcoin","lightning","ark"]);
  assert.deepEqual([...result.matchAll(/android:mimeType="([^"]+)"/g)].map(match=>match[1]),["text/plain","image/png","image/jpeg","image/webp"]);
});
