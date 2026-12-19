import {closeSync,fstatSync,read} from "node:fs";
import {stdin,stderr} from "node:process";
import {CommandError} from "./errors.ts";
import {createInterface} from "node:readline/promises";

export function format(value:unknown,compact=false){
  // Escape direction overrides and terminal controls, including C1 OSC.
  return JSON.stringify(value,(_,v)=>typeof v==="bigint"?String(v):v,compact?undefined:2)
    .replace(/[\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu,c=>c.split("").map(x=>"\\u"+x.charCodeAt(0).toString(16).padStart(4,"0")).join(""));
}
function terminal(){
  if(!stdin.isTTY||!stderr.isTTY)throw new CommandError("TERMINAL_REQUIRED","This operation needs a private interactive terminal.");
}
async function ask(label:string,secret=false){
  terminal();
  stderr.write(label);
  const reader=createInterface({input:stdin,terminal:true,historySize:0});
  const controller=new AbortController();
  reader.once("SIGINT",()=>controller.abort());
  reader.once("close",()=>controller.abort());
  try{
    const answer=await reader.question("",{signal:controller.signal});
    if(secret&&!answer)throw Error("No input.");
    return answer;
  }catch{throw new CommandError("CANCELLED","Cancelled.");}
  finally{reader.close();stderr.write("\n");}
}
async function readCredential(fd:number){
  if(!Number.isSafeInteger(fd)||fd<3)throw new CommandError("INVALID_ARGUMENT","Pass credentials on a separate file descriptor (3 or higher).");
  // An omitted shell redirection can leave this number owned by Node.
  // Do not read or close an internal event descriptor.
  try{
    const file=fstatSync(fd);
    if(!file.isFile()&&!file.isFIFO()&&!file.isSocket())throw Error();
  }catch{throw new CommandError("CREDENTIAL_REQUIRED","Provide a private file or pipe on the credential descriptor.");}
  const data=Buffer.alloc(4096);
  try{
    let n=0;
    while(n<data.length){
      // A launcher may supply the password later. Keep stdio responsive
      // to discovery, public reads and cancellations while the pipe waits.
      const count=await new Promise<number>((resolve,reject)=>
        read(fd,data,n,data.length-n,null,(error,size)=>error?reject(error):resolve(size)));
      if(!count)break;
      n+=count;
      if(data.subarray(0,n).includes(10))break;
    }
    const value=data.toString("utf8",0,n).replace(/\r?\n$/,"");
    if(!value||n===data.length||/[\r\n\0]/.test(value))throw Error();
    return value;
  }catch{throw new CommandError("CREDENTIAL_REQUIRED","Expected one line on the credential descriptor.");}
  finally{data.fill(0);try{closeSync(fd);}catch{/* Already closed. */}}
}
export function prompts(opts:{passwordFd?:number;phraseFd?:number;mcp?:boolean;tui?:boolean}){
  let passwordFd=opts.passwordFd,phraseFd=opts.phraseFd;
  return {
    async password(name:string,fresh:boolean){
      if(passwordFd!==undefined){
        const fd=passwordFd;passwordFd=undefined;
        return readCredential(fd);
      }
      if(opts.mcp)throw new CommandError("WALLET_LOCKED","Wallet is locked. Restart MCP with --wallet NAME --password-fd 3 and a private credential pipe.");
      return ask((fresh?"New password (12+ characters)":"Password")+" for "+name+" (hidden)  ",true);
    },
    async phrase(){
      if(phraseFd!==undefined){const fd=phraseFd;phraseFd=undefined;return readCredential(fd);}
      return ask("Recovery words in order (hidden)  ",true);
    },
    async backup(words:string){
      terminal();
      stderr.write("Write down your recovery words in order. Anyone with them can spend your funds.\n\n"+words+"\n\n");
      await ask("Press Enter when saved, or Ctrl+C to cancel.  ");
    },
    async approve(review:unknown){
      terminal();
      if(opts.tui)await (await import("./tui.ts")).reviewPages(format(review));
      else stderr.write(format(review)+"\n");
      if((await ask("Type yes to approve this exact action (hidden)  ")).trim()!=="yes")throw new CommandError("CANCELLED","Cancelled.");
    },
  };
}
