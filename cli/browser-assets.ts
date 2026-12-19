import {createHash,randomUUID} from "node:crypto";
import {mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {basename,dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import type {Deployment} from "./browser.ts";

const checkout=fileURLToPath(new URL("..",import.meta.url));
const entries={
  wallet:{app:"cli/bridge.ts",worker:"web/src/wallet/worker.ts"},
  public:{market:"cli/public-market.ts"},
};
type Target=keyof typeof entries;
type Bundle={inputs:string[];scripts:Record<string,string>;digest:string};

// The source archive has no Git metadata and extraction changes timestamps.
// Include the actual dependencies of each entry point, including the SDK.
function fingerprint(root:string,{inputs,scripts}:Omit<Bundle,"digest">){
  const hash=createHash("sha256");
  for(const [name,script] of Object.entries(scripts))hash.update(name).update("\0"+script.length+"\0").update(script);
  for(const path of inputs){
    if(path.split(/[\\/]/).includes(".."))throw Error("Invalid CLI build input.");
    const data=readFileSync(join(root,path));
    hash.update(path).update("\0"+data.length+"\0").update(data);
  }
  return hash.digest("hex");
}

function cached(root:string,path:string){
  try{
    const bundle:Bundle=JSON.parse(readFileSync(path,"utf8"));
    if(bundle.digest===fingerprint(root,bundle))return bundle.scripts;
  }catch{/* Missing, incomplete or stale builds are rebuilt from local source. */}
}

async function load(root:string,target:Target){
  const path=join(root,".local/cli",target+".json");
  const existing=cached(root,path);
  if(existing)return existing;
  const {build}=await import("esbuild");
  const result=await build({
    absWorkingDir:root,entryPoints:entries[target],splitting:target==="wallet",
    external:target==="public"?["node:worker_threads"]:[],
    outdir:"cli-build",format:"esm",platform:"browser",target:"es2023",bundle:true,
    write:false,logLevel:"silent",minify:true,metafile:true,preserveSymlinks:true,
    define:{"import.meta.env":JSON.stringify({MODE:"terminal",PROD:true,DEV:false})},
  });
  const scripts=Object.fromEntries(result.outputFiles.map(file=>[basename(file.path),file.text]));
  const inputs=["cli/browser-assets.ts","cli/tsconfig.json","web/tsconfig.json","package.json","package-lock.json",
    ...Object.keys(result.metafile.inputs).filter(name=>!name.startsWith("<"))];
  const digest=fingerprint(root,{inputs,scripts});
  // Publish the complete graph in one rename. Concurrent cold starts can
  // compile independently without ever mixing two generations of chunks.
  const tmp=path+"."+randomUUID();
  try{
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    writeFileSync(tmp,JSON.stringify({inputs,scripts,digest}),{mode:0o600,flag:"wx"});
    renameSync(tmp,path);
  }catch(error){
    try{rmSync(tmp,{force:true});}catch{/* Read-only installation. */}
    if(import.meta.main||!["EACCES","EROFS"].includes((error as NodeJS.ErrnoException).code??""))throw error;
  }
  return scripts;
}

// Bind the validated release in module scope before evaluating any code.
// Shared chunks, the worker and anonymous reads all get the same local pin.
// The reusable artifacts contain neither deployment settings nor wallet data.
function pin(release:Deployment["release"],script:string){
  return "const __ARKET_WEB_RELEASE__="+JSON.stringify(release)+";\n"+script;
}

export async function walletScripts(release:Deployment["release"],root=checkout){
  const scripts=await load(root,"wallet");
  return new Map(Object.entries(scripts).map(([name,script])=>[name,pin(release,script)]));
}

export async function publicBundle(config:Deployment,root=checkout){
  const scripts=await load(root,"public");
  return pin(config.release,scripts["market.js"]);
}

if(import.meta.main)await Promise.all([load(checkout,"wallet"),load(checkout,"public")]);
