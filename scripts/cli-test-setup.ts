// The MCP tests also start real arket-cli subprocesses, so use the existing
// executable override in the test runner. Never change normal wallet launches.
import {chromium} from "@playwright/test";
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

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
    if(!(error instanceof Error)||!/^Chromium sandboxing failed!$/m.test(error.message))throw error;
  }
  if(probe)return probe.close();

  // Keep the exception inside this run, including Playwright's temporary
  // profiles. Refuse to launch against any wallet outside the fixture tree.
  root=mkdtempSync(join(realpathSync(tmpdir()),"arket-cli-tests-"));
  const wrapper=join(root,"chromium");
  try{
    writeFileSync(wrapper,`#!/bin/sh
set -eu
test -z "\${ARKET_WEB_RELEASE+x}" || exit 1
profile=
for arg do
  case "$arg" in --user-data-dir=*) test -z "$profile" || exit 1; profile=\${arg#*=} ;; esac
done
profile=$(realpath -e -- "$profile")
case "$profile" in
  "$(dirname "$0")"/*) exec "$ARKET_TEST_CHROMIUM" --no-sandbox "$@" ;;
  *) exit 1 ;;
esac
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
