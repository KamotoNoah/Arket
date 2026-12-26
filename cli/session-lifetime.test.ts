import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {hash} from "node:crypto";
import {once} from "node:events";
import {existsSync,mkdirSync,mkdtempSync,openSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PassThrough} from "node:stream";
import {test,type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {mcp} from "./mcp.ts";
import {claimProfile} from "./profile.ts";
import {prompts as terminalPrompts} from "./prompt.ts";
import {session} from "./session.ts";

function gate(){
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  return {wait,release};
}

// Use real profile markers and SQLite claims. Control only the order in
// which Chromium would deliver its launch, call and lock notifications.
const config={release:null,origin:"http://127.0.0.1:1",network:"mutinynet",coordinator:"arket-local-v1"} as const;
const mode={mcp:true,wallet:"first",passwordFd:3,allowActions:true};
const prompts={
  password:async()=>crypto.randomUUID(),phrase:async()=>assert.fail(),
  approve:async()=>assert.fail(),backup:async()=>assert.fail(),
};
function profiles(t:TestContext){
  const home=mkdtempSync(join(tmpdir(),"arket-lifetime-"));
  const previous=process.env.ARKET_CLI_HOME;
  process.env.ARKET_CLI_HOME=home;
  t.after(()=>{
    if(previous===undefined)delete process.env.ARKET_CLI_HOME;else process.env.ARKET_CLI_HOME=previous;
    rmSync(home,{recursive:true,force:true});
  });
  const root=join(home,config.network+"-"+hash("sha256",JSON.stringify(config)).slice(0,20),"wallets");
  for(const name of ["first","second"]){
    const path=join(root,name);
    mkdirSync(path,{recursive:true});
    writeFileSync(join(path,"ready"),hash("sha256",name));
  }
  return (name:string)=>join(root,name);
}
const request=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{
  name:"arket_balance",arguments:{},_meta:{
    "io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},
  },
}})+"\n";

for(const end of ["output loss","output loss during EOF drain","normal EOF"]){
  test("MCP opening a wallet handles "+end,{timeout:5000},async t=>{
    const path=profiles(t)("first"),started=gate(),launch=gate();
    const calls:string[]=[];
    const app=session(config,mode,{...prompts,password:async()=>{calls.push("password");return crypto.randomUUID();}},async directory=>{
      const lock=await claimProfile(directory,"MCP");
      started.release();
      await launch.wait;
      return {
        async call<T>(op:string){
          calls.push(op);
          if(op==="waitForLock")return new Promise<T>(()=>{});
          return {status:"locked"} as T;
        },
        async close(){calls.push("close");lock.close();},
      };
    });
    const input=new PassThrough(),output=new PassThrough();
    const run=mcp((op,args,signal)=>app.run(op,args,false,signal),mode,input,output).finally(app.close);
    const done=end==="normal EOF"?run:assert.rejects(run,/MCP output closed/);
    input.write(request);
    await started.wait;
    if(end!=="output loss"){
      const eof=once(input,"end");
      input.end();
      await eof;
    }
    if(end!=="normal EOF"){
      const closed=once(output,"close");
      output.destroy();
      await closed;
      await setImmediate();
    }
    launch.release();
    await done;
    assert.deepEqual(calls,end==="normal EOF"?["wallet.status","password","unlock","waitForLock","balance","close"]:["close"]);
    (await claimProfile(path,"CLI")).close();
  });
}

test("close waits for a late launch and releases it exactly once before reuse",async t=>{
  profiles(t);
  const started=gate(),launch=gate(),closing=gate(),release=gate();
  const events:string[]=[];
  const app=session(config,{wallet:"first"},prompts,async directory=>{
    const lock=await claimProfile(directory,"CLI");
    events.push("open");
    started.release();
    await launch.wait;
    return {
      async call<T>(op:string){events.push(op);return {status:"unlocked"} as T;},
      async close(){
        events.push("close");
        closing.release();
        await release.wait;
        lock.close();
      },
    };
  });
  t.after(app.close);
  const interrupted=assert.rejects(app.run("balance",{}),{code:"SESSION_INTERRUPTED"});
  await started.wait;
  const closed=Promise.all([app.close(),app.close()]);
  const next=app.run("balance",{});
  launch.release();
  await closing.wait;
  assert.deepEqual(events,["open","close"]);
  release.release();
  await Promise.all([interrupted,closed,next]);
  assert.deepEqual(events,["open","close","open","wallet.status","balance"]);
});

