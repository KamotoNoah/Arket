import { createRoot } from "react-dom/client";
import "./ui/app.css";
import { Arbiter } from "./trade/Arbiter";

createRoot(document.getElementById("root")!).render(<Arbiter />);
