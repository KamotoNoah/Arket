import { createRoot } from "react-dom/client";
import { ConnectionScreen } from "./ConnectionChoice";
import "./ui/app.css";
import "./connection.css";

createRoot(document.getElementById("root")!).render(<ConnectionScreen/>);
