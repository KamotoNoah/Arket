import {readFileSync, rmSync, writeFileSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {onionHost, parseRelayURL} from "../web/src/relay-url.ts";
import {v3Onion} from "./native-onion.mjs";

// Tauri generates this manifest. Let only the authenticated Arket restore move
// a wallet to another device; exclude the entire WebView profile from OS backup.
const [path, descriptor, ca] = process.argv.slice(2);
const { relays: routes, torRelays: tor = [] } = JSON.parse(readFileSync(descriptor, "utf8"));
// Plain onion sockets are native-only. They never receive a WebView trust exception.
const direct = routes.map(parseRelayURL);
const proxied = tor.map(parseRelayURL);
if (direct.some(url => url.protocol !== "wss:" || onionHost(url.hostname)) ||
    proxied.some(url => url.protocol !== "wss:" && !v3Onion(url.hostname))) {
  throw new Error("Android requires WSS except for v3 onion WebSockets over Tor.");
}
const tls = proxied.filter(url => url.protocol === "wss:");
const hosts = [...direct, ...tls].map(url => url.hostname);
const host = process.env.ARKET_RELAY_HOST;
if (ca && host && (!/^[a-z\d.-]+$/i.test(host) || !hosts.includes(host))) {
  throw new Error("The private relay CA must be scoped to a host in the Android descriptor.");
}
const privateOnions = tls.map(url => url.hostname).filter(v3Onion);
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
for (const permission of ["USE_BIOMETRIC", "POST_NOTIFICATIONS", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_DATA_SYNC", "ACCESS_NETWORK_STATE", "RECEIVE_BOOT_COMPLETED"]) {
  if (!manifest.includes(`"android.permission.${permission}"`))
    manifest = manifest.replace(secured, () => `<uses-permission android:name="android.permission.${permission}"/>\n    ${secured}`);
}
if (!manifest.includes("org.arket.wallet.TradeSyncService"))
  manifest = manifest.replace(secured, () => `${secured}
        <service android:name="org.arket.wallet.TradeSyncService" android:exported="false"
            android:stopWithTask="true" android:foregroundServiceType="dataSync"/>`);
if (!manifest.includes("org.arket.wallet.TradeReminders"))
  manifest = manifest.replace(secured, () => `${secured}
        <receiver android:name="org.arket.wallet.TradeReminders" android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED"/>
                <action android:name="android.intent.action.MY_PACKAGE_REPLACED"/>
            </intent-filter>
        </receiver>`);
const activity = /<activity\b[^>]*android:name="(?:org\.arket\.wallet)?\.MainActivity"[^>]*>/;
if (!activity.test(manifest)) throw new Error("Missing Arket Android activity");
// Android combines all <data> entries in a filter. Keep the trade host
// and path separate from the three hostless payment schemes.
if (!manifest.includes('android:scheme="arket-trade"')) {
  manifest = manifest.replace(activity, tag => `${tag}
            <intent-filter>
                <action android:name="android.intent.action.VIEW"/>
                <category android:name="android.intent.category.DEFAULT"/>
                <category android:name="android.intent.category.BROWSABLE"/>
                <data android:scheme="arket-trade" android:host="open" android:pathPrefix="/"/>
            </intent-filter>`);
}
if (!manifest.includes('android:scheme="lightning"')) {
  manifest = manifest.replace(activity, tag => `${tag}
            <intent-filter>
                <action android:name="android.intent.action.VIEW"/>
                <category android:name="android.intent.category.DEFAULT"/>
                <category android:name="android.intent.category.BROWSABLE"/>
                <data android:scheme="bitcoin"/>
                <data android:scheme="lightning"/>
                <data android:scheme="ark"/>
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.SEND"/>
                <category android:name="android.intent.category.DEFAULT"/>
                <data android:mimeType="text/plain"/>
                <data android:mimeType="image/png"/>
                <data android:mimeType="image/jpeg"/>
                <data android:mimeType="image/webp"/>
            </intent-filter>`);
}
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
