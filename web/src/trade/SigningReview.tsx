import {memo} from "react";
import {SigningFlow} from "../ui/SigningFlow";
import {tradeSigningDiagram,type SigningReview} from "./signing";

export const TradeSigningReview=memo(function TradeSigningReview(review:SigningReview){
 const diagram=tradeSigningDiagram(review);
 return diagram?<SigningFlow {...diagram}/>:null;
});
