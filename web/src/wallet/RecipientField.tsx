import {useEffect,useId,useRef,useState} from "react";
import {ClipboardPaste,ScanLine} from "lucide-react";
import {Button} from "../ui/controls";

type Detector={detect:(source:HTMLVideoElement)=>Promise<{rawValue:string}[]>};
type DetectorAPI={new(options:{formats:string[]}):Detector;getSupportedFormats:()=>Promise<string[]>};
const barcode=()=>(globalThis as typeof globalThis&{BarcodeDetector?:DetectorAPI}).BarcodeDetector;

// Camera ownership is confined to this explicit input tool. It cannot dispatch
// a payment; a result goes through the same destination parser as typed text.
function Camera({onRead,onError,onClose}:{onRead:(value:string)=>void;onError:()=>void;onClose:()=>void}){
  const video=useRef<HTMLVideoElement>(null);
  useEffect(()=>{
    let closed=false,stream:MediaStream|undefined,frame=0;
    const stop=()=>{cancelAnimationFrame(frame);stream?.getTracks().forEach(track=>track.stop());};
    void (async()=>{
      try{
        const API=barcode();
        const formats=await API?.getSupportedFormats().catch(():string[]=>[]);
        const detector=API&&formats?.includes("qr_code")?new API({formats:["qr_code"]}):undefined;
        const decode=detector?undefined:(await import("jsqr")).default;
        const canvas=decode?document.createElement("canvas"):undefined;
        const context=canvas?.getContext("2d",{willReadFrequently:true});
        if(closed)return;
        let lastRead=-Infinity;
        stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:"environment"},audio:false});
        if(closed){stop();return;}
        video.current!.srcObject=stream;
        await video.current!.play();
        const read=async()=>{
          if(closed)return;
          try{
            const source=video.current!;
            let value:string|undefined;
            if(source.readyState>=2&&performance.now()-lastRead>=120){
              lastRead=performance.now();
              if(detector)value=(await detector.detect(source))[0]?.rawValue;
              else if(canvas&&context&&decode&&source.videoWidth&&source.videoHeight){
                const scale=Math.min(1,800/Math.max(source.videoWidth,source.videoHeight));
                canvas.width=Math.max(1,Math.round(source.videoWidth*scale));
                canvas.height=Math.max(1,Math.round(source.videoHeight*scale));
                context.drawImage(source,0,0,canvas.width,canvas.height);
                value=decode(context.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height)?.data;
              }
            }
            if(closed)return;
            if(value){stop();onRead(value);return;}
            frame=requestAnimationFrame(()=>void read());
          }catch{if(!closed){stop();onError();}}
        };
        await read();
      }catch{if(!closed){stop();onError();}}
    })();
    return ()=>{closed=true;stop();};
  },[]);
  return <div className="recipient-camera" role="group" aria-label="Scan payment QR code">
    <video ref={video} muted playsInline aria-label="Camera preview"/>
    <p className="caption">Point your camera at a payment QR code.</p>
    <Button variant="quiet" onClick={onClose}>Stop scanning</Button>
  </div>;
}

export function RecipientField({value,onChange,onBlur,readOnly,newLightning}:{value:string;onChange:(value:string)=>void;onBlur:()=>void;readOnly:boolean;newLightning:boolean}){
  const id=useId(),input=useRef<HTMLInputElement>(null);
  const [canScan,setCanScan]=useState(false),[scanning,setScanning]=useState(false),[error,setError]=useState("");
  const current=useRef({value,readOnly});current.current={value,readOnly};
  const mounted=useRef(true);
  useEffect(()=>{
    mounted.current=true;
    setCanScan(typeof navigator.mediaDevices?.getUserMedia==="function");
    return ()=>{mounted.current=false;};
  },[]);
  function accept(text:string){
    setScanning(false);setError("");onChange(text.trim());input.current?.focus({preventScroll:true});
  }
  async function paste(){
    const original=current.current.value;
    try{
      if(!navigator.clipboard?.readText)throw new Error("Clipboard unavailable");
      const text=await navigator.clipboard.readText();
      if(!mounted.current||current.current.readOnly||current.current.value!==original)return;
      if(!text.trim()){setError("The clipboard is empty. You can type a recipient instead.");return;}
      accept(text);
    }catch{
      if(mounted.current)setError("Clipboard access is unavailable. Paste into Recipient or type it instead.");
    }
  }
  return <div className="form-field">
    <div className="recipient-label">
      <label htmlFor={id}>Recipient</label>
      <div className="action-row">
        <Button variant="quiet" disabled={readOnly} onClick={()=>void paste()}><ClipboardPaste size={16} aria-hidden="true"/>Paste</Button>
        {canScan&&<Button variant="quiet" disabled={readOnly} onClick={()=>{setError("");setScanning(true);}}><ScanLine size={16} aria-hidden="true"/>Scan</Button>}
      </div>
    </div>
    <input ref={input} id={id} value={value} readOnly={readOnly} onBlur={onBlur}
      onChange={event=>{setScanning(false);setError("");onChange(event.target.value);}}
      autoComplete="off" spellCheck={false} placeholder="Address or invoice" aria-describedby={`${id}-hint${error?` ${id}-error`:""}`}/>
    <small id={`${id}-hint`}>{newLightning?"Ark or Bitcoin address, Lightning invoice, Lightning address or LNURL.":"Ark or Bitcoin address."}</small>
    {error&&<p id={`${id}-error`} className="caption" role="alert">{error}</p>}
    {scanning&&<Camera onRead={accept} onError={()=>{setScanning(false);setError("Camera access or QR scanning is unavailable. Paste or type the recipient instead.");}} onClose={()=>setScanning(false)}/>}
  </div>;
}
