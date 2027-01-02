import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {Writable} from "node:stream";
import {text} from "node:stream/consumers";
import {fileURLToPath} from "node:url";
import {tmpdir} from "node:os";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "../web/test/boarding-fixture";
import {session} from "./session.ts";

// Keep both ends of this payment inside the fixture. Reopen each wallet in a
// fresh browser to cover the same lifecycle as separate terminal commands.
test("MCP wallet permissions, exact approval and a retained Ark receipt after restart",{
  skip:!process.env.ARKET_TEST_DATABASE_URL,timeout:120_000,
},async t=>{
  const fixture=await boardingFixture();
  const config={origin:fixture.url,network:"mutinynet",coordinator:"arket-local-v1",release:null} as const;
  const home=mkdtempSync(join(tmpdir(),"arket-cli-payment-"));
  const previous=process.env.ARKET_CLI_HOME;
  process.env.ARKET_CLI_HOME=home;
  const pass=crypto.randomUUID();
  const io={password:async()=>pass,backup:async()=>{},phrase:async()=>assert.fail(),approve:async()=>assert.fail()};
  const setup=session(config,{},io);
  const sessions=[setup];
  t.after(async()=>{
    await Promise.all(sessions.map(s=>s.close()));
    await fixture.close();
    if(previous===undefined)delete process.env.ARKET_CLI_HOME;else process.env.ARKET_CLI_HOME=previous;
    rmSync(home,{recursive:true,force:true});
  });
  const create=async(name:string)=>{
    await setup.run("wallet.create",{name});
    return (await setup.run("receive",{}) as {address:string}).address;
  };
  const address=await create("recipient"),sender=await create("sender");
  await fixture.fundVirtual(ArkAddress.decode(sender).pkScript,100_000);
  await setup.close();
  const inputs={address,amount:"12000"};
  // Go through the executable with a private pipe, just as an agent launcher does.
  async function cli(args:string[],input=""){
    const env:NodeJS.ProcessEnv={...process.env,ARKET_CLI_ORIGIN:fixture.url};
    delete env.ARKET_WEB_RELEASE;
    const child=spawn(fileURLToPath(new URL("../arket-cli",import.meta.url)),
      [...args,"--wallet","sender","--password-fd","3"],{env,stdio:["pipe","pipe","pipe","pipe"]});
    const closed=once(child,"close");
    const credentials=child.stdio[3];
    assert.ok(credentials instanceof Writable);
    credentials.end(pass+"\n");
    child.stdin.end(input);
    const [stdout,stderr,[code]]=await Promise.all([text(child.stdout),text(child.stderr),closed]);
    assert.ok(!stdout.includes(pass)&&!stderr.includes(pass));
    assert.equal(code,0,stderr);
    return stdout.trim().split("\n").map(line=>JSON.parse(line));
  }
  const _meta={"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}};
  const messages=["arket_wallet_list","arket_wallet_status","arket_balance","arket_send"].map((name,id)=>JSON.stringify({
    id,jsonrpc:"2.0",method:"tools/call",params:{_meta,name,arguments:name==="arket_send"?inputs:{}}
  }));
  const [profiles,status,before,previewOnly]=await cli(["mcp"],messages.join("\n")+"\n");
  assert.deepEqual(profiles.result.structuredContent.wallets,["sender"]);
  assert.equal(status.result.structuredContent.status,"unlocked");
  assert.equal(status.result.structuredContent.connected,true);
  assert.equal(before.result.structuredContent.availableSats,"100000");
  const disabled=previewOnly.result.structuredContent;
  assert.equal(disabled.execution,"disabled");
  assert.ok(!("approval" in disabled));
  const agent=session(config,{wallet:"sender",mcp:true,allowActions:true},io);
  sessions.push(agent);
  const preview=async()=>await agent.run("send",inputs) as {approval:string};
  const first=await preview();
  assert.ok(first.approval);
  await assert.rejects(agent.run("send",{...inputs,amount:"14000",approval:first.approval}),/match/);
  assert.equal(fixture.calls.submitArk,0);
  const {approval}=await preview();
  const sent=await agent.run("send",{...inputs,approval}) as {id:string};
  assert.ok(sent.id);
  await assert.rejects(agent.run("send",{...inputs,approval}),/used/);
  const offer={role:"seller",currency:"USD",amount:"100",method:"ach"};
  const draft=await agent.run("offer.create",offer) as {approval:string};
  const {id}=await agent.run("offer.create",{...offer,approval:draft.approval}) as {id:string};
  const automatic=await agent.run("offer.publish",{id}) as {approval:string;review:{details:{autoPairLimitSats:string}}};
  assert.equal(automatic.review.details.autoPairLimitSats,"110000");
  await assert.rejects(agent.run("offer.publish",{id,automatic:"false",approval:automatic.approval}),/match/);
  const manual=await agent.run("offer.publish",{id,automatic:"false"}) as {approval:string;review:{details:object}};
  assert.equal("autoPairLimitSats" in manual.review.details,false);
  await assert.rejects(agent.run("offer.publish",{id,approval:manual.approval}),/match/);
  await agent.close();
  assert.equal(fixture.calls.submitArk,1);
  // Restart under the read-only MCP launcher with no action permission.
  const [alert]=await cli(["mcp"],JSON.stringify({
    jsonrpc:"2.0",id:1,method:"tools/call",params:{_meta,name:"arket_trade_wait",arguments:{id,after:"0"}},
  })+"\n");
  const latest=alert.result.structuredContent;
  assert.equal(latest.id,id);
  assert.equal(latest.changed,true);
  assert.equal(latest.state,"draft");
  assert.equal(latest.update.action,"draft");
  assert.equal(latest.role,"seller");
  assert.ok(!("approval" in latest));
  assert.equal(fixture.calls.submitArk,1);
  const [receipt]=await cli(["payment","--id",sent.id,"--json"]);
  assert.equal(receipt.id,sent.id);
  assert.equal(receipt.amount,"12000");
  assert.equal(receipt.observed,true);
  assert.equal(fixture.calls.submitArk,1);
  const recipient=session(config,{wallet:"recipient"},io);
  sessions.push(recipient);
  const balance=await recipient.run("balance",{}) as {availableSats:string};
  assert.equal(balance.availableSats,"12000");
  const page=await recipient.run("history",{}) as {items:{amount:number;txid:string}[]};
  assert.ok(page.items.some(r=>r.txid===sent.id&&r.amount===12000));
});
