import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync,mkdirSync,symlinkSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {chromium} from "@playwright/test";
import {globalSetup,globalTeardown} from "../scripts/cli-test-setup.ts";

test("only a sandbox startup failure enables the disposable Linux test launcher",
  {skip:process.platform!=="linux"},async t=>{
  const saved=process.env;
  process.env={...saved,ARKET_CHROMIUM:"/bin/echo"};
  t.after(()=>{globalTeardown();process.env=saved;});
  const warning=t.mock.method(console,"warn",()=>{});
  const launch=t.mock.method(chromium,"launchPersistentContext",async()=>{
    throw Error("Chromium sandboxing failed!");
  });
  process.env.ARKET_WEB_RELEASE="configured";
  await globalSetup();
  assert.equal(launch.mock.callCount(),0);
  delete process.env.ARKET_WEB_RELEASE;
  launch.mock.mockImplementationOnce(async()=>{throw Error("Missing browser");});
  await assert.rejects(globalSetup(),/Missing browser/);
  assert.equal(process.env.ARKET_CHROMIUM,"/bin/echo");
  assert.equal(warning.mock.callCount(),0);

  await globalSetup();
  assert.equal(warning.mock.callCount(),1);
  const wrapper=process.env.ARKET_CHROMIUM!;
  const root=process.env.TMPDIR!;
  const profile=join(root,"temporary wallet");
  mkdirSync(profile);
  const run=(path:string)=>spawnSync(wrapper,["--headless","--user-data-dir="+path],{encoding:"utf8"});
  assert.equal(run(profile).stdout.trim(),"--no-sandbox --headless --user-data-dir="+profile);
  assert.notEqual(run(process.cwd()).status,0);
  symlinkSync(process.cwd(),join(root,"outside"));
  assert.notEqual(run(join(root,"outside")).status,0);
  process.env.ARKET_WEB_RELEASE="configured";
  assert.notEqual(run(profile).status,0);
  globalTeardown();
  assert.equal(existsSync(root),false);
});
