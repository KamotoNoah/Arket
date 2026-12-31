import type {PayRequest} from "@arkade-os/lnurl-client";
import {paymentRanges,payer,recipientArk,recipientInvoice} from "./lnurl-payer";
let request:PayRequest|undefined;
self.onmessage=async({data}:{data:{target:string;allowArk:boolean}|{amount:number;rail:"ark"|"lightning"}})=>{
  try{
    if("target" in data){
      request=await payer.resolve(data.target);
      self.postMessage({ranges:paymentRanges(request,data.allowArk)});
    }else if(request)self.postMessage(data.rail==="ark"
      ? {direct:await recipientArk(request,data.amount)}
      : {invoice:await recipientInvoice(request,data.amount)});
  }catch{
    self.postMessage({error:"target" in data?"Could not load this recipient’s payment options.":
      data.rail==="ark"?"The recipient could not supply a matching Ark payment.":"The recipient could not supply a matching Lightning invoice."});
  }
};
