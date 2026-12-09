import { useEffect, useState } from "react";
import { verifiedStartupNetwork } from "../release";
import { NETWORK } from "../deployment";
import { Button } from "./controls";

export function NetworkLabel({ administration = false }: { administration?: boolean }) {
  if (NETWORK === "mainnet") return null;
  if (verifiedStartupNetwork === "mutinynet") return <span className="environment-label" role="status">{administration && "Administration · "}Mutinynet</span>;
  return <VerifiedNetworkLabel administration={administration}/>;
}

function VerifiedNetworkLabel({ administration }: { administration: boolean }) {
  const [label, setLabel] = useState<"Checking network…" | "Mutinynet" | "Mainnet" | null>("Checking network…");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    async function readNetwork() {
      const response = await fetch("/service.json", { cache: "no-store", signal: abort.signal });
      if (!response.ok) throw new Error("Configuration unavailable.");
      // Display only. The wallet worker verifies its own pinned configuration.
      const { network } = await response.json();
      if (!abort.signal.aborted)
        setLabel(network === "mutinynet" ? "Mutinynet" : network === "mainnet" ? "Mainnet" : null);
    }
    void readNetwork().catch(() => { if (!abort.signal.aborted) setLabel(null); });
    return () => abort.abort();
  }, [attempt]);

  if (label === "Mainnet") return null;
  if (label === null) return <Button variant="quiet" className="environment-label"
    aria-label="Network not verified. Retry network check"
    onClick={() => { setLabel("Checking network…"); setAttempt(n => n + 1); }}>Retry network check</Button>;

  return <span className="environment-label" role="status">{administration && "Administration · "}{label}</span>;
}
