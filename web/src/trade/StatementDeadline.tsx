import type {ReactNode} from "react";
import {formatWindow} from "../ui/time";

const exactTime = new Intl.DateTimeFormat(undefined,{
  year:"numeric",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",second:"2-digit",timeZoneName:"short",
});

// Only the coordinator's dispute-opening timestamp determines this cutoff.
// Later chat, evidence or escrow revisions must never restart the clock.
export function StatementDeadline({end,now,children,urgent=false}:{
  end:number;now:number;children:ReactNode;urgent?:boolean;
}){
  const date=new Date(end*1000);
  // A newly opened case can render before the room's next clock tick.
  const remaining=Math.min(86400_000,date.getTime()-now);
  const left=remaining<60000?"Less than a minute":formatWindow(Math.ceil(remaining/60000)*60);
  return <div className="statement-time" data-urgent={urgent||remaining<=3600_000||undefined}>
    <strong>Statement deadline · {remaining<=0?"Passed":left+" left"}</strong>
    <time dateTime={date.toISOString()}>{exactTime.format(date)}</time>
    {children}
  </div>;
}
