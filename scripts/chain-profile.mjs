import {readFileSync} from "node:fs";
import ts from "typescript";

// Evaluate the wallet's release pins without building a browser bundle.
export async function chainProfile(network) {
  const source = readFileSync(new URL("../web/src/deployment.ts", import.meta.url), "utf8");
  const standalone = source.replace('import {releaseIdentity} from "./release";',
    'const releaseIdentity = ' + JSON.stringify({network}) + ';');
  const js = ts.transpile(standalone, {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022});
  const profile = await import("data:text/javascript," + encodeURIComponent(js));
  if (profile.NETWORK !== network) throw Error("Could not load the requested wallet network");
  return profile.CHAIN;
}
