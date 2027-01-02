import {CommandError} from "./errors.ts";

// One vocabulary for the shell, interactive menus and MCP. No secret or
// internal confirmation fields are accepted through this schema.
export type Command = {
  name:string; argv:string[]; description:string; params:Record<string,string>; required:string[];
  effect:boolean; local:boolean;
};
export const commands:Command[]=[];
export const walletTabs=new Set(["balance","history","trades"]);
export const publicReads=new Set(["book","market.policy","offer.show"]);
export const walletName=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
type Fields=Record<string,string>;
function add(name:string,description:string,required:Fields={},optional:Fields={},effect=false,local=false){
  commands.push({name,argv:name.split("."),description,params:{...required,...optional},required:Object.keys(required),effect,local});
}
const name={name:"Local wallet name, 1–48 letters, digits, - or _. Start with a letter or digit."};
const id={id:"Trade or offer ID"};
const text={...id,text:"Message or statement, treated as plain text"};
const after={after:"Cursor from the previous page"};
const amount={amount:"Positive integer sats"};
const address={address:"Recipient address"};
const instructions={instructions:"Seller only. Send this private note to the buyer when escrow is ready and this wallet is unlocked (up to 1,000 characters)."};
add("wallet.list","List available profiles and the selected wallet");
add("wallet.create","Generate and back up a new encrypted wallet",name,{},false,true);
add("wallet.import","Import recovery words into a new encrypted wallet",name,{},false,true);
add("wallet.switch","Select the default wallet for future commands",name,{},false,true);
add("wallet.unlock","Unlock for the current session",{},{},false,true);
add("wallet.lock","Lock the open wallet and forget approvals",{},{},false,true);
add("wallet.status","Show local wallet, synchronization and recovery status");
add("wallet.recover","Restore saved wallet and marketplace records from configured backup relays",{},{},true);
add("wallet.renew","Renew eligible Ark funds",{},{},true);
add("wallet.check-payments","Check and finalize pending Ark payments",{},{},true);
add("balance","Show available, reserved and recoverable sats");
add("history","Read wallet activity, including transfers and trade locks",{},{before:"Next cursor from history"});
add("receive","Show the wallet's Ark address");
add("send","Send sats directly over Ark",{address:"Ark address, compatible Lightning address or LNURL",...amount},{},true);
add("payment","Check a previously submitted Ark payment",{},{id:"Payment transaction ID"});
add("lightning.receive","Create a Lightning invoice",amount,{},true);
add("lightning.lnurl","Create or look up a reusable Lightning receiving code",{},{},true);
add("lightning.pay","Quote and pay a Lightning invoice or address",{invoice:"BOLT11, LNURL or Lightning address"},{amount:"Sats for a Lightning address or LNURL"},true);
add("lightning.status","Check a Lightning payment or receipt",{},{id:"Lightning payment or receipt ID"});
add("bitcoin.receive","Enable Bitcoin deposits and show the boarding address",{},
  {offline:"Request a separate address for automatic conversion while closed, up to 1,000 sats in fees per deposit."},true);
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
add("offer.take","Accept a listing and fund your contribution",id,{amount:"Decimal fiat amount within the offered range",method:"One offered payment method ID",...instructions},true);
add("offer.publish","Publish a draft and lock the maker deposit",id,{
  automatic:"On match, pair a buyer’s deposit or fund a fixed sale up to the reviewed limit, even offline. Joint funding on a new buy offer opens chat and starts the payment window at match. For separate funding, sync before the funding deadline. Off by default.",
},true);
for(const [op,description] of Object.entries({
  pause:"Pause an unmatched listing",resume:"Resume a paused listing",
  discard:"Discard an unpublished draft",withdraw:"Close an offer and return its deposit",renew:"Renew an offer and its deposit",
}))add("offer."+op,description,id,{},true);
add("trades","List this wallet's trades, drafts and offers",{},{history:"true for past trades",after:"Follow the next cursor even if the previous page was empty"});
add("trade.show","Inspect current trade state, terms and available actions",id);
add("trade.escrow","Inspect the agreed amounts and check the two Ark outputs",id);
add("trade.wait","Wait for a private trade update, including chat or case activity. Returns the latest update and a cursor without opening messages or advancing the trade.",id,{
  after:"Cursor from a previous wait on this trade. Use 0 to read the latest update immediately.",
  timeout:"Seconds to listen, 1–60 (default 25). An idle wait returns changed=false.",
});
add("trade.chat","Read encrypted trader chat",id,{after:"Last message ID from cursor"});
add("trade.message","Send a message to the other trader",text,{},true);
add("trade.case","Read private arbitrator messages",id,{after:"Last message ID from cursor"});
add("trade.reply","Send a private reply to the arbitrator",text,{},true);
add("trade.evidence","Submit your dispute statement",text,{disclosure:"Share trade chat with the arbitrator, all or none (default none)"},true);
add("trade.lock","Lock the seller's funds",id,instructions,true);
for(const [op,description] of Object.entries({
  sync:"Continue funding, authorization or settlement from saved state",
  paid:"Report that you sent the fiat payment",release:"Release Bitcoin after verifying receipt of fiat",
  cancel:"Request cooperative cancellation",decline:"Decline cancellation",retract:"Retract cancellation request",
  refund:"Agree to cancellation and refund",dispute:"Open a dispute","accept-ruling":"Accept and settle the arbitrator's ruling on Ark",
  "cancel-early":"Cancel early, potentially forfeiting the deposit","return-cancelled":"Recover your cancelled contribution",
  "close-funding":"Recover taker funds after a maker timeout","renew-escrow":"Renew expiring trade escrow",
}))add("trade."+op,description,id,{},true);

