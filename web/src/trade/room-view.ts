import type {Trade} from "../protocol";
import type {WalletState} from "../wallet/types";
import type {TradeDetails} from "./model";
import type {fundingReviewState} from "./signing";
import {fiat} from "./catalog";
import {participantRole,sellerFunded} from "./lifecycle";
import {saleReserveIssue} from "./terms";
import {tradeGuidance} from "./trade-guidance";
import {closedTrade,fundingWaiting,offerStage,tradeProgressText} from "./view";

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
  funding:ReturnType<typeof fundingReviewState>;lockAmount:bigint;
  chatReady:boolean;failed:boolean;checking:boolean;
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
  const agreedReturn=trade.state==="refunding"&&d.outcome==="refund";
  const settling=agreedReturn||trade.state==="releasing";

  function view({funding,lockAmount,chatReady,failed,checking}:Display){
    const guide=tradeGuidance(trade,actor,d,now,funding);
    const {matched,chat,approvingPayment,primary,next}=guide;
    const {action}=funding;
    const needsFunding=action==="publish"||action==="lock";
    const canChat=chat==="write",chatReadOnly=chat==="expired";
    const conversation=!!chat&&chat!=="frozen";
    const chatView=visible&&chat?d.disputeTranscriptDigest??d.dispute?.command.command_id??"live":undefined;
    const sellerSecured=role==="seller"&&approvingPayment;
    const securing=!!role&&(trade.state==="matched"&&!sellerSecured||(trade.state==="funded"||sellerSecured)&&!chatReady);

    const reconcilePairing=matched&&actor===trade.taker&&d.outcome==="pairing"&&!!d.pairingConsent;
    const verifyingSecurity=next==="securing";
    // A confirmed seller contribution opens chat. The buyer can pair or
    // approve later, even if the seller's lock callbacks haven't returned.
    const sellerDone=role==="seller"&&sellerFunded(trade,d)&&(!local||local==="lock")&&
      (!progress?.pending||progress.intent==="secure");
    const openingWallet=!wallet.connected&&wallet.preparation?.phase==="connecting";
    const checkingFunds=!!action&&!fundingReady&&!connectionProblem&&!busy&&!failed&&!verifyingSecurity;
    const paused=checkingFunds&&wallet.preparation?.phase==="paused";
    // Only the seller executes a normal release or agreed return. Each
    // participant still handles their own early cancellation leg.
    // A pre-signed expiry return belongs to the coordinator. Unlike an
    // interactive withdrawal it never needs an open, unlocked wallet.
    const automaticReturn=trade.state==="withdrawing"&&d.expiryReturn&&!d.expiryReturn.observed?d.expiryReturn:undefined;
    const active=settling?role==="seller"||!!working:busy||verifyingSecurity||trade.state==="withdrawing";
    const running=checkingFunds?!paused:active&&!failed&&!connectionProblem&&(wallet.connected||openingWallet);
    const secureMessage=sellerMaker?commandText.lock:tradeProgressText.secure;

    function emptyChat(){
      if(!conversation||matched)return;
      if(canChat)switch(next){
        case "share-instructions":return "Agree with buyer on where to send the payment";
        case "review-payment":return "Agree with seller on where to send the payment";
        case "check-receipt":
        case "wait-release":
        case "report-stands":return role==="buyer"?"You reported the payment. Don’t pay again.":"Check your account for the full payment before releasing Bitcoin.";
      }
      return "No messages were exchanged.";
    }

    function chatHint(){
      if(!matched)return;
      if(guide.closure)return role==="buyer"?"No payment is due.":undefined;
      if(role==="buyer")return sellerFunded(trade,d)
        ?"Wait until escrow is ready before paying."
        :"The seller can reply once they lock their Bitcoin.";
      if(!canChat)return needsFunding&&fundingReady&&!busy&&!saleReserve
        ?"You can read messages now. Lock your Bitcoin to reply."
        :"You can read messages now and reply once your Bitcoin is locked.";
    }

    function nextAction(){
      if(!visible||closed)return;
      if(automaticReturn)return automaticReturn.timelockRetryAt
        ?"Your deposit is waiting for Bitcoin block time to pass the timelock. This can take several blocks. Arket retries automatically, even if you close the app."
        :"Your offer expired. Arket will return your deposit automatically. You can close the app.";
      if(savedTake)return progress?.stage;
      if(verifyingSecurity){
        if(failed)return "Securing this trade is paused.";
        if(!wallet.connected&&!openingWallet)return "Reconnect your wallet to continue securing this trade.";
        if(sellerDone)return openingWallet?"Opening your wallet…":undefined;
      }
      if(checkingFunds){
        if(paused)return;
        return openingWallet?"Opening your wallet…":"Checking your available funds…";
      }
      if(working)return working;
      if(progress?.pending&&!settling)return progress.intent==="secure"?secureMessage:progress.stage;
      if(failed&&!reconcilePairing)return;
      switch(next){
        case "missing-report":return "The buyer’s signed payment report is missing. Reopen this trade to check again.";
        case "report-stands":return "The payment window has ended. The payment report still counts. The seller can release Bitcoin after confirming receipt.";
        case "payment-ended":return "The payment window has ended. The buyer can still report a payment already sent.";
        case "securing":return secureMessage;
        case "check-overdue-funding":return "The funding window ended. Checking the saved attempt before closing the trade.";
        case "check-funding":return "Waiting for confirmation of the locked funds.";
        case "recover":
        case "funding-ended":return "The funding window has ended.";
        case "lock":{
          if(!saleReserve)return "Your offer was accepted.";
          const issue=saleReserveIssue(BigInt(saleReserve),lockAmount);
          if(issue==="overLimit")return "The new quote exceeds the amount set aside. Review the sale before funding.";
          if(issue==="smallChange")return "The new quote would leave less than 330 sats in change. Review funding to continue.";
          return "Your unlocked wallet will try to fund this sale. You can also review it now.";
        }
        case "wait-maker":return; // Chat already explains what the buyer can do.
        case "secure":return "Your offer was accepted. Secure the trade to continue.";
        case "funding":return fundingWaiting(trade,d.locks,!!d.makerBondPaired);
        case "updating-payment":return role==="buyer"?"Escrow is updating. Wait before sending payment.":"Escrow is updating. Wait for the buyer’s payment report.";
        case "updating-release":return "The payment report still counts. Updating escrow before release…";
        case "updating-refund":return "Escrow is updating. You can decline the cancellation now or review it once the update finishes.";
        case "await-cancellation":return "You asked to cancel. Waiting for the other trader to agree or decline."+(canChat?" You can keep using chat.":"");
        case "review-cancellation":return "The other trader asked to cancel. Agree only if no payment is owed.";
        case "share-instructions":
        case "wait-report":return "Waiting for the buyer to report payment.";
        case "check-receipt":return `The buyer reported paying ${fiat(trade.fiat_minor,trade.fiat_currency)} ${trade.fiat_currency}. Check that you received it before releasing Bitcoin.`;
        case "wait-release":return "Waiting for seller confirmation and Bitcoin release";
      }
      switch(trade.state){
        case "paused":return "Paused · Hidden from the market. Your deposit stays locked.";
        case "withdrawing":return tradeProgressText.withdraw;
        case "refunding":{
          if(agreedReturn&&role==="buyer")return "Return pending.";
          const early=d.earlyCancellation,leg=early?.returns[actor];
          if(!early)return tradeProgressText.refund;
          if(!early.makerTimeout&&leg&&!leg.observed)return tradeProgressText.return;
          return;
        }
        case "adjudicating":
          if(d.bitcoin?.handoff)return;
          if(d.bitcoin)return "The exit is approved. Waiting for the coordinator to receive the payout.";
          return role===d.executor?tradeProgressText.ruling:`Waiting for the ${d.executor} to complete the approved payment.`;
        case "releasing":return role==="buyer"?"Bitcoin release pending.":tradeProgressText.release;
      }
    }

    const message=nextAction();
    const status=message?{message,working:!automaticReturn&&running,
      label:verifyingSecurity?"Securing trade funds":checkingFunds?"Checking available funds":undefined}
      :undefined;
    const control=busy?undefined:
      needsFunding?{action,disabled:checking||verifyingSecurity||!fundingReady}:
      primary&&{action:primary.action,disabled:primary.disabled||
        (primary.action==="paid"||primary.action==="release")&&(!wallet.connected||!!offline)};
    return {
      guide,status,control,paused,canChat,chatReadOnly,conversation,chatView,emptyChat:emptyChat(),chatHint:chatHint(),securing,reconcilePairing,
      buyerApproval:approvingPayment&&role==="buyer",
      release:primary?.action==="release"||trade.state==="releasing"&&role==="seller",
      myTurn:needsFunding||primary?.action==="paid"||primary?.action==="release",
    };
  }
  return {role,closed,working,progress,busy,actionError,savedTake,saleReserve,fundingReady,
    agreedReturn,settling,stage:offerStage(trade),view};
}
