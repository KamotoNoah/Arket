import {RefreshCw} from "lucide-react";

export function ExitActivity({message}:{message:string}){
 return <p className="loading-status" role="status">
  <RefreshCw className="pending-icon" aria-hidden="true"/>{message}
 </p>;
}
