import {COORDINATOR,NETWORK} from "../src/protocol";
import {CoordinatorChannel,ServiceAssembly,serviceRequestDigest,digest,type ServiceConnection,type ServiceAccess,type ServiceAttempt,type ServiceOperation,type ServiceResponse} from "../src/service";
// Inert typed application replies for owner/race tests. Envelope authentication
// and actual relay dispatch are exercised separately through Go/browser tests.
export function serviceUnit(reply:(operation:string,options:RequestInit)=>Promise<Response>):ServiceAccess & Pick<CoordinatorChannel,"prepare"|"send">{
 const connection:ServiceConnection={network:NETWORK,coordinator:COORDINATOR,service:"02".repeat(32),relays:["ws://127.0.0.1:1"]};
 return Object.assign(Object.create(CoordinatorChannel.prototype) as ServiceAccess,{assembly:new ServiceAssembly(),connection,publicKey:"01".repeat(32),prepare(operation:ServiceOperation,payload:unknown):ServiceAttempt{return {request:{protocol:"arket.service.v1",network:NETWORK,service:connection.service,id:crypto.randomUUID(),operation,payload:JSON.stringify(payload),digest:digest(JSON.stringify(payload)),reply:"01".repeat(32),expires:Date.now()/1000+120},seals:[],route:connection};},async send(attempt:ServiceAttempt):Promise<ServiceResponse>{
  const result=await reply(attempt.request.operation,{body:attempt.request.payload});
  return {protocol:"arket.service.v1",network:NETWORK,service:attempt.route.service,id:attempt.request.id,operation:attempt.request.operation,digest:serviceRequestDigest(attempt.request),status:result.status,payload:result.status===204?"null":await result.text(),...(result.headers.has("Arket-Recovery-Receipt")?{recovery:result.headers.get("Arket-Recovery-Receipt")!}:{})};
 }});
}
