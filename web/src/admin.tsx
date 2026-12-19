import {lazy,Suspense} from "react";
import {createRoot} from "react-dom/client";
import {Scale} from "lucide-react";
import {AmberDashboard} from "./trade/AmberDashboard";
import {NetworkLabel} from "./ui/NetworkLabel";
import {Brand} from "./ui/Brand";
import "./ui/app.css";
import "./ui/session.css";

// The sign-in screen needs neither settlement code nor private case tools.
const OperatorWorkspace=lazy(()=>import("./trade/Arbiter").catch(()=>({
  default:()=> <div className="form-stack">
    <p role="alert">Could not load the dashboard. Check your connection and reload.</p>
    <button className="button button-primary" onClick={()=>location.reload()}>Reload</button>
  </div>,
})));

function Dashboard() {
  return (
    <div className="arbiter-page admin-page" data-application>
      <header className="shell-topbar">
        <a className="brand" href="/">
          <Brand/>
        </a>
        <NetworkLabel administration />
      </header>
      <main>
        <header className="page-title">
          <div>
            <h1>Administration</h1>
            <p>Platform activity and dispute resolution.</p>
          </div>
          <Scale aria-hidden="true" />
        </header>
        <AmberDashboard>
          <Suspense fallback={<p className="loading-status" role="status">Opening dashboard…</p>}>
            <OperatorWorkspace/>
          </Suspense>
        </AmberDashboard>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard/>);
