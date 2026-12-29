import {memo} from "react";
import {SigningFlow} from "../ui/SigningFlow";
import {tradeSigningDiagram,type SigningReview} from "./signing";

export const TradeSigningReview=memo(function TradeSigningReview(review:SigningReview & {automaticLimit?:string}){
 const diagram=tradeSigningDiagram(review,review.automaticLimit);
 return diagram?<SigningFlow {...diagram}/>:null;
});
