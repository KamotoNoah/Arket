// Ephemeral UI state. Never persisted, sent to the coordinator or used as a
// spending instruction. The trade re-quotes and reviews the actual terms.
export type FundingRequest={
  tradeID:string;
  revision:string;
  amount:string;
  required:string;
  action:"match"|"publish"|"lock";
  funded?:true;
};

export function missingSats(required:bigint,available?:string){
  if(available===undefined)return 0n;
  const difference=required-BigInt(available);
  return difference>0n?difference:0n;
}
