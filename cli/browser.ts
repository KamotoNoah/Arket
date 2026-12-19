import type {BrowserContext,Page} from "@playwright/test";
import {existsSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {parseWebRelease} from "../web/src/release.ts";

export function deployment(){
  const release=process.env.ARKET_WEB_RELEASE===undefined?null:parseWebRelease(process.env.ARKET_WEB_RELEASE);
  const origin=release?.origin??process.env.ARKET_CLI_ORIGIN??"http://127.0.0.1:8195";
  if(!release&&(!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)||new URL(origin).origin!==origin))
    throw Error("Use a loopback development origin or supply ARKET_WEB_RELEASE.");
  return {release,origin,network:release?.network??"mutinynet",coordinator:release?.coordinator??"arket-local-v1"};
}
export type Deployment=ReturnType<typeof deployment>;
const base="/__arket_cli__/";
async function bundle(config:Deployment){
  const {build}=await import("esbuild");
  const result=await build({
    absWorkingDir:fileURLToPath(new URL("..",import.meta.url)),
    entryPoints:{app:"cli/bridge.ts",worker:"web/src/wallet/worker.ts"},
    outdir:"cli-build",format:"esm",platform:"browser",target:"es2023",bundle:true,splitting:true,
    write:false,logLevel:"silent",minify:true,
    define:{"import.meta.env":JSON.stringify({MODE:"terminal",PROD:true,DEV:false}),
      __ARKET_WEB_RELEASE__:JSON.stringify(config.release)},
  });
  return new Map(result.outputFiles.map(file=>[base+file.path.split("/").pop(),file.contents]));
}

export function browserFactory(config:Deployment){
  let scripts:ReturnType<typeof bundle>|undefined;
  return async function open(profile:string){
    const [assets,{chromium}]=await Promise.all([scripts??=bundle(config),import("@playwright/test")]);
    const executablePath=process.env.ARKET_CHROMIUM||
      (!existsSync(chromium.executablePath())&&existsSync("/usr/bin/chromium")?"/usr/bin/chromium":undefined);
    let context:BrowserContext;
    try{
      context=await chromium.launchPersistentContext(profile,{
        executablePath,chromiumSandbox:true,headless:true,serviceWorkers:"block",acceptDownloads:false,
      });
    }catch{
      throw Error("Cannot open the isolated Chromium profile. Close other sessions for this wallet or install Chromium with npx playwright install chromium.");
    }
    try{
      // Serve only the locally bundled entry, its worker and the existing verifier.
      // Block any other executable content, navigations and service workers.
      await context.route("**/*",route=>{
        const req=route.request(),url=new URL(req.url());
        if(url.origin===config.origin){
          if(url.pathname===base&&req.isNavigationRequest())return route.fulfill({
            contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><script type="module" src="./app.js"></script>',
            headers:{"Content-Security-Policy":"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src https: wss: http: ws:"},
          });
          const asset=assets.get(url.pathname===base+"worker.ts"?base+"worker.js":url.pathname);
          if(asset)return route.fulfill({body:Buffer.from(asset),contentType:"application/javascript"});
          if(["/wasm_exec.js","/exit-verify.wasm"].includes(url.pathname)){
            const path=fileURLToPath(new URL("../web/public"+url.pathname,import.meta.url));
            return existsSync(path)?route.fulfill({path}):route.abort();
          }
        }
        if(req.isNavigationRequest()||!["xhr","fetch","eventsource"].includes(req.resourceType()))return route.abort();
        return route.continue();
      });
      const page=context.pages()[0]??await context.newPage();
      // Chromium cannot classify a fulfilled document as loopback by IP.
      // Only the local development origin needs access to the local relay.
      if(!config.release)await context.grantPermissions(["local-network-access"],{origin:config.origin});
      await page.goto(config.origin+base);
      await page.waitForFunction(()=>window.arketReady?.(),undefined,{timeout:10000});
      return new BrowserWallet(context,page);
    }catch(error){
      await context.close();
      throw error;
    }
  };
}
export class BrowserWallet{
  constructor(readonly context:BrowserContext,private page:Page){}
  async call<T=unknown>(op:string,args:Record<string,string>={}):Promise<T>{
    const response=await this.page.evaluate(({op,args})=>window.arketTerminal(op,args),{op,args}).catch(()=>{
      throw Error("Wallet session interrupted. Check saved status before repeating an action.");
    });
    if(response.error)throw Error(response.error);
    return response.value as T;
  }
  async close(){
    try{await this.call("lock");}catch{/* A closed worker can no longer sign. */}
    await this.context.close();
  }
}
