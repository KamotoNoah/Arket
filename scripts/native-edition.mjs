// Configure the isolated packaging checkout before running the platform tools.
import { readFileSync, writeFileSync } from "node:fs";

const network = process.argv[2];
const descriptor = JSON.parse(readFileSync(".local/native-web/service.json", "utf8"));
if (!["mainnet", "mutinynet"].includes(network) || descriptor.network !== network) {
  throw new Error("Native package and bundled descriptor networks differ.");
}

if (network === "mainnet") {
  const configPath = "native/tauri.conf.json";
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  // Android keeps its Kotlin/JNI namespace and overrides the installation ID in Gradle.
  if (process.argv[3] !== "android") {
    config.productName = "Arket Mainnet";
    config.identifier = "org.arket.mainnet";
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  }
  if (process.argv[3] === "linux") {
    const script = "native/install-links.sh";
    writeFileSync(script, readFileSync(script, "utf8")
      .replace("id=org.arket.wallet", "id=org.arket.mainnet")
      .replace("name=Arket", "name='Arket Mainnet'"));
  }
  const project = "native/ios/project.yml";
  writeFileSync(project, readFileSync(project, "utf8")
    .replaceAll("org.arket.wallet", "org.arket.mainnet")
    .replaceAll("CFBundleDisplayName: Arket", "CFBundleDisplayName: Arket Mainnet"));
}
