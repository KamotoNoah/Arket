import { verifyWalletStartup, webRelease } from "./release";
import { type ReactElement, lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { followHelpLink, helpRoute, watchHelp, useHelpDialog, returnToArket } from "./help/navigation";
import { StartupError } from "./ui/StartupError";
import { watchInstallation } from "./installation";
import "./ui/app.css";

function HelpUnavailable() {
  const dialog = useHelpDialog();
  return <dialog ref={dialog} className="dialog" aria-label="Arket Help Center"
    onCancel={event => { event.preventDefault(); returnToArket(); }}>
    <div className="dialog-body">
      <h2>Help Center unavailable</h2>
      <p role="alert">Could not load Help. You can return to Arket without losing your place.</p>
      <button className="button button-primary" onClick={returnToArket}>Return to Arket</button>
    </div>
  </dialog>;
}

const HelpCenter = lazy(() => import("./help/HelpCenter").catch(() => ({default: HelpUnavailable})));

function Entry() {
  const guide = useSyncExternalStore(watchHelp, helpRoute);
  // Show setup as soon as the module arrives, without waiting for a Suspense retry.
  // Direct Help links skip the wallet. Later visits to Help keep its drafts mounted.
  const [wallet, setWallet] = useState<ReactElement>();
  useEffect(() => {
    if (guide !== undefined || wallet) return;
    void import("./start").then(
      ({default: Wallet}) => setWallet(<Wallet />),
      () => setWallet(<StartupError message="Could not load the wallet. Check your connection and retry." />),
    );
  }, [guide, wallet]);

  return <div onClick={followHelpLink}>
    {wallet ?? (guide === undefined && <p className="startup loading-status" role="status">Opening your wallet…</p>)}
    {guide !== undefined && <Suspense fallback={<p className="loading-status" role="status">Opening Help Center…</p>}>
      <HelpCenter route={guide} />
    </Suspense>}
  </div>;
}

if (import.meta.env.MODE !== "native") {
  watchInstallation();
  // A cold or locked window defers opening the inbox until normal unlock.
  try{
    navigator.serviceWorker?.addEventListener("message",event=>{
      if(event.origin===location.origin&&event.data==="arket-trades-inbox")location.hash="updates";
    });
  }catch{/* Private browsing may deny service worker access. */}
}
const root = createRoot(document.getElementById("root")!);
if (webRelease) root.render(<p className="startup loading-status" role="status">Checking the coordinator…</p>);
void verifyWalletStartup(location.href).then(
  () => root.render(<Entry />),
  error => root.render(<StartupError message={error instanceof Error ? error.message : "Could not verify the coordinator."} />),
);
