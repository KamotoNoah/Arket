// Every pair gets an independent build, signature and publication.
import {stageDescriptors} from "./native-descriptors.mjs";
import {appendFileSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const release = process.env.GITHUB_EVENT_NAME === "release";
const selected = release ? "all" : process.env.PLATFORM;
const enabled = ["linux", "android", "windows"];
const apple = process.env.ENABLE_APPLE_BUILDS?.toLowerCase() === "true";
if (apple) enabled.push("macos", "ios");
if (selected !== "all" && !enabled.includes(selected)) {
  throw new Error("Unknown or disabled platform. Set ENABLE_APPLE_BUILDS=true for macOS and iOS on a Mac-enabled account.");
}

const platforms = selected === "all" ? enabled : [selected];
const include = platforms.flatMap(platform => {
  const networks = ["linux", "android"].includes(platform) ? ["mainnet", "mutinynet"] : ["mainnet"];
  return networks.map(network => ({network, platform}));
});
const networks = [...new Set(include.map(pair => pair.network))];
// Only published Android builds have a device prerequisite. Give them a
// separate caller so a failed or skipped route job is never an ancestor of
// the other builds, including manual Android builds.
const packages = release ? include.filter(pair => pair.platform !== "android") : include;

// Reject missing or mismatched release configuration before starting costly jobs.
const dir = mkdtempSync(join(tmpdir(), "native-plan-"));
try {
  for (const network of networks) stageDescriptors(network, dir);
} finally {
  rmSync(dir, {recursive: true, force: true});
}

appendFileSync(process.env.GITHUB_OUTPUT, [
  "networks=" + JSON.stringify(networks),
  "packages=" + JSON.stringify({include: packages}),
  "",
].join("\n"));

if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = ["## Planned app downloads", ...include.map(({network, platform}) =>
    `- ${network} · ${platform}` + (release && platform === "android" ? " (requires the Android route check)" : ""))];
  if (selected !== "all") lines.push("", `Only ${selected} was requested.`);
  if (selected === "all" && !apple) lines.push("", "macOS and iOS are disabled. Enable them only with hosted Mac access.");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}
