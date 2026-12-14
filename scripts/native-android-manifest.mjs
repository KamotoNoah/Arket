import {readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname, resolve} from "node:path";

// Tauri generates this manifest. Let only the authenticated Arket restore move
// a wallet to another device; exclude the entire WebView profile from OS backup.
const [path, descriptor, ca] = process.argv.slice(2);
const { relays: routes, torRelays: tor = [] } = JSON.parse(readFileSync(descriptor, "utf8"));
const hosts = [...routes, ...tor].map(value => {
  const route = new URL(value);
  if (route.protocol !== "wss:") throw new Error("Android relay routes must use WSS.");
  return route.hostname;
});
const host = process.env.ARKET_RELAY_HOST;
if (ca && host && (!/^[a-z\d.-]+$/i.test(host) || !hosts.includes(host))) {
  throw new Error("The private relay CA must be scoped to a host in the Android descriptor.");
}
const privateOnions = tor.map(value => new URL(value).hostname).filter(value => /^[a-z2-7]{56}\.onion$/.test(value));
const secureHosts = ca ? [...new Set([...(host ? [host] : []), ...privateOnions])] : [];
if (ca && (!secureHosts.length || secureHosts.some(value => !/^[a-z\d.-]+$/i.test(value)))) throw new Error("Invalid CA relay host.");
const networkSecurity = ca ? ' android:networkSecurityConfig="@xml/arket_network_security"' : '';
const source = readFileSync(path, "utf8");
const tag = source.match(/<application\b[^>]*>/)?.[0];
if (!tag || !tag.includes('android:usesCleartextTraffic="${usesCleartextTraffic}"')) {
  throw new Error("Unexpected Tauri Android application manifest");
}
const secured = tag.replace(/\s+android:(?:allowBackup|fullBackupContent|dataExtractionRules|networkSecurityConfig|roundIcon)="[^"]*"/g, "")
  .replace("<application", '<application android:roundIcon="@mipmap/ic_launcher" android:allowBackup="false" android:fullBackupContent="false" android:dataExtractionRules="@xml/arket_no_backup"'+networkSecurity);
let manifest = source.replace(tag, () => (source.includes('android.permission.CAMERA') ? '' :
  '<uses-permission android:name="android.permission.CAMERA"/><uses-feature android:name="android.hardware.camera" android:required="false"/>\n    ') + secured);
for (const permission of ["USE_BIOMETRIC", "POST_NOTIFICATIONS", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_DATA_SYNC"]) {
  if (!manifest.includes(`"android.permission.${permission}"`))
    manifest = manifest.replace(secured, () => `<uses-permission android:name="android.permission.${permission}"/>\n    ${secured}`);
}
if (!manifest.includes("org.arket.wallet.TradeSyncService"))
  manifest = manifest.replace(secured, () => `${secured}
        <service android:name="org.arket.wallet.TradeSyncService" android:exported="false"
            android:stopWithTask="true" android:foregroundServiceType="dataSync"/>`);
writeFileSync(path, manifest);
const excluded = ["root", "file", "database", "sharedpref", "external", "device_root",
  "device_file", "device_database", "device_sharedpref"].map(domain => `<exclude domain="${domain}" path="."/>`).join("");
writeFileSync(resolve(dirname(path), "res/xml/arket_no_backup.xml"),
  `<data-extraction-rules><cloud-backup>${excluded}</cloud-backup><device-transfer>${excluded}</device-transfer></data-extraction-rules>\n`);
// The private coordinator relay uses a build-pinned CA for its own address only.
// Every other destination keeps the device's normal system trust.
const securityPath = resolve(dirname(path), "res/xml/arket_network_security.xml");
if (ca) writeFileSync(securityPath,
  `<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors><certificates src="system"/></trust-anchors></base-config><domain-config cleartextTrafficPermitted="false">${secureHosts.map(value=>`<domain includeSubdomains="false">${value}</domain>`).join("")}<trust-anchors><certificates src="@raw/arket_relay_ca"/></trust-anchors></domain-config></network-security-config>\n`);
else rmSync(securityPath, {force:true});
