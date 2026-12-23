import assert from "node:assert/strict";
import {cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {pathToFileURL} from "node:url";
import {test,type TestContext} from "node:test";
import {parseWebRelease} from "../web/src/release.ts";
import {publicBundle,walletScripts} from "./browser-assets.ts";

function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),"arket-cli-assets-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  function write(name:string,text:string){
    const path=join(root,name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,text);
    return path;
  }
  write("package.json",'{"type":"module"}');
  // Keep the real v3 checksum implementation inside the isolated build graph.
  cpSync(new URL("../node_modules/@noble/hashes",import.meta.url),join(root,"node_modules/@noble/hashes"),{recursive:true});
  for(const file of ["cli/tsconfig.json","web/tsconfig.json","package-lock.json"])write(file,"{}");
  for(const file of ["web/src/release.ts","web/src/relay-url.ts","web/src/treasury-pin.ts","cli/browser-assets.ts"])
    write(file,readFileSync(new URL("../"+file,import.meta.url),"utf8"));
  write("cli/bridge.ts",'export {webRelease} from "../web/src/release";');
  write("web/src/wallet/worker.ts",'export {webRelease} from "../release";');
  write("cli/public-market.ts",`export {webRelease} from "../web/src/release";
    export {parentPort} from "node:worker_threads";
    export {value} from "./value";`);
  write("cli/value.ts","export const value=1;");
  const output=(name:string)=>join(root,".local/cli/"+name+".json");
  return {root,write,output};
}
function deployment(service:string,onionOrigin?:string){
  const release=parseWebRelease(JSON.stringify({origin:"https://market.example",onionOrigin,service:service.repeat(64),
    coordinator:"fixture",network:"mainnet",treasuryDescriptor:"tr([12345678/86'/0'/0']xpub1234/0/*)"}));
  return {...release,release};
}

test("reusable scripts bind the selected release in the browser, worker and anonymous market",async t=>{
  const {root,write,output}=fixture(t);
  const onion="http://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion";
  for(const id of ["a","b",null]){
    const config=id?deployment(id,id==="b"?onion:undefined):{...deployment("a"),release:null};
    const assets=await walletScripts(config.release,root);
    assets.set("market.js",await publicBundle(config,root));
    for(const [name,script] of assets)write(id+"/"+name,script);
    for(const name of ["app.js","worker.js","market.js"]){
      const module=await import(pathToFileURL(join(root,id+"/"+name)).href);
      assert.deepEqual(module.webRelease,config.release);
    }
    if(id)for(const name of ["wallet","public"]){
      const reusable=readFileSync(output(name),"utf8");
      assert.ok(!reusable.includes(config.service));
      assert.ok(!reusable.includes(onion));
    }
  }
});

test("concurrent builds publish complete scripts and only stale graphs rebuild",async t=>{
  const {root,write,output}=fixture(t);
  const read=()=>publicBundle(deployment("a"),root);
  const [first,second]=await Promise.all([read(),read(),walletScripts(null,root)]);
  assert.equal(first,second);
  const saved=statSync(output("public")).ino;
  assert.equal(await read(),first);
  assert.equal(statSync(output("public")).ino,saved);
  const wallet=statSync(output("wallet")).ino;
  write("cli/value.ts","export const value=2;");
  const revised=await read();
  assert.notEqual(revised,first);
  await walletScripts(null,root);
  assert.equal(statSync(output("wallet")).ino,wallet);
  const path=output("public");
  const broken=JSON.parse(readFileSync(path,"utf8"));
  broken.scripts["market.js"]="incomplete";
  writeFileSync(path,JSON.stringify(broken));
  assert.equal(await read(),revised);
});
