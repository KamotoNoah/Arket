import assert from "node:assert/strict";
import {hash} from "node:crypto";
import {test} from "node:test";
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {commands,parse,shellCommands} from "./commands.ts";
import {Approval,session} from "./session.ts";
import {format} from "./prompt.ts";
import {BrowserWallet,deployment} from "./browser.ts";
import {CommandError} from "./errors.ts";
import {claimProfile} from "./profile.ts";

test("one catalog validates positional arguments, known options and private fields",()=>{
  assert.equal(new Set(commands.map(c=>c.name)).size,commands.length);
  assert.deepEqual({...parse(["offer","take","trade1","--amount","530.25"]).args},{id:"trade1",amount:"530.25"});
  const examples:Record<string,string>={amount:"42",role:"seller",currency:"EUR"};
  for(const c of shellCommands)assert.equal(parse([...c.argv,...c.required.map(key=>examples[key]??"value")]).op,c.name);
  assert.equal(parse(["offer","create","buyer","EUR","100","sepa","--premium","-2"]).args.premium,"-2");
  for(const argv of [
    ["offer.take","x"],["offer","take","x","--confirm","true"],["offer","take","x","--id","y"],["wallet","import","foo","--phrase","words"],
    ["trade","message","x"],["wallet","unlock","--password","no"],["trade","paid","x","--marketCheck","bad"],["book","--__proto__","bad"],
  ])assert.throws(()=>parse(argv));
  const malicious="Text\x1b[31m\u202e123\u009b";
  const out=format({malicious});
  assert.doesNotMatch(out,/[\x1b\u202e\u009b]/);
  assert.equal(JSON.parse(out).malicious,malicious);
});

test("approval is single use, expires and cannot cross profiles, tools or parameters",t=>{
  t.mock.timers.enable({apis:["Date"],now:1000});
  const p=new Approval();
  const args={id:"a",text:"hello"},bind={revision:"1"};
  const issue=()=>p.issue("alice","trade.message",args,bind).approval;
  const id=issue();
  assert.deepEqual(p.consume(id,"alice","trade.message",{text:"hello",id:"a"}),{...args,...bind,confirm:"true"});
  assert.throws(()=>p.consume(id,"alice","trade.message",args));
  assert.throws(()=>p.consume(issue(),"bob","trade.message",args));
  assert.throws(()=>p.consume(issue(),"alice","trade.reply",args));
  assert.throws(()=>p.consume(issue(),"alice","trade.message",{...args,text:"changed"}));
  const stale=issue();t.mock.timers.tick(90_001);
  assert.throws(()=>p.consume(stale,"alice","trade.message",args));
});