export const shellCommands=commands.filter(c=>c.name!=="wallet.lock"&&c.name!=="wallet.unlock");

// Only check the static input format here. The trade and wallet owners check
// currency precision, current policy, addresses and the terms of a given offer.
type Rule={choices:string[]}|{pattern:RegExp;issue:string;valid?:(value:string)=>boolean};
const integer={
  pattern:/^[1-9][0-9]{0,15}$/,
  valid:(value:string)=>Number.isSafeInteger(Number(value)),
};
const seconds={...integer,issue:"Use a positive whole number of seconds."};
const fiat={
  pattern:/^(?!0(?:\.0+)?$)(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,8})?$/,
  // Even before we know the currency, these digits must fit in minor units.
  valid:(value:string)=>BigInt(value.replace(".",""))<=1_000_000_000n,
  issue:"Use a positive decimal amount within 1,000,000,000 minor units.",
};
const rules:Record<string,Rule>={
  name:{pattern:walletName,issue:name.name},
  role:{choices:["buyer","seller"]},
  history:{choices:["true","false"]},
  automatic:{choices:["true","false"]},
  offline:{choices:["true","false"]},
  disclosure:{choices:["none","all"]},
  currency:{pattern:/^[A-Za-z]{3}$/,issue:"Choose a currency using its three-letter code, such as EUR."},
  amount:{...integer,issue:"Use a positive whole number of sats."},
  minimum:fiat,
  premium:{pattern:/^[+-]?[0-9]{1,3}(?:\.[0-9]{1,2})?$/,
    valid:(value:string)=>Number(value)>=-99.99&&Number(value)<=999,
    issue:"Use a percentage between -99.99 and 999 with up to two decimal places."},
  duration:seconds,funding:seconds,
  timeout:{pattern:/^(?:[1-9]|[1-5][0-9]|60)$/,issue:"Use 1 to 60 whole seconds."},
};
function rule(c:Command,key:string):Rule|undefined{
  if(c.name==="trade.wait"&&key==="after")return {pattern:/^(?:0|[1-9][0-9]{0,17})$/,issue:"Use the cursor from trade wait, or 0."};
  return key==="amount"&&c.name.startsWith("offer.")?fiat:rules[key];
}

