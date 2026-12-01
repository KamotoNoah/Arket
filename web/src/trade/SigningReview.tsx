import type {Trade} from "../protocol";
import type {Allocation} from "./terms";
import type {RulingApprovers} from "./model";
import {SigningFlow} from "../ui/SigningFlow";
import {tradeSigningDiagram,type SigningAction} from "./signing";

export function TradeSigningReview({trade,action,actor,appearance,allocation,approvers,saved}:{trade:Trade;action:SigningAction;actor:string;appearance?:string;allocation?:Allocation;approvers?:RulingApprovers;saved?:boolean}){
 return <SigningFlow {...tradeSigningDiagram(trade,action,actor,{appearance,allocation,approvers,saved})}/>;
}
