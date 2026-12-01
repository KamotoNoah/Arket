import {useLayoutEffect,useRef,useState} from "react";
import {ShieldCheck,UserRound,Wallet} from "lucide-react";
import {Persona} from "./Persona";
import {sats} from "../protocol";
import {PlatformMark} from "./Brand";
import {CopyOutpoint} from "./CopyOutpoint";
import {Disclosure,HelpTip} from "./controls";

export type SigningPerson={label:string;publicKey?:string;appearance?:string;service?:boolean;platform?:true};
export type SigningNode={label:string;amount?:string;detail?:string;outpoint?:string;person?:SigningPerson;spendApproval?:{parties:SigningPerson[];help:string}};
export type SigningParty=SigningPerson&{signs:string;when:"now"|"saved"|"later"|"either"};
export type SigningDiagram={inputs:SigningNode[];outputs:SigningNode[];signers:SigningParty[];note?:string;effect?:string;inputLabel?:string;outputLabel?:string;transactionLabel?:string};

function Portrait({person,size=18}:{person?:SigningPerson;size?:number}){
 if(person?.platform)return <PlatformMark/>;
 if(person?.publicKey)return <Persona publicKey={person.publicKey} appearance={person.appearance} name={false} size={size}/>;
 return person?.service?<ShieldCheck aria-hidden="true"/>:person?<UserRound aria-hidden="true"/>:<Wallet aria-hidden="true"/>;
}

// Geometry is local presentation only. ResizeObserver follows the actual blocks,
// including text wrapping; there is no provider, selection or signing work here.
export function SigningFlow({inputs,outputs,signers,note,effect="Approve this plan",inputLabel="VTXO inputs",outputLabel="Outputs",transactionLabel="Sign"}:SigningDiagram){
 const path=useRef<HTMLDivElement>(null),[lines,setLines]=useState<string[]>([]);
 useLayoutEffect(()=>{
  const root=path.current;if(!root)return;
  const draw=()=>{
   const frame=root.getBoundingClientRect(),center=root.querySelector<HTMLElement>(".signing-transaction")?.getBoundingClientRect();
   if(!center||!frame.width)return;
   const centerY=center.top-frame.top+center.height/2;
   const rails=["input","output"].flatMap(side=>{
    const nodes=Array.from(root.querySelectorAll<HTMLElement>(`[data-signing-node="${side}"]`),node=>node.getBoundingClientRect());
    if(!nodes.length)return [];
    const input=side==="input";
    const edgeX=(input?center.left:center.right)-frame.left;
    const nodeEdge=(box:DOMRect)=>(input?box.right:box.left)-frame.left;
    const railX=(edgeX+nodeEdge(nodes[0]))/2;
    const ys=nodes.map(box=>box.top-frame.top+box.height/2);
    const branches=nodes.map((box,index)=>`M${nodeEdge(box)},${ys[index]} H${railX}`);
    return [[`M${edgeX},${centerY} H${railX}`,
     `M${railX},${Math.min(centerY,...ys)} V${Math.max(centerY,...ys)}`,...branches].join(" ")];
   });
   setLines(old=>old.length===rails.length&&old.every((line,i)=>line===rails[i])?old:rails);
  };
  draw();const observer=new ResizeObserver(draw);observer.observe(root);
  root.querySelectorAll<HTMLElement>("[data-signing-node],.signing-transaction").forEach(node=>observer.observe(node));
  return()=>observer.disconnect();
 },[inputs.length,outputs.length,signers.length]);
 const outpointLabel=inputLabel==="Bitcoin inputs"?"Bitcoin input":"VTXO";
 const column=(items:SigningNode[],label:string,input=false)=>{
  const shown=input&&items.length>3?[...items.slice(0,2),{label:`${items.length-2} more inputs`,...(items.slice(2).every(i=>i.amount!==undefined)?{amount:items.slice(2).reduce((sum,i)=>sum+BigInt(i.amount!),0n).toString()}:{}),detail:"Included in this approval"}]:items;
  return <div className="signing-column"><h4>{label}</h4><ul>{shown.map((node,index)=>{
   const content=<span className="signing-block-content">
    <span className="signing-block-heading">{!node.spendApproval&&<Portrait person={node.person}/>}<span>{node.label}</span></span>
    {node.amount!==undefined&&<strong>{sats(node.amount)} <small>sats</small></strong>}
    {node.detail&&<small className="signing-detail">{node.detail}</small>}
   </span>;
   return <li className="signing-block" data-signing-node={input?"input":"output"} key={node.outpoint??index}>
    {node.spendApproval&&<div className="signing-spend-approval" data-paired={node.spendApproval.parties.length===3 || undefined}>
     <span className="signing-spend-parties">{node.spendApproval.parties.map(party=><Portrait key={party.label} person={party} size={16}/>)}</span>
     <HelpTip label="who can spend this output" triggerText={node.spendApproval.parties.length===3?"2 of 3":undefined}>{node.spendApproval.help}</HelpTip>
    </div>}
    {node.outpoint?<CopyOutpoint outpoint={node.outpoint} label={outpointLabel} compact>{content}</CopyOutpoint>:content}
   </li>;
  })}</ul></div>;
 };
 return <figure className="signing-flow" aria-label="Signing overview">
  <div className="signing-path" ref={path}>
   <svg className="signing-connections" aria-hidden="true">{lines.map((line,index)=><path key={index} d={line}/>)}</svg>
   {column(inputs,inputLabel,true)}
   <div className="signing-transaction">
    <HelpTip label="who signs" triggerText={transactionLabel}>
      <strong>{effect}</strong>
      <span className="signing-roles" role="list" aria-label="Who signs">{signers.map((party,index)=><span role="listitem" key={index} data-signing={party.when}>
        <strong>{party.label}</strong> · {party.signs}. {party.when==="now"?"You sign":party.when==="saved"?"Already approved":party.when==="either"?"One trader approves":party.platform?"Automatic co-sign":"Signs later"}.
      </span>)}</span>
      {note&&<span>{note}</span>}
    </HelpTip>
    <div className="signing-seals" aria-label="Signers">{signers.map((party,index)=><span key={index} title={party.label} aria-label={party.label}><Portrait person={party} size={24}/></span>)}</div>
   </div>
   {column(outputs,outputLabel)}
  </div>
  {inputs.length>3&&<Disclosure title={`All ${inputs.length} inputs`}>
    <ul className="signing-input-details">{inputs.map((node,index)=><li key={node.outpoint??index}>
      <span>{node.label}{node.amount!==undefined&&` · ${sats(node.amount)} sats`}</span>
      {node.outpoint&&<CopyOutpoint outpoint={node.outpoint} label={outpointLabel}/>}
    </li>)}</ul>
  </Disclosure>}
 </figure>;
}
