// One vocabulary for the shell, interactive menus and MCP. No secret or
// internal confirmation fields are accepted through this schema.
export type Command = {
  name:string; argv:string[]; description:string; params:Record<string,string>; required:string[];
  effect:boolean; local:boolean;
};
export const commands:Command[]=[];
export const walletTabs=new Set(["balance","history","trades"]);
type Fields=Record<string,string>;
function add(name:string,description:string,required:Fields={},optional:Fields={},effect=false,local=false){
  commands.push({name,argv:name.split("."),description,params:{...required,...optional},required:Object.keys(required),effect,local});
}
const name={name:"Local wallet name (letters, digits, - or _)"};
const id={id:"Trade or offer ID"};
const text={...id,text:"Message or statement, treated as plain text"};
const after={after:"Cursor from the previous page"};
const amount={amount:"Positive integer sats"};
const address={address:"Recipient address"};
add("wallet.list","List available profiles and the selected wallet");
add("wallet.create","Generate and back up a new encrypted wallet",name,{},false,true);
add("wallet.import","Import recovery words into a new encrypted wallet",name,{},false,true);
add("wallet.switch","Lock the current wallet and select another",name,{},false,true);
add("wallet.unlock","Unlock for the current session",{},{},false,true);
add("wallet.lock","Lock the open wallet and forget approvals",{},{},false,true);
add("wallet.status","Show local wallet, synchronization and recovery status");
add("wallet.recover","Restore saved wallet and marketplace records from configured backup relays",{},{},true);
add("wallet.renew","Renew eligible Ark funds",{},{},true);
add("wallet.check-payments","Check and finalize pending Ark payments",{},{},true);
add("balance","Show available, reserved and recoverable sats");
add("history","Read wallet activity, including transfers and trade locks",{},{before:"Next cursor from history"});
add("receive","Show the wallet's Ark address");
add("send","Send sats to an Ark address",{...address,...amount},{},true);
add("payment","Check a previously submitted Ark payment",{},{id:"Payment transaction ID"});
add("lightning.receive","Create a Lightning invoice",amount,{},true);
add("lightning.lnurl","Create or look up a reusable Lightning receiving code",{},{},true);
add("lightning.pay","Quote and pay a Lightning invoice or address",{invoice:"BOLT11, LNURL or Lightning address"},{amount:"Sats for a Lightning address or LNURL"},true);
add("lightning.status","Check a Lightning payment or receipt",{},{id:"Lightning payment or receipt ID"});
add("bitcoin.receive","Enable Bitcoin deposits and show the boarding address",{},{},true);
add("bitcoin.pause","Pause automatic conversion of incoming Bitcoin",{},{},true);
add("bitcoin.convert","Review and convert confirmed Bitcoin deposits to Ark",{},{},true);
add("bitcoin.withdraw","Review and withdraw to a Bitcoin address",{...address,...amount},{},true);
add("bitcoin.status","Check Bitcoin deposits, conversion and withdrawals",{},{id:"Withdrawal ID"});
add("book","Browse open offers without a wallet",{},{currency:"Fiat currency code",role:"Maker role, buyer or seller",method:"Payment method ID",...after});
add("market.policy","List payment methods and offer limits without a wallet",{},{currency:"Fiat currency code"});
add("offer.show","Inspect a public listing without a wallet",id);
add("offer.create","Create a draft offer. Publish it separately after review",
  {role:"Your role, buyer or seller",currency:"Fiat currency code",amount:"Maximum fiat amount in decimal units",method:"Comma-separated payment method IDs. Use \\, for a comma inside a custom name."},
  {minimum:"Minimum fiat amount in decimal units",premium:"Premium in percent",duration:"Listing lifetime in seconds",funding:"Funding window in seconds",description:"Public offer terms"},true);
