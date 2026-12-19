import {publicReads,shellCommands,searchCommands,type Command} from "./commands.ts";
import {CommandError} from "./errors.ts";
import {format} from "./prompt.ts";
import {heading} from "./terminal.ts";

const groups=[
  ["Wallets","wallet"],
  ["Ark","balance","history","receive","send","payment"],
  ["Lightning","lightning"],
  ["Bitcoin","bitcoin"],
  ["Public market","book","market"],
  ["Offers","offer"],
  ["Trades","trades","trade"],
];
const modes={
  tui:{
    command:"arket-cli tui [--wallet NAME]",
    description:"Use 1–5 for tabs, ? for commands, Enter to open, Esc to go back and q to quit.",
  },
  mcp:{
    command:"arket-cli mcp [--wallet NAME [--password-fd N [--allow-actions]]]",
    description:"Serve MCP over stdio. --allow-actions gives the client permission to approve actions and spend funds.",
  },
};
const examples:Record<string,string>={
  "wallet.create":"daily","wallet.import":"savings","wallet.switch":"daily",
  balance:"--wallet daily",payment:"--id TXID",send:"ADDRESS 12000",
  "lightning.receive":"1000","lightning.pay":"ADDRESS --amount 1000","lightning.status":"--id ID",
  "bitcoin.withdraw":"ADDRESS 20000","bitcoin.status":"--id ID",
  book:"--currency EUR --role seller","market.policy":"--currency EUR",
  "offer.create":"--role seller --currency EUR --amount 100 --method sepa",
  "offer.take":"ID --amount 100 --method sepa",trades:"--history true",
};
const notes:Record<string,string>={
  "wallet.create":"Write down the recovery words offline and press Enter when saved.",
  "wallet.import":"Use the hidden prompt or a separate private --phrase-fd N for recovery words.",
  "offer.create":"Check arket-cli market policy --currency EUR for allowed methods and limits.",
  "offer.take":"Inspect the listing first with arket-cli offer show ID.",
  "trade.evidence":"--disclosure all shares the trade chat with the arbitrator.",
};
function details(c:Command){
  const command="arket-cli "+c.argv.join(" ");
  const required=c.required.map(k=>k.toUpperCase());
  const args=examples[c.name]??required.join(" ");
  const options=Object.keys(c.params).some(k=>!c.required.includes(k));
  const lines=[heading([command,...required,options?"[OPTIONS]":""].join(" ").trimEnd()),c.description];
  if(Object.keys(c.params).length){
    lines.push("","Arguments");
    for(const [key,description] of Object.entries(c.params))
      lines.push("  "+("--"+key).padEnd(16)+(c.required.includes(key)?"required  ":"optional  ")+description);
    if(required.length)lines.push("  Supply required values in order or by flag.");
  }
  const example=[command,args,c.effect?"--preview":""].filter(Boolean).join(" ");
  if(example!==command)lines.push("","Example","  "+example);
  if(notes[c.name])lines.push("",notes[c.name]);
  if(c.required.includes("text"))lines.push("Shell history may save message text. Use arket-cli tui for private text.");
  if(c.effect)lines.push("","--preview stops at the review. Approve the exact action in a private terminal.");
  const profile=!(c.local&&c.required.includes("name"))&&!publicReads.has(c.name);
  lines.push("","Use --json for scripts."+(profile?" Use --wallet NAME for one invocation.":""));
  return lines.join("\n");
}
function home(){
  return [
    heading("Arket")+"  ·  arket-cli COMMAND [OPTIONS]","",
    "  arket-cli tui                    Open the interactive terminal",
    "  arket-cli wallet list            Check your wallets",
    "  arket-cli book --currency EUR    Browse offers without a wallet",
    "  arket-cli help offer create      Show arguments and an example",
    "  arket-cli help --search deposit  Find commands by keyword",
    "  arket-cli help mcp               Set up an agent over stdio",
    "",heading("Commands")+"  ·  Run arket-cli wallet or any group to see its commands",
    "  Wallets         wallet",
    "  Ark             balance  ·  history  ·  receive  ·  send  ·  payment",
    "  Payments        lightning  ·  bitcoin",
    "  Market          book  ·  market policy  ·  offer",
    "  Trades          trades  ·  trade",
    "",heading("Options"),
    "  --wallet NAME    Use one local profile for this command",
    "  --preview        Stop at the exact review before approving an action",
    "  --json           Print compact JSON for scripts",
    "  --password-fd N  Read a password from a private descriptor (3 or higher)",
    "  --phrase-fd N    Read recovery words on a separate descriptor for import",
  ].join("\n");
}
function catalog(matches:Command[]){
  const lines=[heading("Commands")];
  for(const [label,...prefixes] of groups){
    const items=matches.filter(c=>prefixes.includes(c.argv[0]));
    if(!items.length)continue;
    lines.push("",heading(label));
    for(const c of items)lines.push("  "+c.argv.join(" ").padEnd(25)+c.description);
  }
  lines.push("","Run arket-cli help COMMAND for usage. See docs/cli.md for setup.");
  return lines.join("\n");
}
export function help(topic:string[],json:boolean){
  if(!topic.length&&!json)return home();
  const name=topic.join(".");
  if(name==="tui"||name==="mcp"){
    const {command,description}=modes[name];
    if(json)return format(modes[name],true);
    return [heading(command),description,"",...(name==="tui"?[
      "1 Wallets    2 Balance    3 Activity   4 Market    5 Trades",
      "Tab switches sections. Press ? and type to find a command.",
      "Use / to search a page, f to filter and r to refresh. Esc goes back.",
    ]:[
      "Use arket-cli mcp for market reads. Add --wallet NAME to inspect a profile.",
      "Add --password-fd N for private reads and previews. Use a private pipe, N >= 3.",
      "Use tools/list for this session. Read successful results from structuredContent.",
      "See docs/cli.md for the client configuration and approval flow.",
    ])].join("\n");
  }
  const search=topic[0]==="--search";
  if(search&&!topic.slice(1).join(" ").trim())throw new CommandError("INVALID_ARGUMENT","Add a keyword. Try arket-cli help --search deposit.");
  const matches=search?searchCommands(topic.slice(1).join(" "),shellCommands):
    shellCommands.filter(c=>topic.every((word,i)=>word===c.argv[i]));
  if(!matches.length)throw new CommandError("UNKNOWN_COMMAND","No matching commands. Run arket-cli help or try arket-cli help --search payment.");
  if(json)return format({commands:matches},true);
  return !search&&matches.length===1&&topic.length===matches[0].argv.length?details(matches[0]):catalog(matches);
}