test("a late password and lock notification cannot affect a replacement or reuse an approval",async t=>{
  profiles(t);
  const prompted=gate(),answer=gate(),oldLock=gate();
  let opened=0;
  const calls:string[]=[];
  const app=session(config,mode,{...prompts,password:async()=>{
    if(opened===1){prompted.release();await answer.wait;}
    return crypto.randomUUID();
  }},async directory=>{
    const lock=await claimProfile(directory,"MCP");
    const id=++opened;
    let unlocked=false;
    return {
      async call<T>(op:string){
        calls.push(id+" "+op);
        if(op==="unlock")unlocked=true;
        if(op==="waitForLock"){
          if(id===2)await oldLock.wait;
          else return new Promise<T>(()=>{});
        }
        if(op==="trade.release")return {review:{},bind:{revision:"1"}} as T;
        return {status:unlocked?"unlocked":"locked"} as T;
      },
      async close(){calls.push(id+" close");lock.close();},
    };
  });
  t.after(app.close);
  const interrupted=assert.rejects(app.run("balance",{}),{code:"SESSION_INTERRUPTED"});
  await prompted.wait;
  await app.close();
  const {approval}=await app.run("trade.release",{id:"t"}) as {approval:string};
  assert.equal(typeof approval,"string");
  answer.release();
  await interrupted;
  assert.deepEqual(calls.filter(call=>call.startsWith("1 ")),["1 wallet.status","1 close"]);
  assert.equal(calls.includes("2 close"),false);
  await app.close();
  await assert.rejects(app.run("trade.release",{id:"t",approval}),{code:"APPROVAL_INVALID"});
  oldLock.release();
  await setImmediate();
  assert.equal(calls.includes("3 trade.release"),false);
  assert.equal(calls.filter(call=>call==="2 close").length,1);
  assert.equal(calls.includes("3 close"),false);
  await app.run("balance",{});
  assert.ok(calls.includes("3 balance"));
});

test("locking a wallet cancels a pending local approval",async t=>{
  profiles(t);
  const shown=gate(),answer=gate();
  const calls:string[]=[];
  const app=session(config,{wallet:"first"},{...prompts,approve:async()=>{shown.release();await answer.wait;}},async()=>({
    async call<T>(op:string){
      calls.push(op);
      return (op==="trade.release"?{review:{},bind:{revision:"1"}}:{status:"unlocked"}) as T;
    },
    async close(){calls.push("close");},
  }));
  t.after(app.close);
  const interrupted=assert.rejects(app.run("trade.release",{id:"t"}),{code:"SESSION_INTERRUPTED"});
  await shown.wait;
  await app.run("wallet.lock",{});
  answer.release();
  await interrupted;
  assert.deepEqual(calls,["wallet.status","trade.release","close"]);
});

test("closing during an unanswered credential pipe lets the process exit",async t=>{
  profiles(t);
  // Keep the writing end open. A blocked thread-pool read would prevent
  // the child from exiting even after the browser and profile were closed.
  const child=spawn(process.execPath,["--import","tsx","--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {session} from ${JSON.stringify(new URL("./session.ts",import.meta.url).href)};
    import {prompts} from ${JSON.stringify(new URL("./prompt.ts",import.meta.url).href)};
    const mode=${JSON.stringify(mode)},io=prompts(mode);
    const app=session(${JSON.stringify(config)},mode,{
      ...io,password(...args){
        const pending=io.password(...args);
        setImmediate(app.close);
        return pending;
      }
    },async()=>({
      async call(op){assert.equal(op,"wallet.status");return {status:"locked"};},
      async close(){},
    }));
    await assert.rejects(app.run("balance",{}),{code:"SESSION_INTERRUPTED"});
  `],{stdio:["ignore","ignore","inherit","pipe"],timeout:10_000});
  t.after(()=>{if(child.exitCode===null)child.kill();});
  assert.deepEqual(await once(child,"exit"),[0,null]);
});

test("credential files still accept exactly one bounded line",async t=>{
  const path=join(profiles(t)("first"),"test-credential");
  const read=(text:string)=>{
    writeFileSync(path,text);
    const io=terminalPrompts({passwordFd:openSync(path,"r")});
    return io.password("first",false,new AbortController().signal);
  };
  assert.equal(await read("one line\r\n"),"one line");
  assert.equal(await read("a".repeat(4095)),"a".repeat(4095));
  for(const invalid of ["","a\nb\n","a\0b","a".repeat(4096)])
    await assert.rejects(read(invalid),{code:"CREDENTIAL_REQUIRED"});
});

test("switching during wallet setup invalidates backup and releases just the unfinished profile",async t=>{
  const path=profiles(t),shown=gate(),ack=gate();
  const calls:string[]=[];
  const app=session(config,{wallet:"first"},{...prompts,backup:async()=>{shown.release();await ack.wait;}},async directory=>{
    const lock=await claimProfile(directory,"CLI");
    return {
      async call<T>(op:string){calls.push(op);return "fixture" as T;},
      async close(){calls.push("close");lock.close();},
    };
  });
  t.after(app.close);
  const cancelled=assert.rejects(app.run("wallet.create",{name:"unfinished"}),{code:"SESSION_INTERRUPTED"});
  await shown.wait;
  await app.run("wallet.switch",{name:"second"});
  assert.equal(existsSync(path("unfinished")),false);
  ack.release();
  await cancelled;
  assert.deepEqual(calls,["generate","close"]);
  assert.equal((await app.run("wallet.list",{}) as {active:string}).active,"second");
});

test("failed setup releases its claim exactly once and leaves the name available",async t=>{
  const path=profiles(t);
  let attempts=0,releases=0;
  const app=session(config,{wallet:"first"},prompts,async directory=>{
    const lock=await claimProfile(directory,"CLI");
    const close=async()=>{lock.close();releases++;};
    if(++attempts===1){
      // browserFactory owns the claim until it returns a browser.
      await close();
      throw Error("launch failed");
    }
    return {async call(){throw Error("generate failed");},close};
  });
  for(const message of [/launch failed/,/generate failed/]){
    await assert.rejects(app.run("wallet.create",{name:"unfinished"}),message);
    await app.close();
    assert.equal(releases,attempts);
    assert.equal(existsSync(path("unfinished")),false);
  }
});
