import {verifyWalletStartup} from "./release";
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { followHelpLink, helpRoute, watchHelp } from "./help/navigation";
import "./ui/screens.css";

const Arket = lazy(() => import("./main"));
const HelpCenter = lazy(() => import("./help/HelpCenter"));

function Entry() {
  const guide = useSyncExternalStore(watchHelp, helpRoute);
  const [visitedWallet, setVisitedWallet] = useState(guide === undefined);
  useEffect(() => {
    if (guide === undefined) setVisitedWallet(true);
  }, [guide]);

  return <div onClick={followHelpLink}>
    {(visitedWallet || guide === undefined) && <Suspense><Arket /></Suspense>}
    {guide !== undefined && <Suspense fallback={<p className="loading-status" role="status">Opening Help Center…</p>}>
      <HelpCenter route={guide} />
    </Suspense>}
  </div>;
}

const root=createRoot(document.getElementById("root")!);
void verifyWalletStartup(location.href).then(()=>root.render(<Entry />),error=>{
  root.render(<main><h1>Wallet unavailable</h1><p role="alert">{error instanceof Error?error.message:"Could not verify the coordinator."}</p><button onClick={()=>location.reload()}>Retry</button></main>);
});
