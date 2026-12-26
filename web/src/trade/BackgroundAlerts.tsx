import {useEffect,useState} from "react";
import {Button} from "../ui/controls";
import {pushControls,supportsPush} from "./web-push";

export default function BackgroundAlerts({request}:{request:Parameters<typeof pushControls>[0]}){
  const [controls,setControls]=useState<Awaited<ReturnType<typeof pushControls>>>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  useEffect(()=>{
    if(!supportsPush())return;
    let current=true;
    void pushControls(request).then(value=>{if(current)setControls(value);})
      .catch(()=>{if(current)setMessage("Couldn’t check closed-app alerts. Reopen Trade updates to try again.");});
    return ()=>{current=false;};
  },[request]);
  async function change(){
    if(!controls||busy)return;
    setBusy(true);
    try{
      const enabled=await controls.change();
      setMessage(enabled?"Alerts are on, even when Arket is closed.":"Closed-app alerts are off.");
    }catch{setMessage("Couldn’t change closed-app alerts. Check browser permissions and reopen Trade updates.");}
    finally{setControls(undefined);setBusy(false);}
  }
  if(message)return <p className="caption" role="status">{message}</p>;
  if(!controls)return null;
  return <div className="trade-notification-permission">
    <Button variant="quiet" disabled={busy} onClick={change}>{busy?"Updating…":controls.stale?"Clear expired alerts":
      controls.enabled?"Turn off closed-app alerts":"Alert me when Arket is closed"}</Button>
    <span className="caption">{controls.enabled?"Alerts hide trade details and continue while locked.":
      controls.stale?"Clear the old subscription before enabling alerts again.":
      "Your push provider can link this device to Arket and see when alerts arrive. No trade details are sent. The coordinator saves the push address for 30 days, renewed on use."}</span>
  </div>;
}
