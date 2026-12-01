import {lazy,Suspense} from "react";
import type {SigningNode} from "../ui/SigningFlow";
const SigningFlow=lazy(()=>import("../ui/SigningFlow").then(module=>({default:module.SigningFlow})));

export function WalletSigningReview({account,inputs,outputs,inputLabel="VTXO inputs",effect="Approve payment",note}:{account?:string;inputs?:{outpoint:string;value:string}[];outputs:SigningNode[];inputLabel?:string;effect?:string;note?:string}){
 const you={label:"You",publicKey:account};
 return <Suspense fallback={<p role="status">Loading signing overview…</p>}><SigningFlow inputLabel={inputLabel} outputLabel="Outputs & fees" effect={effect}
  inputs={inputs?inputs.map((input,index)=>({label:`${inputLabel==="Bitcoin inputs"?"Bitcoin input":"VTXO"} ${index+1}`,amount:input.value,outpoint:input.outpoint,person:you})):
    [{label:"Your wallet VTXOs",detail:"Selected after approval",person:you}]}
  outputs={outputs} signers={[{...you,signs:effect,when:"now"}]}
  note={note??(!inputs?"Only eligible inputs are used. Any change returns to your wallet.":undefined)}/></Suspense>;
}
