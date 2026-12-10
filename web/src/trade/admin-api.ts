import type {AdminQuery,AdminSnapshot} from "./AdminBoard";
export class AdminRequestError extends Error {
  constructor(readonly status:number,message:string){super(message);}
}
export async function post(path:string,data?:unknown){
  const response=await fetch("/api/admin/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data??{})});
  if(response.status===403&&["query","review","case-status","ruling","delivery"].includes(path))window.dispatchEvent(new Event("arket-admin-expired"));
  if(!response.ok)throw new AdminRequestError(response.status,response.status===404?"Amber access is not configured.":(await response.text()).slice(0,200));
  return response;
}
export async function query(value:AdminQuery):Promise<AdminSnapshot>{
  return (await post("query",{...value,at:Math.floor(Date.now()/1000)})).json();
}
