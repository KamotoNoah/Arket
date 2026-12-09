import {expect,test} from "@playwright/test";
import {spawn} from "node:child_process";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "vite";

test("fresh browser repairs multipart recovery from a surviving stock relay",async({browser})=>{
  test.setTimeout(90_000);
  const dir=await mkdtemp(join(tmpdir(),"arket-stock-recovery-"));
  const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
  const processes=Array.from({length:3},(_,index)=>{
    const ready=join(dir,"ready-"+index);
    const child=spawn(process.execPath,["scripts/relay.mjs","--db",join(dir,"db-"+index),"--ready-file",ready],{stdio:"ignore"});
    const exited=new Promise(resolve=>child.once("exit",resolve));
    return {child,ready,exited};
  });
  try{
    await server.listen();
    const address=server.httpServer!.address();
    if(!address||typeof address==="string")throw Error("Missing fixture port");
    const url=`http://127.0.0.1:${address.port}/wasm_exec.js`;
    const routes=await Promise.all(processes.map(async({ready})=>{
      await expect.poll(()=>readFile(ready,"utf8").catch(()=>""),{timeout:15000}).toMatch(/^ws:/);
      return readFile(ready,"utf8");
    }));
    const original=await browser.newPage();
    await original.goto(url);
    const saved=await original.evaluate(async routes=>{
      const {deriveKeys,newPhrase}=await import("/src/wallet/"+"keys.ts");
      const {RecoveryReplicas,recoveryBundle}=await import("/src/wallet/"+"recovery.ts");
      const phrase=newPhrase(),key=deriveKeys(phrase).recovery;
      const bytes=crypto.getRandomValues(new Uint8Array(60000));
      const text=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
      const bundle=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"exit:qualification",revision:1,parent:null,payload:{text}});
      const replicas=new RecoveryReplicas(routes.slice(0,2),undefined,key);
      try{await replicas.checkpoint(bundle.event,bundle.parts);return {phrase,id:bundle.event.id,parts:bundle.parts?.length};}
      finally{replicas.close();key.fill(0);}
    },routes);
    await original.close();
    expect(saved.parts).toBeGreaterThan(1);
    processes[0].child.kill();await processes[0].exited;
    const restored=await browser.newPage();
    try{
      await restored.goto(url);
      const id=await restored.evaluate(async({routes,phrase})=>{
        const {deriveKeys}=await import("/src/wallet/"+"keys.ts");
        const {RecoveryReplicas}=await import("/src/wallet/"+"recovery.ts");
        const key=deriveKeys(phrase).recovery,replicas=new RecoveryReplicas(routes.slice(1),undefined,key);
        try{return (await replicas.restore(key,[],undefined,routes.slice(0,2))).get("exit:qualification")?.event.id;}
        finally{replicas.close();key.fill(0);}
      },{routes,phrase:saved.phrase});
      expect(id).toBe(saved.id);
    }finally{await restored.close();}
  }finally{
    for(const {child} of processes)child.kill();
    await Promise.all(processes.map(p=>p.exited));await server.close();await rm(dir,{recursive:true,force:true});
  }
});
