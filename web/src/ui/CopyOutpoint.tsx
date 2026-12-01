import {useId,useState,type ReactNode} from "react";
import {Check,Copy} from "lucide-react";

export function CopyOutpoint({outpoint,label="VTXO",compact=false,children}:{outpoint:string;label?:string;compact?:boolean;children?:ReactNode}) {
  const [status,setStatus]=useState<"copied"|"failed">();
  const description=useId();
  const colon=outpoint.lastIndexOf(":");
  const short=colon>6?`${outpoint.slice(0,6)}…${outpoint.slice(colon)}`:outpoint;
  return <div className="outpoint-copy">
    <button type="button" className="outpoint-button" data-compact={compact||undefined} aria-label={`Copy ${label} outpoint ${outpoint}`} aria-describedby={children?description:undefined} title={outpoint} onClick={async()=>{
      try {
        await navigator.clipboard.writeText(outpoint);
        setStatus("copied");
      } catch {
        setStatus("failed");
      }
    }}>
      {children&&<span className="outpoint-description" id={description}>{children}</span>}
      <code>{compact?short:outpoint}</code>
      {status==="copied"?<Check aria-hidden="true"/>:<Copy aria-hidden="true"/>}
    </button>
    <span role="status" className="sr-only">{status==="copied"?"Outpoint copied":status==="failed"?"Copy unavailable. Select and copy the full outpoint.":""}</span>
    {status==="failed"&&<code className="outpoint-manual">{outpoint}</code>}
  </div>;
}
