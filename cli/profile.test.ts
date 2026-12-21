import assert from "node:assert/strict";
import {once} from "node:events";
import {spawn,spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,type TestContext} from "node:test";
import {browserFactory,deployment} from "./browser.ts";
import {claimProfile,walletProfiles} from "./profile.ts";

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

test("a wallet sandbox failure releases its lock without retrying unsandboxed",async t=>{
  const path=directory(t);
  const {chromium}=await import("@playwright/test");
  const launch=t.mock.method(chromium,"launchPersistentContext",async()=>{
    throw Error("Chromium sandboxing failed!");
  });
  await assert.rejects(browserFactory(deployment())(path),{code:"BROWSER_UNAVAILABLE",message:/sandbox/});
  assert.equal(launch.mock.callCount(),1);
  const options=launch.mock.calls[0].arguments[1];
  assert.equal(options?.chromiumSandbox,true);
  assert.ok(!options.args?.includes("--no-sandbox"));
  (await claimProfile(path,"MCP")).close();
});

test("simultaneous imports under distinct names publish one wallet", {timeout:15_000},async t=>{
  const root=directory(t);
  const workers=["first","second","third"].map(name=>{
    const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",`
      import {walletProfiles} from ${JSON.stringify(new URL("./profile.ts",import.meta.url).href)};
      import {once} from "node:events";
      const profiles=walletProfiles(process.argv[1]), name=process.argv[2];
      profiles.available(name);
      const setup=profiles.reserve(name);
      process.stdout.write("ready");
      await once(process.stdin,"data");
      try{ await setup.save("a".repeat(64)); }
      catch(error){
        setup.discardUnfinished();
        if(error.code!=="WALLET_EXISTS")throw error;
        process.exitCode=2;
      }
    `,root,name],{stdio:["pipe","pipe","inherit"]});
    t.after(()=>{if(child.exitCode===null)child.kill();});
    return child;
  });
  const results=workers.map(child=>once(child,"exit"));
  await Promise.all(workers.map(async child=>{
    await once(child.stdout,"readable");
    assert.equal(child.stdout.read(5)?.toString(),"ready");
  }));
  for(const child of workers)child.stdin.end("save");
  assert.deepEqual((await Promise.all(results)).map(([code])=>code).sort(),[0,2,2]);
  const profiles=walletProfiles(root);
  assert.deepEqual(profiles.list(),[profiles.selected()]);
});
