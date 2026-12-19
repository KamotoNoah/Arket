import {closeSync,fstatSync,readSync} from "node:fs";
import {stdin,stderr} from "node:process";
import {createInterface} from "node:readline/promises";

export function format(value:unknown,compact=false){
  // Escape direction overrides and terminal controls, including C1 OSC.
  return JSON.stringify(value,(_,v)=>typeof v==="bigint"?String(v):v,compact?undefined:2)
    .replace(/[\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu,c=>c.split("").map(x=>"\\u"+x.charCodeAt(0).toString(16).padStart(4,"0")).join(""));
}
function terminal(){
  if(!stdin.isTTY||!stderr.isTTY)throw Error("This operation needs a private interactive terminal.");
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
  }catch{throw Error("Cancelled.");}
  finally{reader.close();stderr.write("\n");}
}
export function readCredential(fd:number){
  if(!Number.isSafeInteger(fd)||fd<3)throw Error("Pass credentials on a separate file descriptor (3 or higher).");
  // An omitted shell redirection can leave this number owned by Node.
  // Do not read or close an internal event descriptor.
  try{
    const file=fstatSync(fd);
    if(!file.isFile()&&!file.isFIFO()&&!file.isSocket())throw Error();
  }catch{throw Error("Provide a private file or pipe on the credential descriptor.");}
  const data=Buffer.alloc(4096);
  try{
    let n=0;
    while(n<data.length){
      const read=readSync(fd,data,n,data.length-n,null);
      if(!read)break;
      n+=read;
      if(data.subarray(0,n).includes(10))break;
    }
    const value=data.toString("utf8",0,n).replace(/\r?\n$/,"");
    if(!value||n===data.length||/[\r\n\0]/.test(value))throw Error();
    return value;
  }catch{throw Error("Expected one line on the credential descriptor.");}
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
      if(opts.mcp)throw Error("Wallet is locked. Restart MCP with --wallet NAME --password-fd 3 and a private credential pipe.");
      const value=await ask((fresh?"New password (12+ characters)":"Password")+" for "+name+" (hidden)  ",true);
      if(fresh&&value!==await ask("Repeat password (hidden)  ",true))throw Error("Passwords differ.");
      return value;
    },
    async phrase(){
      if(phraseFd!==undefined){const fd=phraseFd;phraseFd=undefined;return readCredential(fd);}
      return ask("Recovery words in order (hidden)  ",true);
    },
    async backup(words:string){
      terminal();
      const phrase=words.split(" ");
      stderr.write("Back up these words offline in order. Anyone with them can spend your funds.\n\n"+words+"\n\n");
      if((await ask("Enter the last two words to confirm your backup (hidden)  ",true)).trim()!==phrase.slice(-2).join(" "))
        throw Error("Backup was not confirmed.");
    },
    async approve(review:unknown){
      terminal();
      if(opts.tui)await (await import("./tui.ts")).reviewPages(format(review));
      else stderr.write(format(review)+"\n");
      if((await ask("Type yes to approve this exact action (hidden)  ")).trim()!=="yes")throw Error("Cancelled.");
    },
  };
}