add("offer.take","Accept a listing and fund your contribution",id,{amount:"Decimal fiat amount within the offered range",method:"One offered payment method ID"},true);
for(const [op,description] of Object.entries({
  publish:"Publish a draft and lock the maker deposit",pause:"Pause an unmatched listing",resume:"Resume a paused listing",
  discard:"Discard an unpublished draft",withdraw:"Close an offer and return its deposit",renew:"Renew an offer and its deposit",
}))add("offer."+op,description,id,{},true);
add("trades","List this wallet's trades, drafts and offers",{},{history:"true for past trades",...after});
add("trade.show","Inspect current trade state, terms and available actions",id);
add("trade.chat","Read encrypted trader chat",id,{after:"Last message ID from cursor"});
add("trade.message","Send a message to the other trader",text,{},true);
add("trade.case","Read private arbitrator messages",id,{after:"Last message ID from cursor"});
add("trade.reply","Send a private reply to the arbitrator",text,{},true);
add("trade.evidence","Submit your dispute statement",text,{disclosure:"Share trade chat with the arbitrator, all or none (default none)"},true);
for(const [op,description] of Object.entries({
  sync:"Continue funding, authorization or settlement from saved state",
  lock:"Lock the seller's funds",paid:"Report that you sent the fiat payment",release:"Release Bitcoin after verifying receipt of fiat",
  cancel:"Request cooperative cancellation",decline:"Decline cancellation",retract:"Retract cancellation request",
  refund:"Agree to cancellation and refund",dispute:"Open a dispute","accept-ruling":"Accept and settle the arbitrator's ruling on Ark",
  "cancel-early":"Cancel early, potentially forfeiting the deposit","return-cancelled":"Recover your cancelled contribution",
  "close-funding":"Recover taker funds after a maker timeout","renew-escrow":"Renew expiring trade escrow",
}))add("trade."+op,description,id,{},true);

export function searchCommands(query:string):Command[]{
  const terms=query.toLowerCase().split(/[\s.-]+/).filter(Boolean);
  if(!terms.length)return commands;
  // Prefer the actual command before incidental matches in a description.
  const rank=(c:Command)=>c.argv.join(" ").startsWith(terms.join(" "))?0:
    terms.every(term=>c.name.includes(term))?1:2;
  return commands.filter(c=>{
    const text=[c.name,c.description,...Object.keys(c.params),...Object.values(c.params)].join(" ").toLowerCase();
    return terms.every(term=>text.includes(term));
  }).sort((a,b)=>rank(a)-rank(b));
}

export function validate(op:string,args:Fields){
  const cmd=commands.find(c=>c.name===op);
  if(!cmd)throw Error("Unknown command. Run arket-cli help.");
  for(const key of Object.keys(args)){
    if(!Object.hasOwn(cmd.params,key)||typeof args[key]!=="string"||!args[key].trim())throw Error("Invalid or empty argument. Run arket-cli help "+cmd.argv.join(" ")+".");
  }
  for(const key of cmd.required)if(!Object.hasOwn(args,key))throw Error("Missing --"+key+". Run arket-cli help "+cmd.argv.join(" ")+".");
  return cmd;
}
export function parse(argv:string[]){
  const cmd=commands.find(c=>c.argv.every((word,i)=>word===argv[i]));
  if(!cmd){
    const group=commands.find(c=>c.argv[0]===argv[0]);
    throw Error("Unknown command. Run arket-cli help"+(group?" "+group.argv[0]:"")+".");
  }
  const hint=" Run arket-cli help "+cmd.argv.join(" ")+".";
  const words=argv.slice(cmd.argv.length);
  const args:Fields=Object.create(null);
  while(words.length){
    const token=words.shift()!;
    const option=token.startsWith("--");
    const key=option?token.slice(2):cmd.required.find(key=>!Object.hasOwn(args,key));
    if(!key||!Object.hasOwn(cmd.params,key))throw Error("Unexpected argument."+hint);
    if(Object.hasOwn(args,key))throw Error("Repeated --"+key+"."+hint);
    const value=option?words.shift():token;
    if(!value||value.startsWith("--"))throw Error("Missing value for --"+key+"."+hint);
    args[key]=value;
  }
  validate(cmd.name,args);
  return {op:cmd.name,args,local:cmd.local};
}
