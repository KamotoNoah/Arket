import {shellCommands,parse} from "./commands.ts";
import {CommandError,errorCode} from "./errors.ts";
import {format} from "./prompt.ts";
import {terminalText} from "./terminal.ts";

function invalid(message:string):never{
  throw new CommandError("INVALID_ARGUMENT",message);
}
function options(argv:string[]){
  const words:string[]=[],flags=new Map<string,string>();
  for(let i=0;i<argv.length;i++){
    const k=argv[i];
    const value=["--password-fd","--phrase-fd","--wallet"].includes(k);
    if(!value&&!["--json","--preview","--allow-actions","--help","-h"].includes(k)){words.push(k);continue;}
    if(flags.has(k))invalid("Repeated option "+k);
    if(value&&(!argv[i+1]||argv[i+1].startsWith("--")))invalid("Missing value for "+k);
    flags.set(k,value?argv[++i]:"true");
  }
  if(words[0]!=="help"&&(flags.has("--help")||flags.has("-h")||!words.length)){
    const cmd=shellCommands.find(c=>c.argv.every((word,i)=>word===words[i]));
    if(cmd)words.splice(cmd.argv.length);
    words.unshift("help");
  }
  const descriptor=(key:string)=>{
    const n=flags.get(key);
    if(n===undefined)return;
    if(!/^\d+$/.test(n)||!Number.isSafeInteger(Number(n))||Number(n)<3)invalid("Use descriptor 3 or higher.");
    return Number(n);
  };
  const mode={mcp:words[0]==="mcp",tui:words[0]==="tui",preview:flags.has("--preview"),
    allowActions:flags.has("--allow-actions"),wallet:flags.get("--wallet"),
    passwordFd:descriptor("--password-fd"),phraseFd:descriptor("--phrase-fd")};
  if((mode.mcp||mode.tui)&&words.length!==1)invalid("Unexpected positional arguments.");
  if(mode.allowActions&&(!mode.mcp||!mode.wallet||mode.preview||mode.passwordFd===undefined))
    invalid("--allow-actions requires mcp --wallet NAME --password-fd N without --preview.");
  if(mode.mcp&&mode.passwordFd!==undefined&&!mode.wallet)invalid("Pin an MCP wallet with --wallet NAME.");
  if(mode.tui&&(mode.preview||mode.passwordFd!==undefined||flags.has("--json")))
    invalid("Use tui interactively. Pass --json, --preview or --password-fd to a single command.");
  return {mode,words};
}
async function main(){
  const json=process.argv.includes("--json");
  const {mode,words}=options(process.argv.slice(2));
  const topic=words[0]==="help"?words.slice(1):words;
  if(topic[0]==="wallet"&&topic[1]==="lock")
    invalid("Press Ctrl+L in the active arket-cli tui session. A separate command cannot lock it.");
  if(topic[0]==="wallet"&&topic[1]==="unlock")
    invalid("Commands unlock on demand. To stay unlocked, select your wallet in arket-cli tui and press Enter.");
  const group=words.length===1&&shellCommands.some(c=>c.argv.length>1&&c.argv[0]===words[0]);
  if(words[0]==="help"||group){
    const {help}=await import("./help.ts");
    console.log(help(topic,json));
    return;
  }
  const command=mode.mcp||mode.tui?undefined:parse(words);
  if(mode.phraseFd!==undefined&&(command?.op!=="wallet.import"||mode.phraseFd===mode.passwordFd))
    invalid("Use a separate --phrase-fd only with wallet import.");
  if(mode.preview&&command?.local)invalid("Local wallet management has no preview.");
  if(mode.wallet&&command?.local&&command.args.name)
    invalid("Choose the profile by name without --wallet for this command.");
  const {deployment}=await import("./browser.ts");
  const {session}=await import("./session.ts");
  const app=session(deployment(),mode);
  try{
    if(mode.mcp)return await (await import("./mcp.ts")).mcp((op,args,signal)=>app.run(op,args,false,signal),mode);
    if(mode.tui)return await (await import("./tui.ts")).tui(app.run);
    const value=await app.run(command!.op,command!.args);
    if(json)console.log(format(value,true));
    else console.log((await import("./human.ts")).humanOutput(command!.op,value,command!.args,mode.wallet));
  }finally{await app.close();}
}
try{await main();}
catch(error){
  const message=terminalText(error instanceof Error?error.message:"Command failed.");
  const json=process.argv.includes("--json");
  const code=errorCode(error);
  if(json)console.error(format({error:message,code},true));
  else{
    console.error("arket-cli  "+message);
    if(code==="TERMINAL_REQUIRED")
      console.error("Run in a private terminal for approval or backup. Use --password-fd N for a password.");
    if(code==="WALLET_REQUIRED"||code==="WALLET_NOT_FOUND")
      console.error("Run arket-cli wallet list or arket-cli help wallet.");
  }
  process.exitCode=1;
}
