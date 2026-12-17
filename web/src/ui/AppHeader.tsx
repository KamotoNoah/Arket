import type {ReactNode} from "react";
import {Brand} from "./Brand";
import {NetworkLabel} from "./NetworkLabel";
import {TorConnection} from "./TorConnection";
import {HelpMenu} from "../help/HelpMenu";
import {ConnectionSettings} from "../ConnectionChoice";
import {mobileShell} from "../installed";
import type {TorRoute} from "../wallet/types";

export function AppHeader({online,torRoute,onHome,children}:{
  online:boolean;torRoute?:TorRoute;onHome?:()=>void;children?:ReactNode;
}){
  const connection=import.meta.env.MODE==="native"&&torRoute&&<TorConnection route={torRoute} online={online}/>;
  return <>
    <a className="skip-navigation" href="#main-content">Skip to content</a>
    <header className="shell-topbar">
      <a className="brand" href="#" onClick={event=>{event.preventDefault();onHome?.();}}><Brand/></a>
      <NetworkLabel/>
      {onHome&&connection}
      <div className="account-controls">
        {children??<><HelpMenu/>{connection}</>}
      </div>
    </header>
    {import.meta.env.MODE==="native"&&!mobileShell&&<ConnectionSettings nativeMenu/>}
  </>;
}
