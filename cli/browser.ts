import type {BrowserContext,Page} from "@playwright/test";
import {existsSync} from "node:fs";
import {enableCompileCache} from "node:module";
import {fileURLToPath} from "node:url";
import {parseWebRelease} from "../web/src/release.ts";
import {CommandError} from "./errors.ts";
import {claimProfile,profileBusy,profileStorageError,type ProfileOwner} from "./profile.ts";

export function deployment(){
  let release:ReturnType<typeof parseWebRelease>|null=null;
  if(process.env.ARKET_WEB_RELEASE!==undefined){
    try{release=parseWebRelease(process.env.ARKET_WEB_RELEASE);}
    catch{throw new CommandError("INVALID_ARGUMENT","Invalid ARKET_WEB_RELEASE. Check the origin, network, coordinator, service key and treasury descriptor.");}
  }
  const origin=release?.origin??process.env.ARKET_CLI_ORIGIN??"http://127.0.0.1:8195";
  if(!release&&(!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)||URL.parse(origin)?.origin!==origin))
    throw new CommandError("INVALID_ARGUMENT","Use a loopback development origin or supply ARKET_WEB_RELEASE.");
  return {release,origin,network:release?.network??"mutinynet",coordinator:release?.coordinator??"arket-local-v1"};
}
export type Deployment=ReturnType<typeof deployment>;
const base="/__arket_cli__/";
function launchError(profile:string,cause:unknown){
  // Playwright diagnostics include environment-specific paths and command lines.
  const reason=cause instanceof Error?cause.message:"";
  if(/ProcessSingleton|profile is already in use|Opening in existing browser session/i.test(reason))
    return profileBusy(profile);
  if(/ENOSPC|no space left on device|disk quota exceeded/i.test(reason))
    return new CommandError("STORAGE_FULL","Insufficient disk space to start the wallet. Free up space and retry.");
  if(/Executable doesn't exist|spawn .*ENOENT/i.test(reason))
    return new CommandError("BROWSER_UNAVAILABLE","Chromium was not found. Check ARKET_CHROMIUM or run npx playwright install chromium.");
  if(/Chromium sandboxing failed|No usable sandbox/i.test(reason))
    return new CommandError("BROWSER_UNAVAILABLE","Chromium could not start its sandbox. Check the system sandbox configuration.");
  return new CommandError("BROWSER_UNAVAILABLE","Could not start Chromium for the wallet. Check the Chromium installation and profile permissions.");
}

export function browserFactory(config:Deployment,owner:ProfileOwner="CLI"){
  let scripts:Promise<Map<string,string>>|undefined;
  return async function open(profile:string){
    // An empty path asks Playwright for a fresh temporary profile.
    const lock=profile?await claimProfile(profile,owner):undefined;
    try{
      const wallet=await launch(profile);
      wallet.context.once("close",()=>lock?.close());
      return wallet;
    }catch(error){
      lock?.close();
      throw error;
    }
  };
  async function launch(profile:string){
    // Let Node reuse Playwright bytecode across CLI processes when the
    // installation is writable. Wallet scripts are still checked on load.
    enableCompileCache(fileURLToPath(new URL("../.local/node-compile-cache",import.meta.url)));
    const {chromium}=await import("@playwright/test");
    const executablePath=process.env.ARKET_CHROMIUM||
      (!existsSync(chromium.executablePath())&&existsSync("/usr/bin/chromium")?"/usr/bin/chromium":undefined);
    // A cold build and browser launch can overlap. Always collect the
    // context so a failed build never leaves the profile locked.
    const [launch,bundle]=await Promise.allSettled([
      chromium.launchPersistentContext(profile,{
        executablePath,chromiumSandbox:true,headless:true,serviceWorkers:"block",acceptDownloads:false,
      }),
      scripts??=import("./browser-assets.ts").then(({walletScripts})=>walletScripts(config.release)),
    ]);
    if(bundle.status==="rejected")scripts=undefined;
    if(launch.status==="rejected")throw launchError(profile,launch.reason);
    const context=launch.value;
    try{
      if(bundle.status==="rejected")throw bundle.reason;
      const assets=bundle.value;
      // Serve only the locally bundled entry, its worker and the existing verifier.
      // Block any other executable content, navigations and service workers.
      await context.route("**/*",route=>{
        const req=route.request(),url=new URL(req.url());
        if(url.origin===config.origin){
          if(url.pathname===base&&req.isNavigationRequest())return route.fulfill({
            contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><script type="module" src="./app.js"></script>',
            headers:{"Content-Security-Policy":"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src https: wss: http: ws:"},
          });
          if(url.pathname.startsWith(base)){
            const name=url.pathname.slice(base.length);
            const asset=assets.get(name==="worker.ts"?"worker.js":name);
            if(asset)return route.fulfill({body:asset,contentType:"application/javascript"});
          }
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
      return new BrowserWallet(context,page,profile);
    }catch(error){
      await context.close();
      throw error;
    }
  }
}
export class BrowserWallet{
  constructor(readonly context:BrowserContext,private page:Page,private profile:string){}
  async call<T=unknown>(op:string,args:Record<string,string>={}):Promise<T>{
    const response=await this.page.evaluate(({op,args})=>window.arketTerminal(op,args),{op,args}).catch(()=>{
      throw new CommandError("SESSION_INTERRUPTED","Wallet session interrupted. Check saved status before repeating an action.");
    });
    if(response.error==="Browser storage is unavailable.")throw profileStorageError(this.profile);
    if(response.error)throw new CommandError(response.code??"COMMAND_FAILED",response.error);
    return response.value as T;
  }
  async close(){
    try{await this.call("lock");}catch{/* A closed worker can no longer sign. */}
    await this.context.close();
  }
}
