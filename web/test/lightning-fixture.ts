import {bech32} from "@scure/base";
import {sha256} from "@noble/hashes/sha2.js";
import {ripemd160} from "@noble/hashes/legacy.js";
import {
  ArkAddress,SingleKey,UnifiedHTLC,ArkadeContractHandler,Wallet,MnemonicIdentity,RestOperatorProvider,
  RestIndexerProvider,InMemoryWalletRepository,InMemoryContractRepository,InMemoryBatchRegistrationRepository,
} from "@arkade-os/sdk";
import {unilateralClaimDelay,LIGHTNING_RECEIVE_PAIR,LIGHTNING_SEND_PAIR,type RfqQuote,type RfqTransport} from "@arkade-os/swap/protocol";
import {lightningInvoice} from "../src/wallet/invoice";
import {hex} from "../src/protocol";
import {fixtureHtlcVersion} from "./swap-record";

// Synthetic BOLT11 framing only: no Lightning daemon, invoice payment or funds.
// A real payer verifies the signature; the receive gate binds H/amount/expiry.
export function fixtureInvoice(hash:string,amount:number,now=Math.floor(Date.now()/1000),expiry=600,metadata?:string) {
  const words=(value:number,length:number)=>Array.from({length},(_,i)=>Math.floor(value/32**(length-i-1))%32);
  const h=bech32.toWords(Uint8Array.from(Buffer.from(hash,"hex")));
  const tag=(type:number,data:number[])=>[type,...words(data.length,2),...data];
  const description=metadata===undefined?[]:tag(23,bech32.toWords(sha256(new TextEncoder().encode(metadata))));
  return bech32.encode(`lntbs${amount*10}n`,[...words(now,7),...tag(1,h),...tag(6,words(expiry,expiry>1023?3:2)),...description,...Array(104).fill(0)],20000);
}
const soloRefundDelay=16384;
export function fixtureHtlc(p:{
  operatorKey:Uint8Array;sender:Uint8Array;receiver:Uint8Array;paymentHash:string;amount:number;
  senderPkScript:Uint8Array;receiverPkScript:Uint8Array;refundLocktime:number;exitDelay:number;
}){
  const program=(script:Uint8Array)=>{
    if(script.length!==34||script[0]!==0x51||script[1]!==0x20)throw Error("Expected a Taproot destination");
    return script.slice(2);
  };
  const claimDelay={type:"seconds" as const,value:BigInt(unilateralClaimDelay(p.exitDelay))};
  return UnifiedHTLC.script({rail:"arkade",sender:p.sender,receiver:p.receiver,operatorKey:p.operatorKey,
    preimageHash:ripemd160(Buffer.from(p.paymentHash,"hex")),refundLocktime:BigInt(p.refundLocktime),
    claimDelay,jointRefundDelay:claimDelay,soloRefundDelay:{type:"seconds",value:BigInt(soloRefundDelay)},
    senderScript:program(p.senderPkScript),receiverScript:program(p.receiverPkScript),minClaimSat:BigInt(p.amount),claimFeeCapSat:0n});
}
export function fixtureHtlcParams(script:ReturnType<typeof UnifiedHTLC.script>){
  return ArkadeContractHandler.serializeParams({program:script.program,args:script.args,...script.keys});
}
export async function lightningSolver(operatorKey:string,exitDelay:number) {
  const solver=SingleKey.fromRandomBytes(),solverKey=await solver.xOnlyPublicKey();
  const receiver=SingleKey.fromRandomBytes(),refund=await receiver.xOnlyPublicKey();
  const server=Uint8Array.from(Buffer.from(operatorKey,"hex"));
  const quotes=new Map<string,{script:Uint8Array;amount:number;id:string;params?:Record<string,string>}>();
  let quoteSeconds=600,sendQuoteSeconds=300,sendFee=100;
  const transport:RfqTransport={async requestQuote(payload){
    if(!Array.isArray(payload.contract_versions)||!payload.contract_versions.includes(fixtureHtlcVersion))
      throw Error("Missing unified HTLC negotiation");
    if(payload.pair===LIGHTNING_SEND_PAIR){
      const p=payload.profile as {invoice:string;client_refund_pubkey:string;refund_address:string};
      const facts=lightningInvoice(p.invoice),now=Math.floor(Date.now()/1000),refundLocktime=now+10800;
      const amount=facts.amountSats+sendFee,receiverPkScript=new Uint8Array([0x51,0x20,...refund]);
      const script=fixtureHtlc({receiver:solverKey,sender:Uint8Array.from(Buffer.from(p.client_refund_pubkey,"hex")),
        operatorKey:server,paymentHash:facts.paymentHash,refundLocktime,exitDelay,amount,
        senderPkScript:ArkAddress.decode(p.refund_address).pkScript,receiverPkScript});
      const quote:RfqQuote={v:1,type:"rfq_quote",rfq_id:String(payload.rfq_id),pair:LIGHTNING_SEND_PAIR,solver_pubkey:hex(solverKey),
        from_amount:amount,to_amount:facts.amountSats,valid_until:Math.min(now+sendQuoteSeconds,facts.expiresAt),refund_locktime:refundLocktime,
        contract_version:fixtureHtlcVersion,profile:{amount:String(amount),receiver_pk_script:hex(receiverPkScript),refund_without_receiver_delay:soloRefundDelay,
          lockup_address:script.address("tark",server).encode()}};
      quotes.set(facts.paymentHash,{script:script.pkScript,amount,id:quote.rfq_id,params:fixtureHtlcParams(script)});return quote;
    }
    const profile=payload.profile as {payment_hash:string;payout_address:string;payout_pubkey:string};
    const now=Math.floor(Date.now()/1000),refundLocktime=now+3600;
    const amount=Number(payload.amount)-100,senderPkScript=new Uint8Array([0x51,0x20,...refund]);
    const script=fixtureHtlc({sender:solverKey,operatorKey:server,paymentHash:profile.payment_hash,
      receiver:Uint8Array.from(Buffer.from(profile.payout_pubkey,"hex")),receiverPkScript:ArkAddress.decode(profile.payout_address).pkScript,
      senderPkScript,exitDelay,refundLocktime,amount});
    const quote:RfqQuote={v:1,type:"rfq_quote",rfq_id:String(payload.rfq_id),pair:LIGHTNING_RECEIVE_PAIR,
      solver_pubkey:hex(solverKey),from_amount:Number(payload.amount),to_amount:amount,
      valid_until:now+quoteSeconds,refund_locktime:refundLocktime,contract_version:fixtureHtlcVersion,
      profile:{amount:String(amount),refund_without_receiver_delay:soloRefundDelay,invoice:fixtureInvoice(profile.payment_hash,Number(payload.amount),now),
        solver_refund_pk_script:hex(senderPkScript),lockup_address:script.address("tark",server).encode()}};
    quotes.set(profile.payment_hash,{script:script.pkScript,amount,id:quote.rfq_id});
    return quote;
  },async status(){return null;},async close(){}};
  return {transport,quotes,pubkey:hex(solverKey),secretKey:Uint8Array.from(Buffer.from(solver.toHex(),"hex")),
    sendQuoteTerms(seconds:number,fee:number){sendQuoteSeconds=seconds;sendFee=fee;},
    expireQuoteAfter(seconds:number){quoteSeconds=seconds;}};
}