test("real wallet worker saves independent encrypted profiles and closes unlocked sessions", {timeout:120_000},async t=>{
  const home=mkdtempSync(join(tmpdir(),"arket-cli-profiles-"));
  const previous=process.env.ARKET_CLI_HOME;
  process.env.ARKET_CLI_HOME=home;
  t.after(()=>{
    if(previous===undefined)delete process.env.ARKET_CLI_HOME;else process.env.ARKET_CLI_HOME=previous;
    rmSync(home,{recursive:true,force:true});
  });
  const config={...deployment(),origin:"http://127.0.0.1:1",release:null};
  let phrase="",password=crypto.randomUUID();
  const io={
    password:async()=>password,phrase:async()=>phrase,backup:async(value:string)=>{phrase=value;},
    approve:async()=>assert.fail("unexpected confirmation"),
  };
  const app=session(config,{},io);
  t.after(()=>app.close());
  await assert.rejects(app.run("wallet.create",{name:"../bad"}));
  await app.run("wallet.create",{name:"first"});
  assert.equal(phrase.split(" ").length,12);
  const saved=phrase,original=password;
  await assert.rejects(app.run("wallet.create",{name:"first"}),/already in use/);
  await app.close();
  const restored=session(config,{tui:true},io);
  const root=join(home,readdirSync(home)[0]);
  const path=join(root,"wallets","first");
  const incomplete=join(root,"wallets","unfinished");
  mkdirSync(incomplete);
  writeFileSync(join(incomplete,"vault"),"preserve");
  for(const op of ["wallet.create","wallet.import","wallet.switch"])
    await assert.rejects(restored.run(op,{name:"unfinished"}),{code:"WALLET_INCOMPLETE",message:/unfinished.*incomplete.*another name/});
  assert.deepEqual(readdirSync(incomplete),["vault"]);
  const checkReleased=async()=>{(await claimProfile(path,"CLI")).close();};
  for(const op of ["balance","history","trades"])
    await assert.rejects(restored.run(op,{},true),/Unlock the selected wallet first/);
  await assert.rejects(restored.run("wallet.unlock",{},true),/foreground/);
  await assert.rejects(restored.run("send",{address:"recipient",amount:"1"},true),/foreground/);
  t.after(()=>restored.close());
  const list=async()=>await restored.run("wallet.list",{}) as {wallets:string[];active:string;unlocked:boolean};
  assert.equal((await list()).active,"first");
  assert.equal((await restored.run("wallet.status",{}) as {status:string}).status,"locked");
  await checkReleased();
  password=crypto.randomUUID();
  await assert.rejects(restored.run("wallet.unlock",{}),/Incorrect password|unlock/i);
  await checkReleased();
  password=original;
  await restored.run("wallet.unlock",{});
  assert.ok((await list()).unlocked);
  const agent=session(config,{mcp:true,wallet:"first",passwordFd:3},io);
  t.after(()=>agent.close());
  await assert.rejects(agent.run("wallet.status",{}),{code:"WALLET_BUSY",message:/first.*TUI.*Ctrl\+L/});
  await restored.run("wallet.lock",{});
  // Advance the same browser clock that enforces the wallet's idle lock.
  const {chromium}=await import("@playwright/test");
  const launch=chromium.launchPersistentContext.bind(chromium);
  const observed=t.mock.method(chromium,"launchPersistentContext",async (...args:Parameters<typeof launch>)=>{
    const context=await launch(...args);
    await context.clock.install();
    return context;
  });
  await agent.run("wallet.status",{});
  const context=await observed.mock.calls[0].result;
  observed.mock.restore();
  assert.ok(context);
  assert.equal((await list()).unlocked,false);
  await assert.rejects(restored.run("wallet.unlock",{}),{code:"WALLET_BUSY",message:/first.*MCP.*PID.*Disconnect/});
  const env:NodeJS.ProcessEnv={...process.env,ARKET_CLI_ORIGIN:config.origin};
  delete env.ARKET_WEB_RELEASE;
  const busy=spawnSync(fileURLToPath(new URL("../arket-cli",import.meta.url)),["wallet","status","--json"],
    {env,encoding:"utf8",timeout:15_000});
  assert.equal(busy.status,1);
  const failure=JSON.parse(busy.stderr);
  assert.equal(failure.code,"WALLET_BUSY");
  assert.ok(failure.error.includes("MCP (PID "+process.pid+")"));
  assert.ok(!failure.error.includes(home));
  // No further MCP command should be needed to release an idle profile.
  await Promise.all([context.waitForEvent("close",{timeout:5000}),context.clock.fastForward(30*60_000+1)]);
  await checkReleased();
  await restored.run("wallet.unlock",{});
  await agent.close();
  assert.ok((await list()).unlocked);
  await assert.rejects(restored.run("wallet.import",{name:"duplicate"}),/already saved/);
  // A fresh test mnemonic, never read from a real profile.
  const {generateMnemonic}=await import("@scure/bip39");
  const {wordlist}=await import("@scure/bip39/wordlists/english.js");
  phrase=generateMnemonic(wordlist);
  password=crypto.randomUUID();
  const result=await restored.run("wallet.import",{name:"second"});
  assert.ok(!JSON.stringify(result).includes(phrase)&&!JSON.stringify(result).includes(saved));
  assert.deepEqual((await list()).wallets,["first","second"]);
  assert.equal((await list()).active,"second");
  await restored.run("wallet.switch",{name:"first"});
  assert.equal((await list()).unlocked,false);
  password=original;
  await restored.run("wallet.unlock",{});
  const failOnce=(code:string)=>t.mock.method(BrowserWallet.prototype,"call",async()=>{
    throw new CommandError(code,"Could not refresh.");
  },{times:1});
  failOnce("SERVICE_UNAVAILABLE");
  await assert.rejects(restored.run("wallet.status",{}),{code:"SERVICE_UNAVAILABLE"});
  assert.ok((await list()).unlocked);
  failOnce("SESSION_INTERRUPTED");
  await assert.rejects(list(),{code:"SESSION_INTERRUPTED"});
  await checkReleased();
  assert.equal((await list()).unlocked,false);
  const server=session(config,{mcp:true},io);
  assert.deepEqual((await server.run("wallet.list",{}) as {wallets:string[]}).wallets,[]);
  const pinned=session(config,{mcp:true,wallet:"first"},io);
  assert.deepEqual((await pinned.run("wallet.list",{}) as {wallets:string[]}).wallets,["first"]);
  await assert.rejects(server.run("wallet.switch",{name:"first"}));
  await assert.rejects(server.run("balance",{}),{code:"WALLET_REQUIRED"});
  await assert.rejects(server.run("trade.paid",{id:"a",approval:"x"}),/disabled/);
  await server.close();
  writeFileSync(join(root,"active"),"missing");
  const unselected=session(config,{},io);
  assert.equal((await unselected.run("wallet.list",{}) as {active?:string}).active,undefined);
  await assert.rejects(unselected.run("balance",{}),/Select a wallet/);
  assert.throws(()=>session(config,{wallet:"missing"},io),/not found/);
  await unselected.run("wallet.switch",{name:"second"});
  await unselected.close();
});

