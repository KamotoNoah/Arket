import {createRoot} from "react-dom/client";
import {useState} from "react";
import {ReceiveCode,ReceiveFeedback} from "../src/wallet/ReceiveCode";
import {RecipientField} from "../src/wallet/RecipientField";
import {showReceiveReceipts} from "../src/wallet/receive-observations";

export const request="bitcoin:?amount=0.00001234&ark=fixture";
function Tools(){
  const [value,setValue]=useState("");
  return <><ReceiveCode value={request}/><RecipientField value={value} onChange={setValue} onBlur={()=>{}} readOnly={false} newLightning/>
    <ReceiveFeedback state={{status:"unlocked",connected:true,accountID:"fixture",receiving:{stage:"Waiting",pendingSats:"200",deposits:[{outpoint:"fixture:0",value:200,confirmed:false}]}}}/>
    <button onClick={()=>showReceiveReceipts("fixture",[1,2].map(n=>({id:String(n),amount:100*n,kind:"Ark transfer",status:"observed",direction:"in"})))}>Observe payments</button></>;
}
export function mount(){createRoot(document.body.appendChild(document.createElement("main"))).render(<Tools/>);}