export function lightningClientOptions(solver:Awaited<ReturnType<typeof lightningSolver>>,minimum=330) {
  return {
    restoreFamilies:["rfq"],policy:{drive:"manual"},
    discovery:{network:"mutinynet",snapshot:[{
      solver:"fixture-ln",source:"fixture",sourceType:"local",
      base_asset:{id:"arkade:mutinynet/slip44:1",name:"Bitcoin",ticker:"BTC",decimals:8},
      quote_asset:{id:"bolt11:mutinynet/slip44:1",name:"Bitcoin",ticker:"BTC",decimals:8},
      fee_bps:100,min_base_amount:"330",max_base_amount:"100000",min_quote_amount:String(minimum),max_quote_amount:"100000",
      discovery_pubkey:solver.pubkey,transports:{nostr:{relays:["wss://fixture.invalid"]}},
    }]},
    transportFor:()=>Object.assign(solver.transport,{attestedResponder:solver.pubkey}),
    corridors:{lightning:{decode:lightningInvoice}},
  } satisfies Pick<import("@arkade-os/swap").SwapClientConfig,"restoreFamilies"|"policy"|"discovery"|"transportFor"|"corridors">;
}

// Produce the same durable record as an SDK client that already accepted a
// receive quote. Browser recovery tests start from this record. Newly issued
// invoices in the product use the separate LNURL route.
export async function acceptedReceiveRecord(phrase:string,providerURL:string,solver:Awaited<ReturnType<typeof lightningSolver>>,amount:number){
  const {InMemoryAssetSwapRepository,createSwapClient}=await import("@arkade-os/swap");
  const {arkOnly}=await import("../src/wallet/ark");
  const wallet=await Wallet.create({identity:MnemonicIdentity.fromMnemonic(phrase,{isMainnet:false}),walletMode:"hd",settlementConfig:false,
    manualOnchainSync:true,oneShotSubmit:false,operatorProvider:new RestOperatorProvider(providerURL),indexerProvider:new RestIndexerProvider(providerURL),
    onchainProvider:arkOnly,storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
  const repository=new InMemoryAssetSwapRepository();
  const client=createSwapClient({wallet,repository,...lightningClientOptions(solver)});
  try{
    const quote=await client.quote({via:"lightning",amount:BigInt(amount),amountOn:"give"});
    await client.accept(quote);
    const record=await repository.getSwapRecord(quote.id);
    if(record?.family!=="rfq"||record.artifact?.kind!=="invoice")throw Error("Fixture receive quote has no saved invoice");
    return {record,invoice:record.artifact.bolt11};
  }finally{await client[Symbol.asyncDispose]();await wallet.dispose();}
}
