// GitHub builds and promotes exactly the same list of network/platform pairs.
import {execFileSync} from "node:child_process";
import {appendFileSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const selected = process.env.PLATFORM;
const enabled = ["linux", "android", "windows"];
if (process.env.ENABLE_APPLE_BUILDS?.toLowerCase() !== "false") enabled.push("macos", "ios");
if (selected !== "all" && !enabled.includes(selected)) {
  throw new Error("Unknown or disabled platform. Check ENABLE_APPLE_BUILDS for macOS and iOS.");
}

const platforms = selected === "all" ? enabled : [selected];
const include = platforms.flatMap(platform => {
  const networks = ["linux", "android"].includes(platform) ? ["mainnet", "mutinynet"] : ["mainnet"];
  return networks.map(network => ({network, platform}));
});
const networks = [...new Set(include.map(pair => pair.network))];

// Reject missing or mismatched release configuration before starting costly jobs.
const dir = mkdtempSync(join(tmpdir(), "native-plan-"));
try {
  for (const network of networks) {
    const files = ["WEB_DESCRIPTOR", "DESCRIPTOR"].map(key => {
      const source = key === "WEB_DESCRIPTOR" ? "ARKET_WEB_DESCRIPTORS" : "ARKET_NATIVE_DESCRIPTORS";
      const descriptor = JSON.parse(process.env[key] || "{}")?.[network];
      if (descriptor?.network !== network) {
        throw new Error(`Missing or wrong ${network} descriptor in ${source} or its manual input.`);
      }
      const path = join(dir, key + ".json");
      writeFileSync(path, JSON.stringify(descriptor));
      return path;
    });
    execFileSync(process.execPath, ["scripts/native-bootstrap.mjs", "--check-installed", ...files], {stdio: "inherit"});
  }
} finally {
  rmSync(dir, {recursive: true, force: true});
}

appendFileSync(process.env.GITHUB_OUTPUT, [
  "networks=" + JSON.stringify(networks),
  "packages=" + JSON.stringify({include}),
  "android=" + platforms.includes("android"),
  "",
].join("\n"));
