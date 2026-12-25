// Shared with the wallet command boundary. Importing the relay client there
// would also load the service transport before the wallet is unlocked.
export class ServiceError extends Error {
  constructor(public status:number,public code:string,message:string){super(message);}
}
