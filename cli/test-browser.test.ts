import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {test} from "node:test";
import {chromium} from "@playwright/test";
import {globalSetup,globalTeardown} from "../scripts/cli-test-setup.ts";
import {launchFailure} from "./browser-launch.ts";
import {browserFactory,deployment} from "./browser.ts";

test("launch diagnostics retain the failure and discard private Playwright logs",()=>{
  const privateText="/home/private/wallet-name SECRET=value wallet-seed --user-data-dir=C:\\private";
  for(const [log,expected] of [
    ["spawn "+privateText+" EACCES",/Permission denied.*launcher/],
    ["Socket path too long: "+privateText+"\n<process did exit: exitCode=null, signal=SIGABRT>",/socket path is too long/],
    ["Permission denied\n<process did exit: exitCode=null, signal=SIGSEGV>",/SIGSEGV/],
    ["<process did exit: exitCode=27, signal=null>",/exit code 27/],
    ["<launched> pid=1122\n"+privateText,/before the wallet connected/],
    ["<process did exit: exitCode=null, signal=SIGPRIVATE>",/unrecognized signal/],
  ] as const){
    const message=launchFailure(Error(`<launching> ${privateText}/EACCES\n[pid=1][err] ${log}`));
    assert.match(message,expected);
    assert.doesNotMatch(message,/private|SECRET|value|seed|user-data-dir|wallet-name|1122/i);
  }
});

test("only a sandbox startup failure enables the disposable Linux test launcher",
  {skip:process.platform!=="linux"},async t=>{
  const saved={...process.env};
  const parent=mkdtempSync(join(tmpdir(),"qualification-"+"x".repeat(64)));
  t.after(()=>{
    globalTeardown();
    rmSync(parent,{recursive:true,force:true});
    for(const key of ["TMPDIR","ARKET_CHROMIUM","ARKET_TEST_CHROMIUM","ARKET_CLI_HOME","ARKET_WEB_RELEASE"]){
      if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];
    }
  });
  process.env.TMPDIR=parent;
  process.env.ARKET_CHROMIUM="/bin/echo";
  const warning=t.mock.method(console,"warn",()=>{});
  const launch=t.mock.method(chromium,"launchPersistentContext",async()=>{
    throw Error("Chromium sandboxing failed!");
  });
  process.env.ARKET_WEB_RELEASE="configured";
  await globalSetup();
  assert.equal(launch.mock.callCount(),0);
  delete process.env.ARKET_WEB_RELEASE;
  launch.mock.mockImplementationOnce(async()=>{throw Error("spawn /private/browser ENOENT");});
  await assert.rejects(globalSetup(),/Chromium was not found/);
  assert.equal(process.env.ARKET_CHROMIUM,"/bin/echo");
  assert.equal(warning.mock.callCount(),0);

  await globalSetup();
  assert.equal(warning.mock.callCount(),1);
  const wrapper=process.env.ARKET_CHROMIUM!;
  const root=process.env.TMPDIR!;
  assert.equal(dirname(root),realpathSync("/tmp"));
  assert.equal(tmpdir(),root);
  const profile=join(root,"temporary wallet");
  mkdirSync(profile);
  const run=(...paths:string[])=>spawnSync(wrapper,["--headless",...paths.map(path=>"--user-data-dir="+path)],{encoding:"utf8"});
  assert.equal(run(profile).stdout.trim(),"--no-sandbox --headless --user-data-dir="+profile);
  function refused(expected:RegExp,...paths:string[]){
    const result=run(...paths);
    assert.equal(result.status,1);
    assert.equal(result.stdout,"");
    assert.match(result.stderr,/^arket-launch: [a-z-]+\n$/);
    assert.match(launchFailure(Error("[pid=1][err] "+result.stderr)),expected);
  }
  refused(/exactly one/);
  refused(/exactly one/,"",profile);
  refused(/exactly one/,profile,profile);
  refused(/existing profile/,join(root,"absent"));
  refused(/outside/,process.cwd());
  symlinkSync(process.cwd(),join(root,"outside"));
  refused(/outside/,join(root,"outside"));
  process.env.ARKET_TEST_CHROMIUM=join(root,"not-executable");
  writeFileSync(process.env.ARKET_TEST_CHROMIUM,"",{mode:0o600});
  refused(/denied permission/,profile);

  // Exercise real Playwright error propagation, including its command line
  // and stderr. Neither the original cause nor its private data may escape.
  launch.mock.restore();
  const open=browserFactory(deployment());
  async function checkLaunch(path:string,expected:RegExp){
    await assert.rejects(open(path),(error:Error&{code?:string})=>{
      assert.equal(error.code,"BROWSER_UNAVAILABLE");
      assert.match(error.message,expected);
      assert.doesNotMatch(error.message,/\/|temporary wallet|ProcessSingleton|SECRET|private|--user-data-dir/);
      assert.equal(error.cause,undefined);
      return true;
    });
  }
  await checkLaunch(parent,/outside/);
  await checkLaunch(profile,/denied permission/);
  process.env.ARKET_TEST_CHROMIUM=join(root,"failing-browser");
  writeFileSync(process.env.ARKET_TEST_CHROMIUM,'#!/bin/sh\necho "SECRET=private $*" >&2\nexit 27\n',{mode:0o700});
  const named=join(root,"ProcessSingleton");
  mkdirSync(named);
  await checkLaunch(named,/exit code 27/);
  process.env.ARKET_WEB_RELEASE="configured";
  refused(/release configuration/,profile);
  globalTeardown();
  assert.equal(existsSync(root),false);
});
