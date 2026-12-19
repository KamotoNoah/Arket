import {Worker} from "node:worker_threads";
import type {Deployment} from "./browser.ts";
import {CommandError} from "./errors.ts";
import {publicBundle} from "./browser-assets.ts";

type Pending={resolve:(value:unknown)=>void;reject:(error:Error)=>void};

// A fresh JS realm binds one deployment and keeps anonymous reads separate
// from the wallet. Termination also drops unfinished relay dials on CLI exit.
export async function publicReader(config:Deployment,onClose:()=>void){
  const script=await publicBundle(config);
  const url=new URL("data:text/javascript;base64,"+Buffer.from(script).toString("base64"));
  const worker=new Worker(url,{workerData:{origin:config.origin},execArgv:[],env:{}});
  const pending=new Map<number,Pending>();
  let seq=0,closed=false;
  function stop(reason:Error){
    if(closed)return;
    closed=true;
    onClose();
    for(const request of pending.values())request.reject(reason);
    pending.clear();
  }
  worker.on("message",({id,value,error})=>{
    const request=pending.get(id);
    if(!request)return;
    pending.delete(id);
    if(error!==undefined)request.reject(new CommandError("MARKET_READ_FAILED",error));
    else request.resolve(value);
  });
  worker.on("error",stop);
  worker.on("exit",()=>stop(new Error("Market connection closed.")));
  return {
    read(op:string,args:Record<string,string>){
      if(closed)throw Error("Market connection closed.");
      return new Promise<unknown>((resolve,reject)=>{
        const id=++seq;
        pending.set(id,{resolve,reject});
        worker.postMessage({id,op,args});
      });
    },
    async close(){
      if(closed)return;
      stop(new Error("Market read cancelled."));
      worker.postMessage(null);
      const timer=setTimeout(()=>void worker.terminate(),150);
      try{await new Promise(resolve=>worker.once("exit",resolve));}
      finally{clearTimeout(timer);}
    },
  };
}
