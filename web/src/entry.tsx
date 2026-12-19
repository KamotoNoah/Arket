import { verifyWalletStartup, webRelease } from "./release";
import { type ComponentType, lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { followHelpLink, helpRoute, watchHelp, useHelpDialog, returnToArket } from "./help/navigation";
import { StartupError } from "./ui/StartupError";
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

const Arket = lazy<ComponentType>(() => import("./start").catch(() => ({
  default: () => <StartupError message="Could not load the wallet. Check your connection and retry." />,
})));
const HelpCenter = lazy(() => import("./help/HelpCenter").catch(() => ({default: HelpUnavailable})));

function Entry() {
  const guide = useSyncExternalStore(watchHelp, helpRoute);
  const [visitedWallet, setVisitedWallet] = useState(guide === undefined);
  useEffect(() => {
    if (guide === undefined) setVisitedWallet(true);
  }, [guide]);

  return <div onClick={followHelpLink}>
    {(visitedWallet || guide === undefined) && <Suspense fallback={<p className="startup loading-status" role="status">Opening your wallet…</p>}><Arket /></Suspense>}
    {guide !== undefined && <Suspense fallback={<p className="loading-status" role="status">Opening Help Center…</p>}>
      <HelpCenter route={guide} />
    </Suspense>}
  </div>;
}

const root = createRoot(document.getElementById("root")!);
if (webRelease) root.render(<p className="startup loading-status" role="status">Checking the coordinator…</p>);
void verifyWalletStartup(location.href).then(
  () => root.render(<Entry />),
  error => root.render(<StartupError message={error instanceof Error ? error.message : "Could not verify the coordinator."} />),
);
