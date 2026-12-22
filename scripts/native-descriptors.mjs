// Preflight and wallet staging must select and validate the same descriptor pair.
import {execFileSync} from "node:child_process";
import {writeFileSync} from "node:fs";
import {join} from "node:path";

export function stageDescriptors(network, directory) {
  const files = ["WEB_DESCRIPTOR", "DESCRIPTOR"].map(key => {
    const source = key === "WEB_DESCRIPTOR" ? "ARKET_WEB_DESCRIPTORS" : "ARKET_NATIVE_DESCRIPTORS";
    const descriptor = JSON.parse(process.env[key] || "{}")?.[network];
    if (descriptor?.network !== network) {
      throw new Error(`Missing or wrong ${network} descriptor in ${source} or its manual input.`);
    }
    const path = join(directory, key === "WEB_DESCRIPTOR" ? "web.json" : "service.json");
    writeFileSync(path, JSON.stringify(descriptor));
    return path;
  });
  execFileSync(process.execPath, ["scripts/native-bootstrap.mjs", "--check-installed", ...files], {stdio: "inherit"});
}

if (import.meta.main) stageDescriptors(process.env.TARGET_NETWORK, process.env.RUNNER_TEMP);
