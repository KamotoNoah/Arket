import {closeSync,createReadStream,fstatSync} from "node:fs";
import {Socket} from "node:net";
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
async function ask(label:string,signal:AbortSignal,secret=false){
  signal.throwIfAborted();
  terminal();
  stderr.write(label);
  const reader=createInterface({input:stdin,terminal:true,historySize:0});
  const controller=new AbortController();
  reader.once("SIGINT",()=>controller.abort());
  reader.once("close",()=>controller.abort());
  try{
    const answer=await reader.question("",{signal:AbortSignal.any([signal,controller.signal])});
    if(secret&&!answer)throw Error("No input.");
    return answer;
  }catch{signal.throwIfAborted();throw new CommandError("CANCELLED","Cancelled.");}
  finally{reader.close();stderr.write("\n");}
}
async function readCredential(fd:number,signal:AbortSignal){
  if(!Number.isSafeInteger(fd)||fd<3)throw new CommandError("INVALID_ARGUMENT","Pass credentials on a separate file descriptor (3 or higher).");
  // An omitted shell redirection can leave this number owned by Node.
  // Do not read or close an internal event descriptor.
  let file;
  try{
    file=fstatSync(fd);
    if(!file.isFile()&&!file.isFIFO()&&!file.isSocket())throw Error();
  }catch{throw new CommandError("CREDENTIAL_REQUIRED","Provide a private file or pipe on the credential descriptor.");}
  const data=Buffer.alloc(4096);
  let input;
  try{
    // A pending fs.read on an empty pipe can outlive the session and keep
    // Node alive. Let the event loop own pipes so abort closes them promptly.
    input=file.isFile()?createReadStream("",{fd,signal,highWaterMark:data.length}):
      new Socket({fd,signal,readable:true,writable:false});
    let n=0;
    for await(const chunk of input){
      try{
        if(n+chunk.length>=data.length)throw Error();
        n+=chunk.copy(data,n);
      }finally{chunk.fill(0);}
      if(data.subarray(0,n).includes(10))break;
    }
    const value=data.toString("utf8",0,n).replace(/\r?\n$/,"");
    if(!value||/[\r\n\0]/.test(value))throw Error();
    return value;
  }catch{signal.throwIfAborted();throw new CommandError("CREDENTIAL_REQUIRED","Expected one line on the credential descriptor.");}
  finally{
    data.fill(0);
    if(input)input.destroy();
    else try{closeSync(fd);}catch{/* Already closed. */}
  }
}
export function prompts(opts:{passwordFd?:number;phraseFd?:number;mcp?:boolean;tui?:boolean}){
  let passwordFd=opts.passwordFd,phraseFd=opts.phraseFd;
  return {
    async password(name:string,fresh:boolean,signal:AbortSignal){
      if(passwordFd!==undefined){
        const fd=passwordFd;passwordFd=undefined;
        return readCredential(fd,signal);
      }
      if(opts.mcp)throw new CommandError("WALLET_LOCKED","Wallet is locked. Restart MCP with --wallet NAME --password-fd 3 and a private credential pipe.");
      return ask((fresh?"New password (12+ characters)":"Password")+" for "+name+" (hidden)  ",signal,true);
    },
    async phrase(signal:AbortSignal){
      if(phraseFd!==undefined){const fd=phraseFd;phraseFd=undefined;return readCredential(fd,signal);}
      return ask("Recovery words in order (hidden)  ",signal,true);
    },
    async backup(words:string,signal:AbortSignal){
      terminal();
      stderr.write("Write down your recovery words in order. Anyone with them can spend your funds.\n\n"+words+"\n\n");
      await ask("Press Enter when saved, or Ctrl+C to cancel.  ",signal);
    },
    async approve(review:unknown,signal:AbortSignal){
      terminal();
      if(opts.tui)await (await import("./tui.ts")).reviewPages(format(review));
      else stderr.write(format(review)+"\n");
      if((await ask("Type yes to approve this exact action (hidden)  ",signal)).trim()!=="yes")throw new CommandError("CANCELLED","Cancelled.");
    },
  };
}
