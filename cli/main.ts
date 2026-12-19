import {commands,parse} from "./commands.ts";
import {deployment} from "./browser.ts";
import {session} from "./session.ts";
import {format} from "./prompt.ts";
import {mcp} from "./mcp.ts";
import {terminalText,tui} from "./tui.ts";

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
  if(words[0]!=="help"&&(flags.has("--help")||flags.has("-h")||!words.length))words.unshift("help");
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
function help(topic:string[],json:boolean){
  const name=topic.join(".");
  if(name==="mcp"||name==="tui"){
    const usage=name==="mcp"?{
      command:"arket-cli mcp [--wallet NAME --password-fd N [--allow-actions]]",
      description:"Serve MCP over stdio. --allow-actions gives the client permission to approve actions and spend funds.",
    }:{
      command:"arket-cli tui [--wallet NAME]",
      description:"Use 1–5 for tabs, ? for commands, Enter to open, Esc to go back and q to quit.",
    };
    return json?format(usage,true):usage.command+"\n"+usage.description;
  }
  const matches=commands.filter(c=>topic.every((word,i)=>word===c.argv[i]));
  if(!matches.length)throw Error("Unknown command. Run arket-cli help.");
  if(json)return format({commands:matches},true);
  const lines=["arket-cli COMMAND [--wallet NAME] [--json] [--preview]",
    "arket-cli tui     Interactive terminal     arket-cli mcp     MCP over stdio",
    "arket-cli help COMMAND     Parameters      --password-fd N   Private input",
    "MCP execution requires --wallet NAME --password-fd N --allow-actions.",
    "Read docs/cli.md for setup and controls.",""];
  for(const c of matches){
    lines.push(c.argv.join(" ").padEnd(26)+c.description);
    if(name)for(const [key,v] of Object.entries(c.params))
      lines.push("  "+("--"+key).padEnd(18)+(c.required.includes(key)?"required  ":"optional  ")+v);
  }
  return lines.join("\n");
}
async function main(){
  const json=process.argv.includes("--json");
  const {mode,words}=options(process.argv.slice(2));
  if(words[0]==="help"){console.log(help(words.slice(1),json));return;}
  const command=mode.mcp||mode.tui?undefined:parse(words);
  if(mode.phraseFd!==undefined&&(command?.op!=="wallet.import"||mode.phraseFd===mode.passwordFd))
    throw Error("Use a separate --phrase-fd only with wallet import.");
  if(mode.preview&&command?.local)throw Error("Local wallet management has no preview.");
  if(mode.wallet&&command?.local&&command.args.name)
    throw Error("Choose the profile by name without --wallet for this command.");
  const app=session(deployment(),mode);
  try{
    if(mode.mcp)return await mcp(app.run);
    if(mode.tui)return await tui(app.run);
    const value=await app.run(command!.op,command!.args);
    console.log(format(value,json));
  }finally{await app.close();}
}
try{await main();}
catch(error){
  const message=terminalText(error instanceof Error?error.message:"Command failed.");
  const json=process.argv.includes("--json");
  console.error(json?format({error:message},true):"arket-cli  "+message);
  process.exitCode=1;
}