test("incomplete profiles stay unselected, even if setup is interrupted while prompting", async t=>{
  const home=mkdtempSync(join(tmpdir(),"arket-cli-setup-"));
  const previous=process.env.ARKET_CLI_HOME;
  process.env.ARKET_CLI_HOME=home;
  t.after(()=>{
    if(previous===undefined)delete process.env.ARKET_CLI_HOME;else process.env.ARKET_CLI_HOME=previous;
    rmSync(home,{recursive:true,force:true});
  });
  const config=deployment();
  const root=join(home,config.network+"-"+hash("sha256",JSON.stringify(config)).slice(0,20));
  const profiles=join(root,"wallets");
  const mark=(name:string,value:string)=>{
    mkdirSync(join(profiles,name),{recursive:true});
    writeFileSync(join(profiles,name,"ready"),value);
  };
  mark("ok",hash("sha256","fixture"));
  mark("partial","incomplete");
  mark("corrupt","x".repeat(64));
  mkdirSync(join(profiles,"invalid","ready"),{recursive:true});
  writeFileSync(join(root,"active"),"partial");
  const app=session(config,{},{
    password:async()=>{mark("racing",hash("sha256","other"));return crypto.randomUUID();},
    phrase:async()=>assert.fail(),approve:async()=>assert.fail(),backup:async()=>assert.fail(),
  });
  t.after(()=>app.close());
  const list=await app.run("wallet.list",{}) as {active?:string;wallets:string[]};
  assert.equal(list.active,undefined);
  assert.deepEqual(list.wallets,["ok"]);
  for(const wallet of ["partial","corrupt","invalid"]){
    assert.throws(()=>session(config,{wallet,mcp:true}),{code:"WALLET_INCOMPLETE"});
    await assert.rejects(app.run("wallet.switch",{name:wallet}),{code:"WALLET_INCOMPLETE"});
  }
  await assert.rejects(app.run("wallet.create",{name:"racing"}),{code:"WALLET_EXISTS"});
  assert.deepEqual(readdirSync(join(profiles,"racing")),["ready"]);
});

test("a saved wallet survives a failed selection and releases its browser", {timeout:60_000},async t=>{
  const home=mkdtempSync(join(tmpdir(),"arket-cli-save-"));
  const previous=process.env.ARKET_CLI_HOME;
  process.env.ARKET_CLI_HOME=home;
  t.after(()=>{
    if(previous===undefined)delete process.env.ARKET_CLI_HOME;else process.env.ARKET_CLI_HOME=previous;
    rmSync(home,{recursive:true,force:true});
  });
  const config={...deployment(),origin:"http://127.0.0.1:1",release:null};
  const root=join(home,config.network+"-"+hash("sha256",JSON.stringify(config)).slice(0,20));
  const wallet=join(root,"wallets","saved");
  const io={
    password:async()=>crypto.randomUUID(),phrase:async()=>assert.fail(),approve:async()=>assert.fail(),
    // Keep the wallet directory writable, but block the atomic selection update.
    backup:async()=>{mkdirSync(join(root,"active"));},
  };
  const app=session(config,{},io);
  t.after(()=>app.close());
  await assert.rejects(app.run("wallet.create",{name:"saved"}),{code:"WALLET_STORAGE_UNAVAILABLE",message:/saved.*--wallet saved/});
  assert.deepEqual(readdirSync(root).sort(),["active","wallets"]);
  (await claimProfile(wallet,"CLI")).close();
  const again=session(config,{},io);
  t.after(()=>again.close());
  assert.deepEqual((await again.run("wallet.list",{}) as {wallets:string[]}).wallets,["saved"]);
  await assert.rejects(again.run("wallet.switch",{name:"saved"}),{code:"WALLET_STORAGE_UNAVAILABLE"});
  assert.deepEqual(readdirSync(root).sort(),["active","wallets"]);
  rmSync(join(root,"active"),{recursive:true});
  assert.equal((await again.run("wallet.switch",{name:"saved"}) as {active:string}).active,"saved");
  const invalid=join(home,"not-a-directory");
  writeFileSync(invalid,"");
  process.env.ARKET_CLI_HOME=invalid;
  assert.throws(()=>session(config,{wallet:"saved"},io),{code:"WALLET_STORAGE_UNAVAILABLE"});
});
