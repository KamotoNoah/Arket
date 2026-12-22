import assert from "node:assert/strict";
import {hash} from "node:crypto";
import {once} from "node:events";
import {mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,type TestContext} from "node:test";
import {parseWebRelease} from "../web/src/release.ts";
import {session} from "./session.ts";

function isolatedHome(t:TestContext){
  const home=mkdtempSync(join(tmpdir(),"arket-public-"));
  const settings={ARKET_CLI_HOME:home,ARKET_CHROMIUM:join(home,"absent-chromium")};
  for(const [key,value] of Object.entries(settings)){
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return home;
}
const local=(origin:string)=>({release:null,origin,network:"mutinynet",coordinator:"arket-local-v1"} as const);

test("public reads fail independently, retry discovery and enforce the release origin",async t=>{
  const home=isolatedHome(t),requests:string[]=[];
  const server=createServer((req,res)=>{
    requests.push(req.url!);
    if(requests.length>1)res.end(JSON.stringify({relays:[]}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  const address=server.address();
  assert.ok(address&&typeof address==="object");
  const config=local("http://127.0.0.1:"+address.port);
  const release=parseWebRelease(JSON.stringify({...config,origin:"https://127.0.0.1:"+address.port,service:"a".repeat(64)}));
  const dev=session(config,{}),pinned=session({...config,release},{});
  try{
    // Invalid arguments must fail without waiting for discovery.
    const discovery=once(server,"request");
    await Promise.all([
      assert.rejects(dev.run("book",{}),/service connection is unavailable/),
      discovery.then(async([,res])=>{
        try{await assert.rejects(dev.run("book",{role:"invalid"}),/Choose buyer or seller/);}
        finally{res.writeHead(503).end();}
      }),
    ]);
    await assert.rejects(pinned.run("offer.show",{id:"offer"}),/different site/);
    await assert.rejects(dev.run("book",{}),/No coordinator relay/);
    assert.deepEqual(requests,["/service.json","/service.json"]);
    assert.deepEqual(readdirSync(home),[]);
  }finally{await Promise.all([dev.close(),pinned.close()]);}
});

test("public browsing reuses anonymous access with a selected wallet and no Chromium",{
  skip:!process.env.ARKET_TEST_DATABASE_URL,timeout:30_000,
},async t=>{
  const home=isolatedHome(t);
  const {boardingFixture}=await import("../web/test/boarding-fixture.ts");
  const fixture=await boardingFixture();
  t.after(()=>fixture.close());
  const config=local(fixture.url);
  // A marker is enough to select a profile. There is no vault to open.
  const scope=config.network+"-"+hash("sha256",JSON.stringify(config)).slice(0,20);
  const profile=join(home,scope,"wallets","private");
  mkdirSync(profile,{recursive:true});
  writeFileSync(join(profile,"ready"),hash("sha256","fixture"));
  const app=session(config,{wallet:"private"});
  try{
    const {methods}=await app.run("market.policy",{currency:"USD"}) as {methods:string[]};
    assert.ok(methods.includes("ach"));
    const authentications=()=>fixture.serviceCalls.filter(call=>call.operation==="authenticate").length;
    async function book(role:string){
      const {items}=await app.run("book",{role}) as {items:unknown[]};
      assert.ok(Array.isArray(items));
    }
    await Promise.all([book("buyer"),book("seller")]);
    await app.run("wallet.lock",{});
    await app.run("wallet.switch",{name:"private"});
    await assert.rejects(app.run("market.policy",{currency:"ZZZ"}),/Choose a currency/);
    await book("seller");
    assert.equal(authentications(),1);

    const expire=fixture.serviceHook(async(request,phase)=>{
      if(phase!=="request"||request.operation!=="snapshot")return;
      expire();
      await fixture.fulfillService(request,401,{code:"session_required",message:"Session expired."});
      return false;
    });
    await Promise.all([book("buyer"),book("seller")]);
    assert.equal(authentications(),2);
    assert.ok(fixture.serviceCalls.every(call=>["configuration","challenge","authenticate","snapshot"].includes(call.operation)));
    assert.deepEqual(readdirSync(profile),["ready"]);
  }finally{await app.close();}
});
