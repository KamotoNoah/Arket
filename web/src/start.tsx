import {lazy,Suspense,useState,useLayoutEffect,useSyncExternalStore} from "react";
import {AppHeader} from "./ui/AppHeader";
import {DesktopActions} from "./ui/DesktopActions";
import {Brand} from "./ui/Brand";
import {NetworkLabel} from "./ui/NetworkLabel";
import {TorSplash,useTorBootstrap} from "./ui/TorSplash";
import {useWallet} from "./wallet/client";
import {useWalletAccess} from "./wallet/WalletAccess";
import {desktopShell,mobileShell} from "./installed";
import {forgetPlace} from "./trade/mobile-return";
import "./connection.css";
import "./ui/onboarding.css";

const Session = lazy(()=>import("./main"));
const Arbiter = lazy(() =>
  import("./trade/Arbiter").then((module) => ({ default: module.Arbiter })),
);
// Connection display reads the browser's current fact, separately from the
// coordinator stream. It grants no spending authority and schedules no work.
function watchNetwork(changed: () => void) {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
}
const browserOnline = () => navigator.onLine;

function Wallet(){
  const online=useSyncExternalStore(watchNetwork,browserOnline);
  const identity=useWallet();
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
  if(import.meta.env.MODE==="native"&&torRoute&&!ready)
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
const administration = ["#admin", "#arbiter"].includes(location.hash);
export default function Arket() {
  return administration ? (
        <Suspense
          fallback={
            <div className="arbiter-page">
              <header className="shell-topbar">
                <a className="brand" href="/">
                  <Brand/>
                </a>
                <NetworkLabel administration/>
              </header>
              <main>
                <header className="page-title">
                  <h1>Administration</h1>
                </header>
                <p className="loading-status" role="status">
                  Opening administration…
                </p>
              </main>
            </div>
          }
        >
          <Arbiter />
        </Suspense>
      ) : <Wallet />;
}
