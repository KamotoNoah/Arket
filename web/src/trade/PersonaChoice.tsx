import {RotateCw} from "lucide-react";
import { Persona } from "../ui/Persona";
import { freshPersonaAppearance } from "../ui/animals/identity.mjs";
import {Button,HelpTip} from "../ui/controls";
import {feedbackCue} from "../ui/feedback";

export function PersonaChoice({appearance,disabled,onChange,offer}:{
  appearance:string;disabled:boolean;onChange:(appearance:string)=>void;offer?:boolean;
}){
  return <section className="offer-persona-choice" aria-label={offer?"Your name and picture for this offer":"Your name and picture for this trade"}>
    <span className="persona-preview" aria-live="polite" aria-atomic="true">
      <Persona publicKey={appearance} preview tint/>
    </span>
    <div className="help-label">
      <Button variant="quiet" disabled={disabled} onClick={()=>{
        onChange(freshPersonaAppearance(appearance));
        feedbackCue("selection");
      }}><RotateCw aria-hidden="true"/>Change persona</Button>
      <HelpTip label="trade persona">Each trade gets a new name and portrait. You can change them until you confirm.</HelpTip>
    </div>
  </section>;
}
