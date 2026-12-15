import {RotateCw} from "lucide-react";
import {Persona,freshPersonaAppearance} from "../ui/Persona";
import {Button} from "../ui/controls";
import {feedbackCue} from "../ui/feedback";

export function PersonaChoice({appearance,disabled,onChange,offer}:{
  appearance:string;disabled:boolean;onChange:(appearance:string)=>void;offer?:boolean;
}){
  return <section className="offer-persona-choice" aria-label={offer?"Your name and picture for this offer":"Your name and picture for this trade"}>
    <span className="persona-preview" aria-live="polite" aria-atomic="true">
      <Persona publicKey={appearance} appearance={appearance} tint/>
    </span>
    <Button variant="quiet" disabled={disabled} onClick={()=>{
      onChange(freshPersonaAppearance());
      feedbackCue("selection");
    }}><RotateCw aria-hidden="true"/>Change persona</Button>
    <p className="caption">Each trade gets a new name and portrait. Your standing stays with you.</p>
  </section>;
}
