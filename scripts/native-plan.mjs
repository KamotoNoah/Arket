// GitHub builds and promotes exactly the same list of network/platform pairs.
import {stageDescriptors} from "./native-descriptors.mjs";
import {appendFileSync, mkdtempSync, rmSync} from "node:fs";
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
  for (const network of networks) stageDescriptors(network, dir);
} finally {
  rmSync(dir, {recursive: true, force: true});
}

appendFileSync(process.env.GITHUB_OUTPUT, [
  "networks=" + JSON.stringify(networks),
  "packages=" + JSON.stringify({include}),
  "android=" + platforms.includes("android"),
  "",
].join("\n"));
