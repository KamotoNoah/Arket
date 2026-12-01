import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const module = new URL("../node_modules/@satora/swap/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", module), "utf8"));
const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
if (manifest.version !== "1.11.1" ||
    lock.packages["node_modules/@satora/swap"]?.integrity !== "sha512-48N6C9tLUEZrGzoffV0+Qa8qYxseg4/zHy2oqz+jtpndD6R/KZIRwIk59bcPPCJwT88NWz05S/QiP9b6PtLIuA==")
  throw new Error("The pinned Satora SDK package differs.");

// Arket uses the browser ESM entry. Patch the exact published source and check
// both its input and output to make clean installs and shared rebuilds repeatable.
const files = [
  ["dist/chunk-WQMAL2VD.js", "992e63b492766ea933564f2fa4c387d35ec60d860c6e0a20d61640186d78af85", "0fabb899b65fdbb7efdcef6a431d8024089646a821f4278db9511d588a337246"],
  ["dist/chunk-OP3WGL6J.js", "adf3ba28553ac733138330ca4e698e289eb6e0405f4629518a668d956d46a1cd", "e74b9b81e7ae53c6418e88b642477e610b78aca4cd3734084609d92a0237331e"],
  ["dist/chunk-UM6TUP4E.js", "b40f60f8a3c22840e9fb56fd04246f24191c8ea4943e8f9a9e67c5c8354769c4", "a0d1017a89c47732a5b66f94054e48cf7ccbeb1ea50e3bc213100800cda5f161"],
  ["dist/types/esm/pure/client.d.ts", "6dec42d0900fdc945fc937c6eb6714e390d65967a710c1df2d2e78fbac730cc9", "f214df79fad179b7ded05f5a456372dac9aa0757784673e9ca33e9cdbba040e7"],
];
const digest = async file => createHash("sha256").update(await readFile(new URL(file, module))).digest("hex");
const checked = await Promise.all(files.map(async ([file, original, patched]) => {
  const hash = await digest(file);
  if (hash !== original && hash !== patched) throw new Error("Unexpected Satora file: " + file);
  return hash === patched;
}));
if (!checked.every(Boolean)) {
  if (checked.some(Boolean)) throw new Error("The Satora patch is incomplete. Reinstall the pinned package.");
  execFileSync("patch", ["--batch", "--forward", "--fuzz=0", "-p1", "-i", fileURLToPath(new URL("../patches/satora-recovery.patch", import.meta.url))],
    {cwd: fileURLToPath(module), stdio:"inherit"});
}
for (const [file, , patched] of files) {
  if (await digest(file) !== patched) throw new Error("Unexpected patched Satora file: " + file);
}
