import {emitKeypressEvents,type Interface,type Key} from "node:readline";
import process from "node:process";

type Stroke={name:string;char?:string};
const pasteOn="\x1b[?2004h",pasteOff="\x1b[?2004l";

// Keep one listener installed while navigating. A burst of typed search text
// may be delivered in a single read. Discard queued keys before any prompt.
export function navigationInput(){
  const {stdin,stdout}=process;
  const queue:Stroke[]=[];
  let resolve:((key:Stroke)=>void)|undefined;
  let listening=false,paste=false;
  // Node otherwise waits half a second before delivering a lone Escape.
  const decoder:Partial<Interface>&{escapeCodeTimeout:number}={escapeCodeTimeout:40};
  emitKeypressEvents(stdin,decoder as Interface);
  function send(key:Stroke){
    if(resolve){const done=resolve;resolve=undefined;done(key);}
    else if(queue.length<256)queue.push(key);
  }
  function onKey(char:string|undefined,key:Key){
    if(key.name==="paste-start"){paste=true;return;}
    if(key.name==="paste-end"){paste=false;return;}
    if(paste)return;
    if(key.ctrl)send({name:"ctrl+"+key.name});
    else if(key.name==="tab"&&key.shift)send({name:"backtab"});
    else if(!key.meta||key.name==="escape")send({name:key.name||char||"",char});
  }
  const quit=()=>send({name:"ctrl+c"});
  const redraw=()=>{if(listening&&resolve)send({name:"redraw"});};
  function pause(){
    if(!listening)return;
    listening=paste=false;queue.length=0;
    stdin.off("keypress",onKey);stdin.off("end",quit);stdout.off("resize",redraw);
    stdin.setRawMode(false);stdin.pause();
    stdout.write(pasteOff);
  }
  return {pause,redraw,async next(deadline:number):Promise<Stroke>{
    if(!listening){
      listening=true;
      stdin.on("keypress",onKey);stdin.on("end",quit);stdout.on("resize",redraw);
      stdout.write(pasteOn);
      stdin.setRawMode(true);stdin.resume();
    }
    if(queue.length)return queue.shift()!;
    const timer=setTimeout(()=>send({name:"timeout"}),Math.max(0,deadline-Date.now()));
    try{return await new Promise(done=>{resolve=done;});}
    finally{clearTimeout(timer);}
  }};
}
