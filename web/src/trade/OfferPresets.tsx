import {useState,useEffect,useRef} from "react";
import {Save} from "lucide-react";
import {Button,Dialog,Field} from "../ui/controls";
import {validatePreset,type OfferPreset} from "./presets";

function OfferPresetControls({values,selected,onUse,onSave,onRename,onDelete,onRetry,onNew,pending,error,canSave=false}:{values:OfferPreset[];selected:string;onUse:(id:string)=>boolean;onSave:(name:string)=>Promise<boolean>;onRename:(id:string,name:string)=>Promise<boolean>;onDelete:(id:string)=>Promise<boolean>;onRetry?:()=>void;onNew?:()=>void;pending:boolean;error:string;canSave?:boolean}){
 const [saving,setSaving]=useState(false),[managing,setManaging]=useState(false);
 const [name,setName]=useState(""),[editingName,setEditingName]=useState("");
 const [editing,setEditing]=useState<string>();
 const active=values.find(value=>value.id===(editing??selected));
 useEffect(()=>{setEditingName(active?.name??"");},[active]);
 const hasPresets=values.length>0;
 if(!hasPresets&&!canSave&&!managing&&!error)return null;
 const saveAction=canSave&&<Button className="preset-save" disabled={pending||values.length>=20}
   aria-expanded={saving} onClick={()=>{setName("");setSaving(!saving);}}>
   <Save aria-hidden="true"/> {hasPresets?"Save preset":"Save this order as preset"}
 </Button>;
 return <section className="offer-presets" aria-label="Offer presets">
  {hasPresets?<div className="preset-toolbar">
    <Field label="Offer template">
      <select aria-label="Offer template" value={selected} disabled={pending} onChange={event=>onUse(event.target.value)}>
        <option value="">Custom offer</option>
        {values.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}
      </select>
    </Field>
    <div className="preset-actions">
      {saveAction}
      <Button variant="quiet" onClick={()=>{setEditing(undefined);setManaging(true);}}>Manage templates</Button>
    </div>
  </div>:saveAction}
  {saving&&canSave&&<div className="preset-inline">
    <Field label="Template name"><input value={name} maxLength={64} onChange={event=>setName(event.target.value)}/></Field>
    <Button variant="primary" disabled={pending||!name.trim()||values.length>=20}
      onClick={()=>void onSave(name).then(saved=>{if(saved)setSaving(false);})}>Save</Button>
  </div>}
  {!managing&&error&&<p role="status" className="caption">{error}</p>}
  {!managing&&onRetry&&<Button onClick={onRetry}>Retry templates</Button>}
  <Dialog open={managing} onClose={()=>setManaging(false)} title="Offer presets">
    <div className="preset-manager">
      {(canSave||onNew)&&<Button variant="quiet" disabled={pending||values.length>=20}
        onClick={()=>{
          setManaging(false);
          if(canSave){setName("");setSaving(true);}
          else onNew?.();
        }}>New preset</Button>}
      {values.length?<ul className="preset-list">{values.map(value=><li key={value.id}>
        <div><strong>{value.name}</strong><small>{value.role==="buyer"?"Buy":"Sell"} · {value.minimum}{value.range?`–${value.maximum}`:""} {value.currency}</small></div>
        <Button variant="quiet" disabled={pending} aria-label={`Use ${value.name}`} onClick={()=>{if(onUse(value.id))setManaging(false);}}>Use</Button>
        <Button variant="quiet" disabled={pending} aria-label={`Edit ${value.name}`} onClick={()=>setEditing(value.id)}>Edit</Button>
      </li>)}</ul>:!pending&&<p className="caption">No saved presets. Save an offer’s terms from the review step.</p>}
      {active&&<div className="preset-edit">
        <Field label="Template name"><input value={editingName} maxLength={64} onChange={event=>setEditingName(event.target.value)}/></Field>
        <div className="preset-actions">
          <Button disabled={pending||!editingName.trim()} onClick={()=>void onRename(active.id,editingName)}>Rename</Button>
          <Button variant="quiet" disabled={pending} onClick={()=>void onDelete(active.id)}>Delete template</Button>
        </div>
      </div>}
      {error&&<p role="status" className="caption">{error}</p>}
      {onRetry&&<Button onClick={onRetry}>Retry templates</Button>}
    </div>
  </Dialog>
 </section>;

}

export function OfferPresets({store,visible,methodsReady,draft,apply,onNew,initialSelection=""}:{
 store:(values?:OfferPreset[])=>Promise<OfferPreset[]>;
 visible:boolean;
 methodsReady:boolean;
 draft?:Omit<OfferPreset,"id"|"name">;
 apply:(value:OfferPreset)=>void;
 onNew?:()=>void;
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
   if(!preset.ready||preset.pending)return false;
   const current=owner.current;
   setTemplates({...preset,pending:true,error:""});
   try{
     const saved=await store(values);
     if(owner.current!==current)return false;
     setTemplates({owner:current,values:saved,selected,pending:false,ready:true,error:""});
     return true;
   }catch{
     if(owner.current===current)setTemplates({...preset,pending:false,ready:false,error:"Could not save your templates. Reload them before editing. Your offer draft is unchanged."});
     return false;
   }
 }
 function usePreset(id:string){
   try{
     if(id)apply(validatePreset(preset.values.find(value=>value.id===id)!));
     setTemplates({...preset,selected:id,error:""});
     return true;
   }catch(error){setTemplates({...preset,error:(error as Error).message});return false;}
 }
 async function saveDraft(name:string){
   if(!draft)return false;
   try{
     const value=validatePreset({...draft,id:crypto.randomUUID(),name});
     return await save([...preset.values,value],value.id);
   }catch(error){setTemplates({...preset,error:(error as Error).message});return false;}
 }
 if(!visible)return null;
 return <OfferPresetControls values={preset.values} selected={preset.selected} canSave={!!draft}
   onNew={onNew} pending={preset.pending||!preset.ready||!methodsReady} error={preset.error} onUse={usePreset}
   onRetry={!preset.ready&&!preset.pending?()=>setReload(value=>value+1):undefined}
   onSave={saveDraft}
   onRename={(id,name)=>save(preset.values.map(value=>value.id===id?{...value,name}:value),preset.selected)}
   onDelete={id=>save(preset.values.filter(value=>value.id!==id),id===preset.selected?"":preset.selected)}/>;
}
