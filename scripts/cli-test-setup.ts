// The MCP tests also start real arket-cli subprocesses, so use the existing
// executable override in the test runner. Never change normal wallet launches.
import {chromium} from "@playwright/test";
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {launchFailure} from "../cli/browser-launch.ts";

let root:string|undefined;

export async function globalSetup(){
  if(process.platform!=="linux"||process.env.ARKET_WEB_RELEASE!==undefined)return;
  const bundled=chromium.executablePath();
  const executablePath=process.env.ARKET_CHROMIUM||
    (!existsSync(bundled)&&existsSync("/usr/bin/chromium")?"/usr/bin/chromium":undefined);
  let probe;
  try{
    probe=await chromium.launchPersistentContext("",{executablePath,headless:true,chromiumSandbox:true});
  }catch(error){
    // Playwright normalizes Chromium's sandbox startup diagnostics to this line.
    if(!(error instanceof Error)||!/^Chromium sandboxing failed!$/m.test(error.message))throw new Error(launchFailure(error));
  }
  if(probe)return probe.close();

  // Full Chromium creates a Unix socket below TMPDIR. Nesting this root
  // under the qualification worktree can exceed Linux's socket path limit.
  root=mkdtempSync(join(realpathSync("/tmp"),"arket-cli-tests-"));
  const wrapper=join(root,"chromium");
  try{
    writeFileSync(wrapper,`#!/bin/sh
set -eu
refuse() { echo "arket-launch: $1" >&2; exit 1; }
test -z "\${ARKET_WEB_RELEASE+x}" || refuse release-refused
profile=
for arg do
  case "$arg" in
    --user-data-dir|--user-data-dir=) refuse invalid-profile ;;
    --user-data-dir=*) test -z "$profile" || refuse invalid-profile; profile=\${arg#*=} ;;
  esac
done
profile=$(realpath -e -- "$profile" 2>/dev/null) || refuse invalid-profile
test -d "$profile" || refuse invalid-profile
case "$profile" in
  "$(dirname "$0")"/*) ;;
  *) refuse outside-profile ;;
esac
test -f "\${ARKET_TEST_CHROMIUM:-}" || refuse missing-browser
test -x "$ARKET_TEST_CHROMIUM" || refuse permission-denied
exec "$ARKET_TEST_CHROMIUM" --no-sandbox "$@"
`,{mode:0o700});
  }catch(error){
    globalTeardown();
    throw error;
  }
  console.warn("Chromium sandbox unavailable. Running only disposable CLI test profiles without it.");
  Object.assign(process.env,{
    TMPDIR:root,ARKET_CLI_HOME:join(root,"home"),
    ARKET_TEST_CHROMIUM:executablePath||bundled,ARKET_CHROMIUM:wrapper,
  });
}

export function globalTeardown(){
  if(root)rmSync(root,{recursive:true,force:true});
  root=undefined;
}
