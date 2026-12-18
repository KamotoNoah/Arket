import {test,expect} from "@playwright/test";
import {createWallet,unlockWallet} from "./helpers";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {createHash} from "node:crypto";
import {createServer} from "node:net";
import {request as httpRequest} from "node:http";
import {resolve} from "node:path";
import {tmpdir} from "node:os";
import {once} from "node:events";
import {navigate,openDisclosure,openSettingsSection,walletIdle} from "../../scripts/live-browser";

test("keyboard navigation restores route scroll and retains recovery configuration",async({page})=>{
 await page.goto("/");
 const skip=page.getByRole("link",{name:"Skip to content",exact:true});
 await expect(skip).toBeAttached();
 await page.keyboard.press("Tab");
 await expect(skip).toBeFocused();
 await page.keyboard.press("Enter");await expect(page.getByRole("main")).toBeFocused();
 await createWallet(page);
 await navigate(page,"Activity");
 await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
 const activityProgress=page.getByText("Updating wallet activity…",{exact:true});
 await expect(activityProgress).toBeAttached();
 await walletIdle(page,1000);
 await expect(activityProgress).toBeHidden();
 await navigate(page,"Settings");
 await openDisclosure(page,"Advanced recovery service addresses");
 const relay=page.getByLabel("Backup service address 1",{exact:true});
 await relay.focus();await relay.fill("wss://draft.example");
 await openSettingsSection(page,"advanced");
 await page.evaluate(()=>window.scrollTo(0,400));const scroll=await page.evaluate(()=>window.scrollY);
 expect(scroll).toBeGreaterThan(0);
 await navigate(page,"Market");await expect(page.getByRole("main",{name:"Market",exact:true})).toBeFocused();
 await navigate(page,"Settings");await expect(page.getByRole("main",{name:"Settings",exact:true})).toBeFocused();
 await expect(page.getByRole("navigation",{name:"Settings sections"}).getByRole("button",{name:"Wallet settings",exact:true})).toBeVisible();
 expect(await page.evaluate(()=>window.scrollY)).toBe(0);
 await openSettingsSection(page,"recovery");await expect(relay).toHaveValue("wss://draft.example");
});

test("320px wallet configuration fits and explains invalid replicas beside the form",async({page})=>{
 await page.setViewportSize({width:320,height:740});await page.goto("/");await createWallet(page);
 await navigate(page,"Settings");
 const form=page.getByRole("region",{name:"Trade & payment backups",exact:true});
 await openDisclosure(page,"Advanced recovery service addresses");
    await form.getByLabel("Backup service address 1",{exact:true}).fill("file:///unavailable");
 await form.getByLabel("Backup service address 2",{exact:true}).fill("file:///another");
 await form.getByRole("button",{name:"Check recovery backups",exact:true}).click();
 await expect(form.getByRole("alert")).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
 const lockFits=await page.getByRole("button",{name:"Lock wallet",exact:true}).evaluate(button=>{
  const {left,right}=button.getBoundingClientRect();
  return left>=0&&right<=window.innerWidth;
 });
 expect(lockFits).toBe(true);
 await expect(form.getByLabel("Backup service address 1",{exact:true})).toHaveValue("file:///unavailable");
});

