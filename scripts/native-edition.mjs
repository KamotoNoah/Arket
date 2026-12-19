// Configure the isolated packaging checkout before running the platform tools.
import { readFileSync, writeFileSync } from "node:fs";

const [network, platform] = process.argv.slice(2);
const descriptor = JSON.parse(readFileSync(".local/native-web/service.json", "utf8"));
if (!["mainnet", "mutinynet"].includes(network) || descriptor.network !== network) {
  throw new Error("Native package and bundled descriptor networks differ.");
}

if (!["linux", "windows", "macos", "android", "ios"].includes(platform)) {
  throw new Error("Unknown native platform.");
}

// Android sets the installation ID and labels in Gradle. Its JNI namespace is fixed.
const mainnet = network === "mainnet" && platform !== "android";
const id = mainnet ? "org.arket.mainnet" : "org.arket.wallet";
const label = mainnet ? "Arket Mainnet" : "Arket";
if (platform === "ios") {
  const project = "native/ios/project.yml";
  writeFileSync(project, readFileSync(project, "utf8")
    .replace(/org\.arket\.(?:wallet|mainnet)\b/g, id)
    .replace(/^(\s*CFBundleDisplayName: ).*$/gm, "$1" + label));
} else {
  const path = "native/tauri.conf.json";
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (config.identifier !== id || config.productName !== label) {
    config.identifier = id;
    config.productName = label;
    writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
  }
  if (platform === "linux") {
    const script = "native/install-links.sh";
    writeFileSync(script, readFileSync(script, "utf8")
      .replace(/^id=.*$/m, "id=" + id)
      .replace(/^name=.*$/m, mainnet ? "name='Arket Mainnet'" : "name=Arket"));
  }
}
