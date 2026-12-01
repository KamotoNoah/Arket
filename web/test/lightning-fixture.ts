import {bech32} from "@scure/base";
import {ArkAddress,SingleKey,MUTINYNET_EMULATOR_PUBKEY,VHTLCV2ContractHandler} from "@arkade-os/sdk";
import {lightningReceiveContract,lightningSendContract,unilateralClaimDelay,LIGHTNING_RECEIVE_PAIR,LIGHTNING_SEND_PAIR,type RfqQuote,type RfqTransport} from "@arkade-os/swap/protocol";
import {lightningInvoice} from "../src/wallet/invoice";
import {hex} from "../src/protocol";

// Synthetic BOLT11 framing only: no Lightning daemon, invoice payment or funds.
// A real payer verifies the signature; the receive gate binds H/amount/expiry.
export function fixtureInvoice(hash:string,amount:number,now=Math.floor(Date.now()/1000),expiry=600) {
  const words=(value:number,length:number)=>Array.from({length},(_,i)=>Math.floor(value/32**(length-i-1))%32);
  const h=bech32.toWords(Uint8Array.from(Buffer.from(hash,"hex")));
  const tag=(type:number,data:number[])=>[type,...words(data.length,2),...data];
  return bech32.encode(`lntbs${amount*10}n`,[...words(now,7),...tag(1,h),...tag(6,words(expiry,expiry>1023?3:2)),...Array(104).fill(0)],20000);
}
export async function lightningSolver(operatorKey:string,exitDelay:number) {
  const solver=SingleKey.fromRandomBytes(),solverKey=await solver.xOnlyPublicKey();
  const receiver=SingleKey.fromRandomBytes(),refund=await receiver.xOnlyPublicKey();
  const server=Uint8Array.from(Buffer.from(operatorKey,"hex"));
  const quotes=new Map<string,{script:Uint8Array;amount:number;id:string;params?:Record<string,string>}>();
  let quoteSeconds=600,sendQuoteSeconds=300,sendFee=100;
  const transport:RfqTransport={async requestQuote(payload){
    if(payload.pair===LIGHTNING_SEND_PAIR){
      const p=payload.profile as {invoice:string;client_refund_pubkey:string;refund_address:string};
      const facts=lightningInvoice(p.invoice),now=Math.floor(Date.now()/1000),refundLocktime=now+10800;
      const script=lightningSendContract({solverPubkey:solverKey,senderPubkey:Uint8Array.from(Buffer.from(p.client_refund_pubkey,"hex")),
        operatorPubkey:server,paymentHash:facts.paymentHash,refundLocktime,claimDelay:unilateralClaimDelay(exitDelay),refundWithoutReceiverDelay:16384,
        emulatorPubkey:Uint8Array.from(Buffer.from(MUTINYNET_EMULATOR_PUBKEY.slice(2),"hex")),
        refundPkScript:ArkAddress.decode(p.refund_address).pkScript,receiverPkScript:new Uint8Array([0x51,0x20,...refund])});
      const quote:RfqQuote={v:1,type:"rfq_quote",rfq_id:String(payload.rfq_id),pair:LIGHTNING_SEND_PAIR,solver_pubkey:hex(solverKey),
        from_amount:facts.amountSats+sendFee,to_amount:facts.amountSats,valid_until:Math.min(now+sendQuoteSeconds,facts.expiresAt),refund_locktime:refundLocktime,
        profile:{receiver_pk_script:hex(new Uint8Array([0x51,0x20,...refund])),refund_without_receiver_delay:16384,
          lockup_address:new ArkAddress(server,script.pkScript.slice(2),"tark").encode()}};
      quotes.set(facts.paymentHash,{script:script.pkScript,amount:Number(quote.from_amount),id:quote.rfq_id,params:VHTLCV2ContractHandler.serializeParams(script.options)});return quote;
    }
    const profile=payload.profile as {payment_hash:string;payout_address:string;payout_pubkey:string};
    const now=Math.floor(Date.now()/1000),refundLocktime=now+3600;
    const script=lightningReceiveContract({solverPubkey:solverKey,operatorPubkey:server,paymentHash:profile.payment_hash,
      payoutPubkey:Uint8Array.from(Buffer.from(profile.payout_pubkey,"hex")),payoutPkScript:ArkAddress.decode(profile.payout_address).pkScript,
      solverRefundPkScript:new Uint8Array([0x51,0x20,...refund]),emulatorPubkey:Uint8Array.from(Buffer.from(MUTINYNET_EMULATOR_PUBKEY.slice(2),"hex")),
      claimDelay:unilateralClaimDelay(exitDelay),refundLocktime});
    const quote:RfqQuote={v:1,type:"rfq_quote",rfq_id:String(payload.rfq_id),pair:LIGHTNING_RECEIVE_PAIR,
      solver_pubkey:hex(solverKey),from_amount:Number(payload.amount),to_amount:Number(payload.amount)-100,
      valid_until:now+quoteSeconds,refund_locktime:refundLocktime,
      profile:{invoice:fixtureInvoice(profile.payment_hash,Number(payload.amount),now),
        solver_refund_pk_script:hex(new Uint8Array([0x51,0x20,...refund])),
        lockup_address:new ArkAddress(server,script.pkScript.slice(2),"tark").encode()}};
    quotes.set(profile.payment_hash,{script:script.pkScript,amount:Number(quote.to_amount),id:quote.rfq_id});
    return quote;
  },async status(){return null;},async close(){}};
  return {transport,quotes,pubkey:hex(solverKey),secretKey:Uint8Array.from(Buffer.from(solver.toHex(),"hex")),emulatorPubkey:"02"+hex(refund),
    sendQuoteTerms(seconds:number,fee:number){sendQuoteSeconds=seconds;sendFee=fee;},
    expireQuoteAfter(seconds:number){quoteSeconds=seconds;}};
}
