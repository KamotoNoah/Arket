// Stable application codes for scripts. Never expose arbitrary system error
// codes, stack traces or request bodies as part of this interface.
export class CommandError extends Error{
  constructor(readonly code:string,message:string){super(message);}
}

export function errorCode(error:unknown){
  return error instanceof CommandError?error.code:"COMMAND_FAILED";
}
