import {commands,parse} from "./commands.ts";
import {format} from "./prompt.ts";
import {terminalText} from "./terminal.ts";

function options(argv:string[]){
  const words:string[]=[],flags=new Map<string,string>();
  for(let i=0;i<argv.length;i++){
    const k=argv[i];
    const value=["--password-fd","--phrase-fd","--wallet"].includes(k);
    if(!value&&!["--json","--preview","--allow-actions","--help","-h"].includes(k)){words.push(k);continue;}
    if(flags.has(k))throw Error("Repeated option "+k);
    if(value&&(!argv[i+1]||argv[i+1].startsWith("--")))throw Error("Missing value for "+k);
    flags.set(k,value?argv[++i]:"true");
  }
  if(words[0]!=="help"&&(flags.has("--help")||flags.has("-h")||!words.length)){
    const cmd=commands.find(c=>c.argv.every((word,i)=>word===words[i]));
    if(cmd)words.splice(cmd.argv.length);
    words.unshift("help");
  }
  const descriptor=(key:string)=>{
    const n=flags.get(key);
    if(n===undefined)return;
    if(!/^\d+$/.test(n)||!Number.isSafeInteger(Number(n))||Number(n)<3)throw Error("Use descriptor 3 or higher.");
    return Number(n);
  };
  const mode={mcp:words[0]==="mcp",tui:words[0]==="tui",preview:flags.has("--preview"),
    allowActions:flags.has("--allow-actions"),wallet:flags.get("--wallet"),
    passwordFd:descriptor("--password-fd"),phraseFd:descriptor("--phrase-fd")};
  if((mode.mcp||mode.tui)&&words.length!==1)throw Error("Unexpected positional arguments.");
  if(mode.allowActions&&(!mode.mcp||!mode.wallet||mode.preview||mode.passwordFd===undefined))
    throw Error("--allow-actions requires mcp --wallet NAME --password-fd N without --preview.");
  if(mode.mcp&&mode.passwordFd!==undefined&&!mode.wallet)throw Error("Pin an MCP wallet with --wallet NAME.");
  if(mode.tui&&(mode.preview||mode.passwordFd!==undefined||flags.has("--json")))
    throw Error("Use tui interactively. Pass --json, --preview or --password-fd to a single command.");
  return {mode,words};
}
async function main(){
  const json=process.argv.includes("--json");
  const {mode,words}=options(process.argv.slice(2));
  const group=words.length===1&&commands.some(c=>c.argv.length>1&&c.argv[0]===words[0]);
  if(words[0]==="help"||group&&!json){
    const {help}=await import("./help.ts");
    console.log(help(group?words:words.slice(1),json));
    return;
  }
  const command=mode.mcp||mode.tui?undefined:parse(words);
  if(mode.phraseFd!==undefined&&(command?.op!=="wallet.import"||mode.phraseFd===mode.passwordFd))
    throw Error("Use a separate --phrase-fd only with wallet import.");
  if(mode.preview&&command?.local)throw Error("Local wallet management has no preview.");
  if(mode.wallet&&command?.local&&command.args.name)
    throw Error("Choose the profile by name without --wallet for this command.");
  const {deployment}=await import("./browser.ts");
  const {session}=await import("./session.ts");
  const app=session(deployment(),mode);
  try{
    if(mode.mcp)return await (await import("./mcp.ts")).mcp(app.run);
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
  if(json)console.error(format({error:message},true));
  else{
    console.error("arket-cli  "+message);
    if(message.includes("private interactive terminal"))
      console.error("Run in a private terminal for approval or backup. Use --password-fd N for a password.");
    if(message.startsWith("Select a wallet")||message.startsWith("Wallet not found"))
      console.error("Run arket-cli wallet list or arket-cli help wallet.");
  }
  process.exitCode=1;
}
