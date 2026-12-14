import {toAtomicDecimal} from "@arkade-os/swap";
import type {CorridorSwapRecord} from "@arkade-os/swap";
export const fixtureHtlcVersion="unified-htlc-v1";
// Public current-client records for display/repository fixtures only. Financial
// lifecycle fixtures construct and verify real covenants and signed attempts.
export function fixtureSwap(kind:CorridorSwapRecord["kind"],id:string,state:CorridorSwapRecord["state"]="pending",extra:Partial<CorridorSwapRecord>={}):CorridorSwapRecord{
 const incoming=kind==="lightning_receive";
 const ark="arkade:mutinynet/slip44:1",lightning="bolt11:mutinynet/slip44:1";
 const invoice={kind:"invoice" as const,bolt11:"saved-invoice",paymentHash:"11".repeat(32),amount:toAtomicDecimal(1000n),expiresAt:2000000000};
 return {id,family:"rfq",kind,rfqId:id,contractVersion:fixtureHtlcVersion,state,createdAt:1,updatedAt:1,expiresAt:2000000000,refundLocktime:2000000000,
  route:incoming?{give:{corridor:"lightning",asset:lightning,instrument:invoice},take:{corridor:"arkade",asset:ark,instrument:{kind:"wallet"}}}:
   {give:{corridor:"arkade",asset:ark,instrument:{kind:"wallet"}},take:{corridor:"lightning",asset:lightning,instrument:invoice}},
  give:{asset:incoming?lightning:ark,amount:toAtomicDecimal(incoming?1000n:1100n)},take:{asset:incoming?ark:lightning,amount:toAtomicDecimal(incoming?900n:1000n)},fee:{asset:incoming?lightning:ark,amount:toAtomicDecimal(100n)},
  market:{kind:"restored",backend:"rfq"},lock:{hash:"11".repeat(32)},lockupAddress:"fixture-display-only",lockupPkScript:"fixture-display-only",profile:{},
  artifact:incoming?{kind:"invoice",bolt11:"saved-invoice"}:undefined,lockupParams:{refundLocktime:"2000000000"},...extra};
}
