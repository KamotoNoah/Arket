import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,type TestContext} from "node:test";
import {browserFactory,deployment} from "./browser.ts";
import {claimProfile} from "./profile.ts";

function directory(t:TestContext){
  const path=mkdtempSync(join(tmpdir(),"arket-profile-"));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}

test("wallet ownership is per directory and stale labels cannot block or impersonate a session",async t=>{
  const path=directory(t),other=directory(t);
  const owner=await claimProfile(path,"MCP");
  try{
    (await claimProfile(other,"TUI")).close();
    await assert.rejects(claimProfile(path,"CLI"),{code:"WALLET_BUSY",message:/MCP.*Disconnect/});
    writeFileSync(join(path,"session.owner"),"MCP 1\nprivate text");
    await assert.rejects(claimProfile(path,"TUI"),(e:Error)=>{
      assert.match(e.message,/another session/);
      assert.doesNotMatch(e.message,/private text|PID/);
      return true;
    });
  }finally{owner.close();}
  const child=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {claimProfile} from ${JSON.stringify(new URL("./profile.ts",import.meta.url).href)};
    await claimProfile(process.argv[1],"MCP");
    process.kill(process.pid,"SIGKILL");
  `,path],{timeout:10_000,encoding:"utf8"});
  assert.equal(child.signal,"SIGKILL",child.stderr);
  (await claimProfile(path,"CLI")).close();
});

test("storage and browser failures are distinct from contention and leave the profile available",async t=>{
  const path=directory(t);
  await assert.rejects(claimProfile(join(path,"missing"),"CLI"),{
    code:"WALLET_STORAGE_UNAVAILABLE",message:/free disk space.*permissions/,
  });
  const original=process.env.ARKET_CHROMIUM;
  process.env.ARKET_CHROMIUM=join(path,"no-browser");
  t.after(()=>{
    if(original===undefined)delete process.env.ARKET_CHROMIUM;
    else process.env.ARKET_CHROMIUM=original;
  });
  await assert.rejects(browserFactory(deployment())(path),{code:"BROWSER_UNAVAILABLE",message:/install chromium/});
  (await claimProfile(path,"MCP")).close();
});
