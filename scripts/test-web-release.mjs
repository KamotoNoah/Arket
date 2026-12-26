import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {brotliDecompressSync,gunzipSync} from "node:zlib";
import {SeedIdentity} from "@arkade-os/sdk";
import {chromium,expect} from "@playwright/test";

async function localEntry(){
  try{return await readFile("web/dist/index.html");}
  catch(error){if(error.code!=="ENOENT")throw error;}
}

async function checkAssets(root,network){
  const files=await readdir(root,{recursive:true});
  for(const name of ["index.html","admin.html","exit-verify.wasm","wasm_exec.js"])
    assert.ok(files.includes(name),`Missing release asset ${name}`);
  assert.ok(!files.includes("trade-lab.html"));
  assert.match(await readFile(join(root,"index.html"),"utf8"),/rel="manifest" href="\/manifest\.json"/);
  assert.doesNotMatch(await readFile(join(root,"admin.html"),"utf8"),/rel="manifest"/);
  const manifest=JSON.parse(await readFile(join(root,"manifest.json"),"utf8"));
  assert.equal(manifest.name,network==="mainnet"?"Arket":"Arket Mutinynet");
  assert.equal(manifest.short_name,network==="mainnet"?"Arket":"Arket Test");
  for(const {src} of manifest.icons)assert.ok(files.includes(src.slice(1)),`Missing install icon ${src}`);
  for(const extension of [".br",".gz"]){
    const decode=extension===".br"?brotliDecompressSync:gunzipSync;
    const compressed=files.filter(name=>name.endsWith(extension));
    for(const kind of [".js",".css",".wasm",".svg"])
      assert.ok(compressed.some(name=>name.endsWith(kind+extension)),`No ${kind} assets with ${extension} compression`);
    for(const name of compressed){
      const bytes=await readFile(join(root,name));
      const original=await readFile(join(root,name.slice(0,-extension.length)));
      assert.ok(bytes.length<original.length,`Unnecessary compressed asset: ${name}`);
      assert.ok(decode(bytes).equals(original),`Stale compressed asset: ${name}`);
    }
  }
}

// The packaged worker fetches and validates its own descriptor when asked
// for public configuration. Intercept its WebSocket dials before any I/O.
async function checkWorkerRelays(page,expected){
  await page.getByRole("button",{name:"Create wallet",exact:true}).click();
  await page.getByRole("group",{name:"Recovery phrase",exact:true}).waitFor();
  const [worker]=page.workers();
  await worker.evaluate(()=>{
    self.dials=new Set();
    self.WebSocket=new Proxy(WebSocket,{construct(_,[url]){
      self.dials.add(url);
      throw new Error("Test intercepted relay dial.");
    }});
    self.dispatchEvent(new MessageEvent("message",{data:{
      id:"release-probe",command:{method:"service",operation:"configuration",payload:{}},
    }}));
  });
  await expect.poll(()=>worker.evaluate(()=>[...self.dials].sort())).toEqual([...expected].sort());
}

