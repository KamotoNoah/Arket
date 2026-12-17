import type {AdminQuery,AdminSnapshot} from "./AdminBoard";
export class AdminRequestError extends Error {
  constructor(readonly status:number,message:string){super(message);}
}
async function errorMessage(path:string,response:Response){
  const body=(await response.text()).trim();
  const fallback=`The admin request failed (HTTP ${response.status}).`;
  if(body.startsWith("{")||response.headers.get("Content-Type")?.includes("application/json")){
    try{
      const message=JSON.parse(body)?.message;
      return typeof message==="string"&&message.trim()?message.trim().slice(0,200):fallback;
    }catch{return fallback;}
  }
  if(response.status===404&&(path==="challenge"||path==="login"))return "Amber access is not configured.";
  return body.slice(0,200)||fallback;
}
export async function post(path:string,data?:unknown){
  const response=await fetch("/api/admin/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data??{})});
  if(response.status===403&&["query","review","case-status","case-chat","ruling","open-bitcoin"].includes(path))window.dispatchEvent(new Event("arket-admin-expired"));
  if(!response.ok)throw new AdminRequestError(response.status,await errorMessage(path,response));
  return response;
}
export async function query(value:AdminQuery):Promise<AdminSnapshot>{
  return (await post("query",{...value,at:Math.floor(Date.now()/1000)})).json();
}
