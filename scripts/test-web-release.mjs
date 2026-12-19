import assert from "node:assert/strict";
import {mkdtemp,readFile,rm,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {brotliDecompressSync,gunzipSync} from "node:zlib";
import {chromium} from "@playwright/test";

async function localEntry(){
  try{return await readFile("web/dist/index.html");}
  catch(error){if(error.code!=="ENOENT")throw error;}
}

async function checkAssets(root){
  const files=await readdir(root,{recursive:true});
  for(const name of ["index.html","admin.html","exit-verify.wasm","wasm_exec.js"])
    assert.ok(files.includes(name),`Missing release asset ${name}`);
  assert.ok(!files.includes("trade-lab.html"));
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

const initialEntry=await localEntry();
const profiles=process.env.ARKET_RELEASE_PROFILES?JSON.parse(process.env.ARKET_RELEASE_PROFILES):{
  // A noncanonical key must never override the browser origin in Go.
  mutinynet:{origin:"https://mutinynet.market.example",Origin:"https://unused.example",network:"mutinynet",coordinator:"arket-local-v1",service:"34".repeat(32)},
  mainnet:{origin:"https://market.example",network:"mainnet",coordinator:"arket-mainnet-v1",service:"12".repeat(32)},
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
    const identity=["-origin",profile.origin,"-service-pubkey",profile.service,"-treasury-descriptor",profile.treasuryDescriptor??""];
    assert.equal(execFileSync(join(dir,archive,"arket"),["-release-profile",...identity],{encoding:"utf8"}).trim(),name+" "+profile.coordinator);
    for(const mismatch of [["-origin",name==="mainnet"?profiles.mutinynet.origin:profiles.mainnet.origin],["-service-pubkey","00".repeat(32)],["-fixture"]]){
      assert.throws(()=>execFileSync(join(dir,archive,"arket"),["-release-profile",...mismatch],{stdio:"pipe"}));
    }
    webDirs[name]=join(dir,archive,"web");
    await checkAssets(webDirs[name]);
    assert.deepEqual(await localEntry(),initialEntry,"Release package overwrote the local preview");
    assert.throws(()=>execFileSync(join(dir,archive,"arket"),["-trade-lab"],{stdio:"pipe",timeout:3000}),/Trade Lab runs separately/);
  }
  const previewDir=join(dir,"proxy-preview");
  execFileSync("node_modules/.bin/vite",["build","--config","web/vite.config.ts","--outDir",previewDir],{
    env:{...process.env,ARKET_WEB_RELEASE:undefined,ARKET_WEB_PROXY_PREVIEW:JSON.stringify(proxyPreview)},stdio:"pipe",
  });
  browser=await chromium.launch({executablePath:process.env.ARKET_CHROMIUM});
  for(const [name,release] of Object.entries(profiles)){
    const other=name==="mainnet"?profiles.mutinynet:profiles.mainnet;
    for(const scenario of ["wrong origin","foreign descriptor","wrong network","offline","wrong key","wrong coordinator","missing coordinator","redirect","invalid relay","duplicate route","invalid JSON","missing wallet script","valid"]){
      const page=await browser.newPage();
      let descriptors=0,workers=0;
      page.on("worker",()=>workers++);
      await page.addInitScript(()=>{
        window.vaultReads=0;
        const open=IDBFactory.prototype.open;
        IDBFactory.prototype.open=function(...args){window.vaultReads++;return open.apply(this,args);};
      });
      const origin=scenario==="wrong origin"?other.origin:release.origin;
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
          const descriptor={...(scenario==="foreign descriptor"?other:release),relays:["/relay"]};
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
        if(scenario==="valid"){
          await page.getByRole("button",{name:"Restore wallet",exact:true}).waitFor();
        }else{
          await page.getByRole("heading",{name:"Wallet unavailable"}).waitFor();
          await page.getByRole("button",{name:"Retry",exact:true}).waitFor();
          assert.equal(workers,0);
          assert.equal(await page.evaluate(()=>window.vaultReads),0);
          assert.equal(descriptors,scenario==="wrong origin"?0:1);
        }
        console.log(name,scenario,"passed");
      }finally{await page.close();}
    }
  }
  for(const [origin,service,opens,reads] of [
    ["https://first.proxy.example",proxyPreview.service,true],
    ["https://second.proxy.example",proxyPreview.service,true],
    ["https://first.proxy.example",profiles.mainnet.service,false,1],
    ["http://first.proxy.example",proxyPreview.service,false,0],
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
