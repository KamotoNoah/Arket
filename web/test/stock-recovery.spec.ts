import {expect} from "@playwright/test";
import {spawn} from "node:child_process";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "./module-test";

test("fresh browser repairs multipart recovery from a surviving stock relay",async({browser,moduleURL})=>{
  test.setTimeout(90_000);
  const dir=await mkdtemp(join(tmpdir(),"arket-stock-recovery-"));
  const stops:Array<()=>Promise<void>>=[];
  const routes:string[]=[];
  try{
    // The launcher releases its ephemeral port before strfry binds it. Wait
    // for each listener's EOSE before asking the OS for the next port.
    for(let index=0;index<3;index++){
      const ready=join(dir,"ready-"+index),label=`Stock recovery relay ${index+1}`;
      const child=spawn(process.execPath,["scripts/relay.mjs","--db",join(dir,"db-"+index),"--ready-file",ready],
        {stdio:["ignore","ignore","pipe"]});
      let diagnostic="",failure="";
      child.stderr.setEncoding("utf8").on("data",text=>{diagnostic=(diagnostic+text).slice(-2048);});
      child.once("error",error=>{failure=error.message;});
      child.once("close",(code,signal)=>{failure ||= `exited with ${signal??code}`;});
      stops.push(async()=>{
        if(failure)return;
        child.kill();
        await expect.poll(()=>failure,{timeout:5000,message:`${label} did not stop`}).not.toBe("");
      });
      let route="";
      await expect.poll(async()=>{
        if(failure)throw Error(`${label} ${failure} before readiness. ${diagnostic}`);
        try{route=await readFile(ready,"utf8");}
        catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
        return route;
      },{timeout:15000,message:`${label} did not become ready`}).toMatch(/^ws:/);
      routes.push(route);
    }
    const original=await browser.newPage();
    await original.goto(moduleURL);
    const saved=await original.evaluate(async routes=>{
      const {deriveKeys,newPhrase}=await import("/src/wallet/"+"keys.ts");
      const {RecoveryReplicas,recoveryBundle}=await import("/src/wallet/"+"recovery.ts");
      const phrase=newPhrase(),key=deriveKeys(phrase).recovery;
      const bytes=crypto.getRandomValues(new Uint8Array(60000));
      const text=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
      const bundle=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"exit:qualification",revision:1,parent:null,payload:{text}});
      const replicas=new RecoveryReplicas(routes.slice(0,2),key);
      try{await replicas.checkpoint(bundle.event,bundle.parts);return {phrase,id:bundle.event.id,parts:bundle.parts?.length};}
      finally{replicas.close();key.fill(0);}
    },routes);
    await original.close();
    expect(saved.parts).toBeGreaterThan(1);
    await stops[0]();
    const restored=await browser.newPage();
    try{
      await restored.goto(moduleURL);
      const id=await restored.evaluate(async({routes,phrase})=>{
        const {deriveKeys}=await import("/src/wallet/"+"keys.ts");
        const {RecoveryReplicas}=await import("/src/wallet/"+"recovery.ts");
        const key=deriveKeys(phrase).recovery,replicas=new RecoveryReplicas(routes.slice(1),key);
        try{return (await replicas.restore([],undefined,routes.slice(0,2))).get("exit:qualification")?.event.id;}
        finally{replicas.close();key.fill(0);}
      },{routes,phrase:saved.phrase});
      expect(id).toBe(saved.id);
    }finally{await restored.close();}
  }finally{
    await Promise.all(stops.map(stop=>stop()));
    await rm(dir,{recursive:true,force:true});
  }
});
