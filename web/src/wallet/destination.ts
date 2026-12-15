import {ArkAddress,BIP21,Transaction,getNetwork,isValidArkAddress,isLightningInvoice,isBtcAddress} from "@arkade-os/sdk";
import {isValidLnUrl} from "@arkade-os/lnurl-client";
import {hex} from "../protocol";
import {CHAIN} from "../deployment";
import {lightningInvoice} from "./invoice";

export type PaymentDestination={rail:"ark"|"bitcoin"|"lightning";address:string;amount?:string;lnurl?:boolean};
// Parsing grants no spending authority. Each rail still verifies its exact
// consent, network, expiry and current inputs in the existing worker adapter.
export function paymentDestinations(raw:string,ownAddress:string):PaymentDestination[]{
  if(typeof raw!=="string")throw new Error("Paste a complete payment address or Lightning invoice.");
  const value=raw.trim();
  if(!value||value.length>12000)throw new Error("Paste a complete payment address or Lightning invoice.");
  let own:ArkAddress;
  try{own=ArkAddress.decode(ownAddress);}catch{throw new Error("Your wallet is still opening. Try again when its address is ready.");}
  const validate=(address:string,amount?:string):PaymentDestination=>{
    if(isValidArkAddress(address)){
      paymentAddress(address,hex(own.serverPubKey),own.hrp);
      return {rail:"ark",address,amount};
    }
    const invoice=address.replace(/^lightning:/i,"");
    if(isValidLnUrl(invoice) && !amount)return {rail:"lightning",address:invoice,lnurl:true};
    if(isLightningInvoice(invoice)){
      let facts:ReturnType<typeof lightningInvoice>;
      try{facts=lightningInvoice(invoice);}catch{throw new Error("Use a Lightning invoice on your wallet’s network with a whole-sat amount.");}
      if(facts.expiresAt*1000<=Date.now())throw new Error("This Lightning invoice has expired. Ask for a new invoice.");
      if(amount&&amount!==String(facts.amountSats))throw new Error("The invoice and payment request amounts differ.");
      return {rail:"lightning",address:invoice,amount:String(facts.amountSats)};
    }
    if(isBtcAddress(address)){
      withdrawalScript(address);
      return {rail:"bitcoin",address,amount};
    }
    throw new Error("Enter an Ark address, Bitcoin address or Lightning invoice on your wallet’s network.");
  };
  if(/^ark:/i.test(value)){
    const parsed=validate(value.slice(4));
    if(parsed.rail!=="ark")throw new Error("This link needs an Ark address.");
    return [parsed];
  }
  if(!/^bitcoin:/i.test(value))return [validate(value)];
  // The SDK splits on every "?". Only the first separates the address
  // from the query, so preserve later ones as data for both parsers.
  const [base,...parts]=value.split("?");
  const options=parts.join("%3F");
  const {params}=BIP21.parse(base+"?"+options);
  if(params.address){
    const original=base.slice(8);
    // Consent must bind the original script, including case-sensitive base58.
    if(withdrawalScript(original)!==withdrawalScript(params.address))
      throw new Error("This payment link changes its address. Ask for a plain Bitcoin address.");
  }
  // SDK BIP21.parse is intentionally permissive: it drops malformed amounts
  // and overwrites duplicates. Reject these rather than silently changing consent.
  const query=new URLSearchParams(options);
  const keys=[...query.keys()];
  if(new Set(keys).size!==keys.length||keys.some(key=>!["amount","label","message","ark","lightning"].includes(key)))
    throw new Error("This payment request has unsupported or repeated options. Ask for a plain address or invoice.");
  for(const key of ["ark","lightning"]){
    if(query.has(key)&&!params[key])throw new Error("This payment request has an incomplete alternative. Ask for a plain address or invoice.");
  }
  let amount:string|undefined;
  if(query.has("amount")){
    if(!/^(?:[0-9]+(?:\.[0-9]{0,8})?|\.[0-9]{1,8})$/.test(query.get("amount")??""))
      throw new Error("The payment request needs a positive whole-sat amount.");
    const btc=params.amount,sats=typeof btc==="number"?Math.round(btc*100000000):NaN;
    if(!Number.isSafeInteger(sats)||sats<=0||sats>2100000000000000||sats/100000000!==btc)
      throw new Error("The payment request needs a positive whole-sat amount.");
    amount=String(sats);
  }
  const choices:PaymentDestination[]=[];
  for(const [rail,candidate] of [["bitcoin",params.address],["ark",params.ark],["lightning",params.lightning]] as const){
    if(typeof candidate!=="string"||!candidate)continue;
    const parsed=validate(candidate,amount);
    if(parsed.rail!==rail)throw new Error("A payment address does not match its payment method. Ask for a plain address or invoice.");
    choices.push(parsed);
  }
  if(!choices.length)throw new Error("This payment request has no supported destination.");
  return choices;
}

export function paymentAddress(address: string, operator: string, hrp: string) {
  const decoded = ArkAddress.decode(address);
  if (decoded.hrp !== hrp || decoded.version !== 0 || hex(decoded.serverPubKey) !== operator)
    throw new Error("Use an Ark address for this provider and network.");
  return decoded;
}

export function withdrawalScript(address:string){
  try{
    const tx=new Transaction();tx.addOutputAddress(address,1n,getNetwork(CHAIN.sdk));
    return hex(tx.getOutput(0).script!);
  }catch{throw new Error("Financial withdrawal needs a Bitcoin address on your wallet’s network.");}
}
