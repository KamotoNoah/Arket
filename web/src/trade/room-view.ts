import type {Trade} from "../protocol";
import type {WalletState} from "../wallet/types";
import type {TradeDetails} from "./model";
import type {fundingReviewState} from "./signing";
import {fiat} from "./catalog";
import {fullySecuredMatch,participantRole,rotationTarget,sellerFunded} from "./lifecycle";
import {saleReserveIssue} from "./terms";
import {agreedTimePassed,chatReadable,chatWritable,closedTrade,fundingWaiting,offerStage,tradeProgressText} from "./view";

const commandText={
  publish:tradeProgressText.publish,match:tradeProgressText.match,lock:"Locking your Bitcoin…",
  paid:"Confirming payment…",release:tradeProgressText.release,withdraw:tradeProgressText.withdraw,
  cancel_early:"Cancelling the trade…",closure:tradeProgressText.return,return_cancelled:tradeProgressText.return,
  cancel:"Sending your cancellation request…",decline:"Declining cancellation…",retract:"Withdrawing your request…",
  refund:tradeProgressText.refund,dispute:"Opening the dispute…",accept_ruling:"Approving the dispute payment…",
  sync:"Checking this trade…",evidence:"Sending your statement…",check_offer:"Checking renewal…",
  renew_offer:"Renewing offer…",check_escrow:"Checking escrow…",renew_escrow:"Approving escrow renewal…",
};
export type RoomCommand={phase:Trade["state"];action:keyof typeof commandText};
export type RoomFailure={phase:Trade["state"];action?:RoomCommand["action"];revision?:string;error:Error};

type Wallet=Pick<WalletState,"tradeFeedback"|"connected"|"preparation">;
type Room={
  trade:Trade;terms:TradeDetails;actor:string;wallet:Wallet;now:number;
  command?:RoomCommand;failedAction?:RoomFailure;visible:boolean;offline?:boolean;connectionProblem?:boolean;
};
type Display={
  funding:ReturnType<typeof fundingReviewState>;lockAmount:bigint;makerTimeoutAvailable:boolean;
  chatReady:boolean;chatReadOnly:boolean;failed:boolean;checking:boolean;
};

function currentFeedback(trade:Trade,wallet:Wallet,participant:boolean){
  const feedback=wallet.tradeFeedback?.[trade.id];
  if(!feedback)return;
  // A public removal can beat our private match. Keep the submitted take or
  // its return visible until the wallet resolves it, even on a newer listing.
  if(participant||!feedback.pending){
    if(feedback.revision?BigInt(feedback.revision)<BigInt(trade.revision):feedback.phase&&feedback.phase!==trade.state)return;
  }
  // Stage-only callbacks can arrive after the receipt, with no phase or
  // with the receipt's own revision. The completed step cannot own the room.
  if(feedback.pending&&(
    feedback.intent==="secure"&&(trade.state==="funded"||trade.state==="payment_sent")||
    feedback.intent==="publish"&&trade.state==="listed"||
    feedback.intent==="match"&&participant
  ))return;
  return feedback;
}