const initialEntry=await localEntry();
const testOnions=[
  "http://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion",
  "http://aibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibejsqd.onion",
];
const profiles=process.env.ARKET_RELEASE_PROFILES?JSON.parse(process.env.ARKET_RELEASE_PROFILES):{
  // A noncanonical key must never override the browser origin in Go.
  mutinynet:{origin:"https://mutinynet.market.example",onionOrigin:testOnions[0],Origin:"https://unused.example",network:"mutinynet",coordinator:"arket-local-v1",service:"34".repeat(32)},
  mainnet:{origin:"https://market.example",onionOrigin:testOnions[1],network:"mainnet",coordinator:"arket-mainnet-v1",service:"12".repeat(32)},
};
const proxyPreview={network:"mutinynet",coordinator:"arket-local-v1",service:profiles.mutinynet.service};
const dir=await mkdtemp(join(tmpdir(),"arket-web-release-"));
const webDirs={};
let browser;
try{
  for(const name of ["mutinynet","mainnet"]){
    const profile=profiles[name];
    assert.equal(profile.network,name);
    const env={...process.env,ARKET_WEB_RELEASE:JSON.stringify(profile)};
    delete env.ARKET_WEB_PROXY_PREVIEW;
    execFileSync("bash",["scripts/package.sh"],{env,stdio:"inherit"});
    const version=JSON.parse(await readFile("package.json","utf8")).version;
    const target=execFileSync("go",["env","GOOS","GOARCH"],{encoding:"utf8"}).trim().split(/\s+/).join("-");
    const archive=`arket-${version}-${target}-${name}`;
    execFileSync("sha256sum",["--check",archive+".tar.gz.sha256"],{cwd:".local"});
    execFileSync("tar",["-xzf",join(process.cwd(),".local",archive+".tar.gz"),"-C",dir]);
    const origins=profile.onionOrigin?profile.origin+","+profile.onionOrigin:profile.origin;
    const identity=["-origin",origins,"-service-pubkey",profile.service];
    assert.equal(execFileSync(join(dir,archive,"arket"),["-release-profile",...identity],{encoding:"utf8"}).trim(),name+" "+profile.coordinator);
    const descriptor=isMainnet=>SeedIdentity.fromSeed(crypto.getRandomValues(new Uint8Array(64)),{isMainnet}).descriptor;
    const indexed=["-release-profile",...identity,"-treasury-descriptor"];
    assert.equal(execFileSync(join(dir,archive,"arket"),[...indexed,descriptor(name==="mainnet")],{encoding:"utf8"}).trim(),name+" "+profile.coordinator);
    assert.throws(()=>execFileSync(join(dir,archive,"arket"),[...indexed,descriptor(name!=="mainnet")],{stdio:"pipe"}));
    const wrongOnion=testOnions.find(url=>url!==profile.onionOrigin);
    for(const origin of [profile.origin+","+wrongOnion,...(profile.onionOrigin?[profile.origin]:[])])
      assert.throws(()=>execFileSync(join(dir,archive,"arket"),["-release-profile","-origin",origin],{stdio:"pipe"}));
    for(const mismatch of [["-origin",name==="mainnet"?profiles.mutinynet.origin:profiles.mainnet.origin],["-service-pubkey","00".repeat(32)],["-fixture"]]){
      assert.throws(()=>execFileSync(join(dir,archive,"arket"),["-release-profile",...mismatch],{stdio:"pipe"}));
    }
    webDirs[name]=join(dir,archive,"web");
    await checkAssets(webDirs[name],name);
    assert.deepEqual(await localEntry(),initialEntry,"Release package overwrote the local preview");
    assert.throws(()=>execFileSync(join(dir,archive,"arket"),["-trade-lab"],{stdio:"pipe",timeout:3000}),/Trade Lab runs separately/);
  }
  const previewDir=join(dir,"proxy-preview");
  execFileSync("node_modules/.bin/vite",["build","--config","web/vite.config.ts","--outDir",previewDir],{
    env:{...process.env,ARKET_WEB_RELEASE:undefined,ARKET_WEB_PROXY_PREVIEW:JSON.stringify(proxyPreview)},stdio:"pipe",
  });
  // Only the intercepted fixture onions stand in for Tor Browser secure
  // contexts. Chromium's headless shell does not implement this switch.
  browser=await chromium.launch({executablePath:process.env.ARKET_CHROMIUM,channel:"chromium",
    args:["--unsafely-treat-insecure-origin-as-secure="+testOnions.join(",")]});
  for(const [name,release] of Object.entries(profiles)){
    const other=name==="mainnet"?profiles.mutinynet:profiles.mainnet;
    const direct="wss://relay.example/relay";
    const publicOnly=["wss://second.example/relay","wss://third.example/relay"];
    const onion=release.onionOrigin&&release.onionOrigin.replace(/^http:/,"ws:")+"/relay";
    const scenarios=["foreign descriptor","wrong network","offline","wrong key","wrong coordinator","missing coordinator","redirect","invalid relay","duplicate route","invalid JSON","missing wallet script","valid"];
    const wrongOnion=testOnions.find(url=>url!==release.onionOrigin);
    const sites=[[other.origin,["wrong origin"]],[wrongOnion,["wrong origin"]],[release.origin,scenarios]];
    if(onion){
      sites.push([release.origin,["invalid twin","valid twins"]],
        [release.onionOrigin,["wrong network","wrong key","wrong coordinator","redirect","invalid twin","missing twin","valid twins"]]);
    }
    for(const [origin,cases] of sites)for(const scenario of cases){
      const page=await browser.newPage();
      let descriptors=0,workers=0;
      page.on("worker",()=>workers++);
      await page.addInitScript(()=>{
        window.vaultReads=0;
        const open=IDBFactory.prototype.open;
        IDBFactory.prototype.open=function(...args){window.vaultReads++;return open.apply(this,args);};
      });
      await page.route("**/*",async route=>{
        const url=new URL(route.request().url());
        if(url.origin!==origin)return route.abort();
        if(url.pathname==="/service.json"){
          descriptors++;
          if(scenario==="offline")return route.abort();
          if(scenario==="invalid JSON")return route.fulfill({body:"<p>Offline</p>"});
          if(scenario==="valid"&&descriptors===1){
            await page.getByRole("status").filter({hasText:"Checking the coordinator"}).waitFor({timeout:3000});
            assert.equal(workers,0);
            assert.equal(await page.evaluate(()=>window.vaultReads),0);
          }
          if(scenario==="redirect")return route.fulfill({status:302,headers:{location:"/other.json"}});
          const {network,coordinator,service}=scenario==="foreign descriptor"?other:release;
          const descriptor={network,coordinator,service,relays:["/relay"]};
          if(origin===release.onionOrigin||scenario==="invalid twin"||scenario==="valid twins"){
            descriptor.relays=[direct,...publicOnly];
            if(scenario!=="missing twin")descriptor.onionRelays=[scenario==="invalid twin"?"ws://relay.example/relay":onion];
          }
          if(scenario==="invalid relay")descriptor.relays=["wss://"];
          if(scenario==="duplicate route")descriptor.relays.push(origin.replace(/^https:/,"wss:")+"/relay");
          if(scenario==="wrong network")descriptor.network=other.network;
          if(scenario==="wrong key")descriptor.service=other.service;
          if(scenario==="wrong coordinator")descriptor.coordinator=other.coordinator;
          if(scenario==="missing coordinator")delete descriptor.coordinator;
          return route.fulfill({json:descriptor});
        }
        if(scenario==="missing wallet script"&&url.pathname.startsWith("/assets/start-"))return route.abort();
        try{
          await route.fulfill({path:join(webDirs[name],url.pathname==="/"? "index.html":url.pathname)});
        }catch{await route.abort();}
      });
      try{
        await page.goto(origin);
        if(scenario==="valid"||scenario==="valid twins"){
          await page.getByRole("button",{name:"Restore wallet",exact:true}).waitFor();
          if(scenario==="valid twins"&&(origin===release.origin||testOnions.includes(origin))){
            assert.equal(workers,0);
            await checkWorkerRelays(page,[origin===release.origin?direct:onion,...publicOnly]);
            assert.equal(descriptors,2);
          }
        }else{
          await page.getByRole("heading",{name:"Wallet unavailable"}).waitFor();
          await page.getByRole("button",{name:"Retry",exact:true}).waitFor();
          assert.equal(workers,0);
          assert.equal(await page.evaluate(()=>window.vaultReads),0);
          assert.equal(descriptors,scenario==="wrong origin"?0:1);
        }
        console.log(name,origin.startsWith("http:")?"onion":"web",scenario,"passed");
      }finally{await page.close();}
    }
  }
  for(const [origin,service,opens,reads] of [
    ["https://first.proxy.example",proxyPreview.service,true],
    ["https://second.proxy.example",proxyPreview.service,true],
    ["https://first.proxy.example",profiles.mainnet.service,false,1],
    ["http://first.proxy.example",proxyPreview.service,false,0],
    [testOnions[0],proxyPreview.service,false,0],
    ["http://127.0.0.1:8195",proxyPreview.service,true],
    ["http://localhost:8195",profiles.mainnet.service,false,1],
    ["http://[::1]:8195",proxyPreview.service,true],
  ]){
    const page=await browser.newPage();
    let descriptors=0;
    await page.route("**/*",async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname==="/service.json"){
        descriptors++;
        return route.fulfill({json:{...proxyPreview,service,relays:["/relay"]}});
      }
      return route.fulfill({path:join(previewDir,url.pathname==="/"?"index.html":url.pathname)});
    });
    try{
      await page.goto(origin);
      if(opens)await page.getByRole("button",{name:"Restore wallet",exact:true}).waitFor();
      else await page.getByRole("heading",{name:"Wallet unavailable"}).waitFor();
      if(!opens)assert.equal(descriptors,reads);
      else assert.ok(descriptors>0);
      console.log("proxy preview",origin,opens?"opened":"blocked","as expected");
    }finally{await page.close();}
  }
}finally{await browser?.close();await rm(dir,{recursive:true,force:true});}