export function inputSchema(c:Command){
  const properties:Record<string,{type:"string";description:string;minLength:number;pattern:string;enum?:string[]}>={};
  for(const [key,description] of Object.entries(c.params)){
    const constraint=rule(c,key);
    const pattern=constraint&&"pattern" in constraint?constraint.pattern.source:"\\S";
    properties[key]={type:"string",description,minLength:1,pattern};
    if(constraint&&"choices" in constraint)properties[key].enum=[...constraint.choices];
  }
  return {type:"object",properties,required:[...c.required],additionalProperties:false};
}

export function searchCommands(query:string,source=commands):Command[]{
  const terms=query.toLowerCase().split(/[\s.-]+/).filter(Boolean);
  if(!terms.length)return source;
  // Prefer the actual command before incidental matches in a description.
  const rank=(c:Command)=>c.argv.join(" ").startsWith(terms.join(" "))?0:
    terms.every(term=>c.name.includes(term))?1:2;
  return source.filter(c=>{
    const text=[c.name,c.description,...Object.keys(c.params),...Object.values(c.params)].join(" ").toLowerCase();
    return terms.every(term=>text.includes(term));
  }).sort((a,b)=>rank(a)-rank(b));
}

function invalid(cmd:Command,message:string):never{
  throw new CommandError("INVALID_ARGUMENT",message+" Run arket-cli help "+cmd.argv.join(" ")+".");
}
export function validate(op:string,args:Record<string,unknown>){
  const cmd=commands.find(c=>c.name===op);
  if(!cmd)throw new CommandError("UNKNOWN_COMMAND","Unknown command. Run arket-cli help.");
  if(!args||typeof args!=="object"||Array.isArray(args))invalid(cmd,"Expected an object of arguments.");
  for(const [key,value] of Object.entries(args)){
    if(!Object.hasOwn(cmd.params,key))invalid(cmd,"Unexpected argument.");
    if(typeof value!=="string"||!value.trim())invalid(cmd,"Expected a nonempty string for --"+key+".");
    const constraint=rule(cmd,key);
    if(!constraint)continue;
    if("choices" in constraint){
      if(!constraint.choices.includes(value))invalid(cmd,"Choose "+constraint.choices.join(" or ")+" for --"+key+".");
    }else if(!constraint.pattern.test(value)||constraint.valid&&!constraint.valid(value)){
      invalid(cmd,"Invalid --"+key+". "+constraint.issue);
    }
  }
  for(const key of cmd.required)if(!Object.hasOwn(args,key))invalid(cmd,"Missing --"+key+".");
  if(op==="offer.create"&&Object.hasOwn(args,"minimum")&&Number(args.minimum)>Number(args.amount))
    invalid(cmd,"--minimum cannot exceed --amount.");
  return cmd;
}
export function parse(argv:string[]){
  const cmd=shellCommands.find(c=>c.argv.every((word,i)=>word===argv[i]));
  if(!cmd){
    const group=shellCommands.find(c=>c.argv[0]===argv[0]);
    throw new CommandError("UNKNOWN_COMMAND","Unknown command. Run arket-cli help"+(group?" "+group.argv[0]:"")+".");
  }
  const words=argv.slice(cmd.argv.length);
  const args:Fields=Object.create(null);
  while(words.length){
    const token=words.shift()!;
    const option=token.startsWith("--");
    const key=option?token.slice(2):cmd.required.find(key=>!Object.hasOwn(args,key));
    if(!key||!Object.hasOwn(cmd.params,key))invalid(cmd,"Unexpected argument.");
    if(Object.hasOwn(args,key))invalid(cmd,"Repeated --"+key+".");
    const value=option?words.shift():token;
    if(!value||value.startsWith("--"))invalid(cmd,"Missing value for --"+key+".");
    args[key]=value;
  }
  validate(cmd.name,args);
  return {op:cmd.name,args,local:cmd.local};
}