// Sync and funding review need the same live command and worker progress as
// the display. Resolve those first, then include their results in the view.
// The room projects recorded facts. Signing and chat admission remain independent.
export function tradeRoomStatus({trade,terms:d,actor,wallet,command,failedAction,visible,offline,connectionProblem,now}:Room){
  const role=participantRole(trade,actor);
  const closed=closedTrade(trade,actor,d);
  const local=command?.phase===trade.state?command.action:undefined;
  const working=local&&commandText[local];
  const progress=currentFeedback(trade,wallet,!!role);
  const busy=!!local||!!progress?.pending;
  // Preserve a retry through same-phase updates, except a new listing after
  // a failed take. Its previous refusal no longer describes this offer.
  const actionError=failedAction?.phase===trade.state&&
    (failedAction.action!=="match"||failedAction.revision===trade.revision)?failedAction:undefined;
  const savedTake=!role&&progress?.takeRecovery;
  const sellerMaker=role==="seller"&&actor===trade.maker;
  const saleReserve=sellerMaker?d.directFunding?.autoPairSellerMaxSats:undefined;
  const fundingReady=!connectionProblem&&wallet.connected&&wallet.preparation?.phase!=="paused";
  const rotating=!!rotationTarget(d);
  const agreedTimeElapsed=["funded","payment_sent"].includes(trade.state)&&agreedTimePassed(trade,now,d);
  const cancellationRequester=d.cancellation?.command.actor===actor;
  const agreedReturn=trade.state==="refunding"&&d.outcome==="refund";
  const settling=agreedReturn||trade.state==="releasing";

  function view({funding,lockAmount,makerTimeoutAvailable,chatReady,chatReadOnly,failed,checking}:Display){
    const {action,offer:{pendingFunding},fundingWindowClosed,waitingForMakerPairing}=funding;
    const needsFunding=action==="publish"||action==="lock";
    const matched=trade.state==="matched"&&!!d.taker&&!!role;
    const canChat=chatWritable(trade)||matched&&(role==="buyer"||sellerFunded(trade,d));
    const conversation=!closed&&!!role&&(trade.state==="matched"||canChat);
    const chatView=visible&&(matched||chatReadable(trade))&&role&&!d.evidence?.[actor]&&!d.ruling
      ? d.disputeTranscriptDigest??d.dispute?.command.command_id??"live":undefined;
    const approvingPayment=fullySecuredMatch(trade,d);
    const sellerSecured=role==="seller"&&approvingPayment;
    const securing=!!role&&(trade.state==="matched"&&!sellerSecured||(trade.state==="funded"||sellerSecured)&&!chatReady);

    const buyerAutoPair=waitingForMakerPairing&&trade.maker_role==="buyer"&&!!d.directFunding?.autoPairBuyer;
    const waitingOnMaker=waitingForMakerPairing&&actor===trade.taker&&!fundingWindowClosed;
    const reconcilePairing=trade.state==="matched"&&actor===trade.taker&&d.outcome==="pairing"&&!!d.pairingConsent;
    const verifyingSecurity=approvingPayment||trade.state==="matched"&&(d.outcome==="pairing"||waitingOnMaker&&buyerAutoPair||
      actor===trade.maker&&(!waitingForMakerPairing||buyerAutoPair)&&!fundingWindowClosed&&
      !d.makerBondPaired&&!pendingFunding&&d.locks.some(lock=>lock.role==="taker_bond"));
    // Pairing can arrive during the seller's lock. The chat is usable while
    // waiting quietly for the buyer, even if both local and worker calls remain.
    const waitingForBuyerWallet=sellerSecured&&sellerMaker&&(!local||local==="lock")&&
      (!progress?.pending||progress.intent==="secure");
    const openingWallet=!wallet.connected&&wallet.preparation?.phase==="connecting";
    const checkingFunds=!!action&&!fundingReady&&!connectionProblem&&!busy&&!failed&&!verifyingSecurity;
    const paused=checkingFunds&&wallet.preparation?.phase==="paused";
    const active=busy||verifyingSecurity||settling||trade.state==="withdrawing";
    const running=checkingFunds?!paused:active&&!failed&&!connectionProblem&&(wallet.connected||openingWallet);
    const missingReport=trade.state==="payment_sent"&&!d.paymentReport;
    const sellerCanRelease=trade.state==="payment_sent"&&role==="seller"&&!missingReport;
    const buyerCanReport=trade.state==="funded"&&role==="buyer"&&!!d.paymentReadyAt;
    const secureMessage=sellerMaker?commandText.lock:tradeProgressText.secure;

    function chatHint(){
      if(!matched)return;
      if(makerTimeoutAvailable)return role==="buyer"?"No payment is due.":undefined;
      if(role==="buyer")return sellerFunded(trade,d)
        ?"Wait until escrow is ready before paying."
        :"The seller can reply once they lock their Bitcoin.";
      if(!canChat)return needsFunding&&fundingReady&&!busy&&!saleReserve
        ?"You can read messages now. Lock your Bitcoin to reply."
        :"You can read messages now and reply once your Bitcoin is locked.";
    }

    function nextAction(){
      if(!visible||closed)return;
      if(savedTake)return progress?.stage;
      if(verifyingSecurity){
        if(failed)return "Securing this trade is paused.";
        if(!wallet.connected&&!openingWallet)return "Reconnect your wallet to continue securing this trade.";
        if(waitingForBuyerWallet)return openingWallet?"Opening your wallet…":undefined;
      }
      if(checkingFunds){
        if(paused)return;
        return openingWallet?"Opening your wallet…":"Checking your available funds…";
      }
      if(working)return working;
      if(progress?.pending&&!settling)return progress.intent==="secure"?secureMessage:progress.stage;
      if(failed&&!reconcilePairing)return;
      if(missingReport)return "The buyer’s signed payment report is missing. Reopen this trade to check again.";
      if(agreedTimeElapsed)return trade.state==="payment_sent"
        ?"The payment window has ended. The payment report still counts. The seller can release Bitcoin after confirming receipt."
        :"The payment window has ended. The buyer can still report a payment already sent. The seller can release Bitcoin after confirming receipt.";

      switch(trade.state){
        case "paused":return "Paused · Hidden from the market. Your deposit stays locked.";
        case "matched":
          if(verifyingSecurity)return secureMessage;
          if(pendingFunding)return fundingWindowClosed
            ?"The funding window ended. Checking the saved attempt before closing the trade."
            :"Waiting for confirmation of the locked funds.";
          if(fundingWindowClosed&&!d.makerBondPaired)return "The funding window has ended.";
          if(action==="lock"){
            if(!saleReserve)return "Your offer was accepted.";
            const issue=saleReserveIssue(BigInt(saleReserve),lockAmount);
            if(issue==="overLimit")return "The new quote exceeds the amount set aside. Review the sale before funding.";
            if(issue==="smallChange")return "The new quote would leave less than 330 sats in change. Review funding to continue.";
            return "Your unlocked wallet will try to fund this sale. You can also review it now.";
          }
          if(waitingForMakerPairing)return waitingOnMaker
            ?`Waiting for the ${trade.maker_role} to secure the trade.`:"Your offer was accepted. Secure the trade to continue.";
          return fundingWaiting(trade,d.locks,!!d.makerBondPaired);
        case "funded":
          if(rotating)return "Escrow is updating. Wait before sending payment.";
          if(role==="seller")return "Waiting for the buyer to report payment.";
          return;
        case "payment_sent":
          if(rotating)return "Updating escrow before release…";
          return role==="seller"
            ?`The buyer reported paying ${fiat(trade.fiat_minor,trade.fiat_currency)} ${trade.fiat_currency}. Check that you received it before releasing Bitcoin.`
            :"Waiting for seller confirmation and Bitcoin release";
        case "withdrawing":return tradeProgressText.withdraw;
        case "cancelling":return cancellationRequester
          ?"You asked to cancel. Waiting for the other trader to agree or decline."+(chatReadOnly?"":" You can keep using chat.")
          :"The other trader asked to cancel. Agree only if no payment is owed.";
        case "refunding":{
          const early=d.earlyCancellation,leg=early?.returns[actor];
          if(!early)return tradeProgressText.refund;
          if(!early.makerTimeout&&leg&&!leg.observed)return tradeProgressText.return;
          return;
        }
        case "adjudicating":
          if(d.bitcoin)return "The unilateral exit is approved. Arket will check for confirmation.";
          return role===d.executor?tradeProgressText.ruling:`Waiting for the ${d.executor} to complete the approved payment.`;
        case "releasing":return role==="buyer"?"Receiving your Bitcoin…":tradeProgressText.release;
      }
    }

    const message=nextAction();
    const status=message?{kind:"message" as const,message,working:running,waitingForBuyer:waitingOnMaker&&buyerAutoPair,
      label:verifyingSecurity?"Securing trade funds":checkingFunds?"Checking available funds":undefined}
      :visible&&waitingForBuyerWallet&&running?{kind:"buyerWallet" as const}:undefined;
    const control=busy?undefined:
      needsFunding?{action,disabled:checking||verifyingSecurity||!fundingReady}:
      buyerCanReport?{action:"paid" as const,disabled:!wallet.connected||!!offline}:
      sellerCanRelease?{action:"release" as const,disabled:rotating||!wallet.connected||!!offline}:
      trade.state==="cancelling"&&role?{action:cancellationRequester?"retract" as const:"refund" as const,disabled:!cancellationRequester&&rotating}:undefined;
    return {
      status,control,paused,canChat,conversation,chatView,chatHint:chatHint(),securing,reconcilePairing,
      buyerApproval:approvingPayment&&role==="buyer",
      release:sellerCanRelease||trade.state==="releasing"&&role==="seller",
      myTurn:needsFunding||role==="buyer"&&trade.state==="funded"||sellerCanRelease,
    };
  }
  return {role,closed,working,progress,busy,actionError,savedTake,saleReserve,fundingReady,rotating,
    agreedTimeElapsed,cancellationRequester,agreedReturn,settling,stage:offerStage(trade),view};
}
