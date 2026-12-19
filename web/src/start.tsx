import {Component,lazy,Suspense,useState,useLayoutEffect,useEffect} from "react";
import {StartupError} from "./ui/StartupError";
import {AppHeader} from "./ui/AppHeader";
import {DesktopActions} from "./ui/DesktopActions";
import {TorSplash,useTorBootstrap} from "./ui/TorSplash";
import {useWallet,useOnline,wallet} from "./wallet/client";
import {useWalletAccess} from "./wallet/WalletAccess";
import {desktopShell,mobileShell} from "./installed";
import {forgetPlace} from "./trade/mobile-return";
import "./connection.css";
import "./ui/onboarding.css";

const Session = lazy(()=>import("./main"));

// A deployment can retire an open tab's lazy chunks. Do not leave a
// signing session behind an empty screen or repeat the interrupted action.
export default class Wallet extends Component {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  componentDidCatch(){wallet.lock();}
  render(){
    return this.state.failed
      ? <StartupError message="Could not open this screen. The wallet is locked. After reopening, check the status before repeating any action."/>
      : <WalletScreen/>;
  }
}

function WalletScreen(){
  const online=useOnline();
  const identity=useWallet();
  // Start opening alongside the lazy session bundle, even on a cold launch.
  useEffect(()=>{
    if(online&&identity.status==="unlocked")void wallet.prepare();
  },[identity.status,identity.sessionActor,online]);
  const {torRoute}=identity;
  const bootstrap=useTorBootstrap(torRoute);
  const [hideAmounts,setHideAmounts]=useState(false);
  const ready=!torRoute||bootstrap.ready;
  const {setup,enrollment,dismissRestore}=useWalletAccess(identity,ready);
  useLayoutEffect(()=>{
    if(!identity.loggingOut&&identity.status!=="empty")return;
    if(mobileShell)forgetPlace();
    else if(window.history.state?.walletDestination){
      const {walletDestination,...rest}=window.history.state;
      window.history.replaceState(rest,"");
    }
  },[identity.loggingOut,identity.status]);
  if(import.meta.env.MODE==="native"&&torRoute&&!ready&&identity.status!=="unavailable")
    return <TorSplash route={torRoute} report={bootstrap.report} online={online}/>;
  if(setup)return <div className="app-shell is-onboarding" data-application data-diagnostic-page="Home" data-coordinator-connected={false}>
    {import.meta.env.MODE==="native"&&desktopShell&&<DesktopActions unlocked={false} attention={false} navigate={()=>{}}/>}
    <AppHeader online={online} torRoute={torRoute}/>
    <main id="main-content" tabIndex={-1} aria-label="Home" className="shell-content"><div>{setup}</div></main>
  </div>;
  return <Suspense fallback={<p className="loading-status" role="status">Opening your wallet…</p>}>
    <Session identity={identity} online={online} dismissRestore={dismissRestore}
      hideHomeAmounts={hideAmounts} onToggleAmounts={()=>setHideAmounts(value=>!value)}/>
    {enrollment}
  </Suspense>;
}

if(new URLSearchParams(location.search).get('diagnostics')==='1')
  await import('./diagnostics/client').then(module=>module.installDiagnostics());
