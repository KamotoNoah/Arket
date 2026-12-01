import {useState,useEffect,useRef} from "react";
import {Button,Field,Disclosure} from "../ui/controls";
import {validatePreset,type OfferPreset} from "./presets";

function OfferPresetControls({values,selected,onUse,onSave,onRename,onDelete,onRetry,pending,error,canSave=false}:{values:OfferPreset[];selected:string;onUse:(id:string)=>void;onSave:(name:string)=>void;onRename:(name:string)=>void;onDelete:()=>void;onRetry?:()=>void;pending:boolean;error:string;canSave?:boolean}){
 const [name,setName]=useState("");
 useEffect(()=>{setName(values.find(value=>value.id===selected)?.name??"");},[selected,values]);
 return <div className="offer-presets">
  <Field label="Offer template"><select value={selected} disabled={pending} onChange={event=>onUse(event.target.value)}><option value="">Custom offer</option>{values.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}</select></Field>
  {(canSave||selected)&&<Disclosure title="Manage templates"><div className="form-stack">
    <Field label="Template name"><input value={name} maxLength={64} onChange={event=>setName(event.target.value)}/></Field>
    <div className="action-row">{canSave&&<Button disabled={pending||!name.trim()||values.length>=20} onClick={()=>onSave(name)}>Save preset</Button>}{selected&&<><Button disabled={pending||!name.trim()} onClick={()=>onRename(name)}>Rename</Button><Button disabled={pending} onClick={onDelete}>Delete template</Button></>}</div>
    <p className="caption">Applying a template fills your draft.</p>
  </div></Disclosure>}
  {error&&<p role="status" className="caption">{error}</p>}
  {onRetry&&<Button onClick={onRetry}>Retry templates</Button>}
 </div>;
}

export function OfferPresets({store,visible,methodsReady,draft,apply,initialSelection=""}:{
 store:(values?:OfferPreset[])=>Promise<OfferPreset[]>;
 visible:boolean;
 methodsReady:boolean;
 draft?:Omit<OfferPreset,"id"|"name">;
 apply:(value:OfferPreset)=>void;
 initialSelection?:string;
}){
 const owner=useRef({store});
 if(owner.current.store!==store)owner.current={store};
 const [templates,setTemplates]=useState({owner:owner.current,values:[] as OfferPreset[],selected:"",pending:true,ready:false,error:""});
 const preset=templates.owner===owner.current?templates:{owner:owner.current,values:[],selected:"",pending:true,ready:false,error:""};
 const [reload,setReload]=useState(0);
 useEffect(()=>{
   const current=owner.current;
   let alive=true;
   setTemplates({owner:current,values:[],selected:"",pending:true,ready:false,error:""});
   // The account settings store orders reads after admitted saves across remounts.
   void store().then(values=>{
     if(alive&&owner.current===current)setTemplates({owner:current,values,selected:values.some(value=>value.id===initialSelection)?initialSelection:"",pending:false,ready:true,error:""});
   },()=>{
     if(alive&&owner.current===current)setTemplates({owner:current,values:[],selected:"",pending:false,ready:false,error:"Could not open your saved templates. Retry before editing them."});
   });
   return()=>{alive=false;};
 },[store,reload,initialSelection]);

 async function save(values:OfferPreset[],selected:string){
   if(!preset.ready||preset.pending)return;
   const current=owner.current;
   setTemplates({...preset,pending:true,error:""});
   try{
     const saved=await store(values);
     if(owner.current===current)setTemplates({owner:current,values:saved,selected,pending:false,ready:true,error:""});
   }catch{
     if(owner.current===current)setTemplates({...preset,pending:false,ready:false,error:"Could not save your templates. Reload them before editing. Your offer draft is unchanged."});
   }
 }
 function usePreset(id:string){
   try{
     if(id)apply(validatePreset(preset.values.find(value=>value.id===id)!));
     setTemplates({...preset,selected:id,error:""});
   }catch(error){setTemplates({...preset,error:(error as Error).message});}
 }
 function saveDraft(name:string){
   if(!draft)return;
   try{
     const value=validatePreset({...draft,id:crypto.randomUUID(),name});
     void save([...preset.values,value],value.id);
   }catch(error){setTemplates({...preset,error:(error as Error).message});}
 }
 if(!visible)return null;
 return <OfferPresetControls values={preset.values} selected={preset.selected} canSave={!!draft}
   pending={preset.pending||!preset.ready||!methodsReady} error={preset.error} onUse={usePreset}
   onRetry={!preset.ready&&!preset.pending?()=>setReload(value=>value+1):undefined}
   onSave={saveDraft}
   onRename={name=>void save(preset.values.map(value=>value.id===preset.selected?{...value,name}:value),preset.selected)}
   onDelete={()=>void save(preset.values.filter(value=>value.id!==preset.selected),"")}/>;
}
