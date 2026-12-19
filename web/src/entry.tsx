import { verifyWalletStartup, webRelease } from "./release";
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { followHelpLink, helpRoute, watchHelp } from "./help/navigation";
import "./ui/app.css";

function StartupError({message}: {message: string}) {
  return <main className="startup">
    <h1>Wallet unavailable</h1>
    <p role="alert">{message}</p>
    <button className="button button-primary" onClick={() => location.reload()}>Retry</button>
  </main>;
}

const Arket = lazy(() => import("./start").catch(() => ({
  default: () => <StartupError message="Could not load the wallet. Check your connection and retry." />,
})));
const HelpCenter = lazy(() => import("./help/HelpCenter"));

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