test("the packaged normal build opens from another directory with a matching local origin",async({browser})=>{
 const run=promisify(execFile),target=JSON.parse((await run("go",["env","-json","GOOS","GOARCH"])).stdout);
 const version=JSON.parse(await readFile(new URL("../../package.json",import.meta.url),"utf8")).version;
 const name=`arket-${version}-${target.GOOS}-${target.GOARCH}`,archive=resolve(`.local/${name}.tar.gz`);
 const digest=(await readFile(archive+".sha256","utf8")).split(/\s/)[0];
 expect(createHash("sha256").update(await readFile(archive)).digest("hex")).toBe(digest);
 const {stdout:listing}=await run("tar",["-tzf",archive]);
 const paths=listing.trim().split("\n").map(path=>path.slice(name.length+1));
 expect(paths).toContain("web/licenses/arkade-typescript.txt");
 expect(paths.filter(path=>path.startsWith("relay/")||["bin/strfry","bin/relay-policy"].includes(path))).toEqual([]);
 const directory=await mkdtemp(resolve(tmpdir(),"arket-package-browser-")),socket=createServer();
 await new Promise<void>(done=>socket.listen(0,"127.0.0.1",done));
 const port=(socket.address() as {port:number}).port;
 await new Promise<void>((done,reject)=>socket.close(error=>error?reject(error):done()));
 const context=await browser.newContext();let child:ReturnType<typeof spawn>|undefined;
 try{
  await run("tar",["-xzf",archive,"-C",directory]);
  const url=`http://127.0.0.1:${port}`;
  child=spawn(resolve(directory,name,"arket"),["-addr",`127.0.0.1:${port}`,"-fixture"],{
   cwd:directory,env:{...process.env,ARKET_DATABASE_URL:process.env.ARKET_TEST_DATABASE_URL},stdio:["ignore","ignore","pipe"],
  });
  await test.step("Packaged coordinator starts",()=>new Promise<void>((done,reject)=>{
   child!.once("error",reject);child!.once("exit",()=>reject(new Error("Packaged coordinator exited before startup.")));
   child!.stderr!.on("data",value=>{if(String(value).includes("Arket coordinator listening"))done();});
  }),{timeout:10000});
  // The current contract accepts any well-formed serving Host (deployments
  // may sit behind any name or TLS proxy) but rejects malformed authorities,
  // and every API call must still match the browser's own origin. Exactly
  // what a foreign web page's browser presents — an unrecognised Origin, or
  // a cross-site fetch-metadata marker with the app's own Origin — is
  // refused. A browser request stack strips these protected headers, so a
  // raw client presents them the way the browser would. Same-origin browser
  // use is exercised below by the real UI.
  const hostile=(path:string,headers:Record<string,string>)=>new Promise<{status:number;body:string}>((done,reject)=>{
    const req=httpRequest({host:"127.0.0.1",port,path,headers},response=>{
      let body="";response.on("data",chunk=>body+=chunk);
      response.on("end",()=>done({status:response.statusCode??0,body}));
    });
    req.on("error",reject);req.end();
  });
  for(const path of ["/","/api/wallet"]){
    const rejected=await hostile(path,{Host:"127.0.0.1:99999"});
    expect(rejected.status).toBe(403);
    expect(JSON.parse(rejected.body).code).toBe("host");
  }
  const foreignOrigin=await hostile("/api/wallet",{Host:`127.0.0.1:${port}`,Origin:"https://evil.example"});
  expect(foreignOrigin.status).toBe(403);
  expect(JSON.parse(foreignOrigin.body).code).toBe("origin");
  const crossSite=await hostile("/api/wallet",{Host:`127.0.0.1:${port}`,Origin:url,"Sec-Fetch-Site":"cross-site"});
  expect(crossSite.status).toBe(403);
  expect(JSON.parse(crossSite.body).code).toBe("origin");
  const relayRoutes=process.env.ARKET_SERVICE_RELAYS?.split(",");
  expect(relayRoutes?.length).toBeGreaterThan(0);
  const bootstrap=await context.request.get(url+"/service.json");
  expect(bootstrap.ok()).toBe(true);
  expect(await bootstrap.json()).toMatchObject({network:"mutinynet",coordinator:"arket-local-v1",relays:relayRoutes});
  const external:string[]=[];await context.route("https://**",route=>{external.push(route.request().url());return route.abort();});
  const page=await context.newPage();await page.goto(url);await createWallet(page);
  await navigate(page,"Market");
  await expect(page.locator("[data-application][data-coordinator-connected=true]")).toBeVisible();
  await expect(page.getByRole("button",{name:"Review unilateral exit",exact:true})).toHaveCount(0);
  await page.reload();await unlockWallet(page);await navigate(page,"Home");
  await expect(page.getByRole("region",{name:"Ark wallet",exact:true})).toBeVisible();
  expect(external).toEqual([]);
 }finally{
  await context.close();
  if(child&&child.exitCode===null){const ended=once(child,"exit");child.kill("SIGTERM");await ended;}
  await rm(directory,{recursive:true,force:true});
 }
});

test("native form submission cannot navigate or transmit wallet fields",async({page})=>{
 await page.goto("/");
 const attempts:string[]=[];
 await page.route("**/blocked-form-probe",route=>{attempts.push(route.request().url());return route.fulfill({body:"Unexpected form navigation"});});
 const before=page.url();
 const directive=await page.evaluate(()=>new Promise<string>(resolve=>{
   document.addEventListener("securitypolicyviolation",event=>{
     if(event.effectiveDirective==="form-action")resolve(event.effectiveDirective);
   });
   // Synthetic data only. Exercise the browser's native submission boundary,
   // bypassing React's preventDefault; legitimate forms use worker commands.
   const frame=document.createElement("iframe");frame.name="blocked-form-target";frame.hidden=true;document.body.append(frame);
   const form=document.createElement("form");form.action="/blocked-form-probe";form.method="POST";form.target=frame.name;
   const input=document.createElement("input");input.name="fixture";input.value="not-wallet-data";
   form.append(input);document.body.append(form);form.submit();form.remove();
 }));
 expect(directive).toBe("form-action");expect(attempts).toEqual([]);expect(page.url()).toBe(before);
 await createWallet(page);await page.reload();await unlockWallet(page);await navigate(page,"Home");
 await expect(page.getByRole("region",{name:"Ark wallet",exact:true})).toBeVisible();
});
