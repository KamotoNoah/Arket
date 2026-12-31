import type {Trade} from "../protocol";
import type {TradeProgress,WalletState} from "../wallet/types";
import type {TradeDetails} from "./model";
import type {fundingReviewState} from "./signing";
import {fiat} from "./catalog";
import {participantRole,sellerFunded,paymentConflict} from "./lifecycle";
import {tradeGuidance} from "./trade-guidance";
import {closedTrade,currentFeedback,fundingWaiting,offerStage,tradeProgressText} from "./view";

const publicationSteps=new Map<TradeProgress["milestone"],number>([["prepared",2],["submitted",3],["deposit",4]]);
export type ActionStep={current:number;total:number};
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

type Wallet=Pick<WalletState,"tradeFeedback"|"connected"|"preparation"|"escrowConflicts">;
type Room={
  trade:Trade;terms:TradeDetails;actor:string;wallet:Wallet;now:number;
  command?:RoomCommand;failedAction?:RoomFailure;visible:boolean;offline?:boolean;connectionProblem?:boolean;
};
type Display={
  funding:ReturnType<typeof fundingReviewState>;
  chatReady:boolean;failed:boolean;checking:boolean;
};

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
  const publishing=trade.state==="draft"&&(local==="publish"||progress?.pending&&progress.intent==="publish");
  const milestone=progress?.pending&&progress.intent==="publish"?progress.milestone:undefined;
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

  function view({funding,chatReady,failed,checking}:Display){
    const guide=tradeGuidance(trade,actor,d,now,funding);
    const {matched,chat,approvingPayment,primary,next}=guide;
    const {action}=funding;
    const needsFunding=action==="publish"||action==="lock";
    const canChat=chat==="write",chatReadOnly=chat==="expired";
    const conversation=!!chat&&chat!=="frozen";
    const conflict=role==="buyer"&&paymentConflict(trade,d,wallet.escrowConflicts);
    const chatView=visible&&chat?d.disputeTranscriptDigest??d.dispute?.command.command_id??"live":undefined;
    const sellerSecured=role==="seller"&&approvingPayment;
    const securing=!!role&&(trade.state==="matched"&&!sellerSecured||(trade.state==="funded"||sellerSecured)&&!chatReady);

    const reconcilePairing=matched&&actor===trade.taker&&d.outcome==="pairing"&&!!d.pairingConsent;
    const verifyingSecurity=next==="securing";
    // Once the signed seller pairing is committed the coordinator can finish
    // it without this wallet. The buyer still verifies the resulting output.
    const pairingSubmitted=sellerMaker&&matched&&d.outcome==="pairing";
    // Once the seller has locked the principal they have no further action
    // while the buyer pairs or approves. Keep the transcript readable.
    const sellerDone=role==="seller"&&sellerFunded(trade,d)&&(!local||local==="lock")&&
      (!progress?.pending||progress.intent==="secure");
    const openingWallet=!wallet.connected&&wallet.preparation?.phase==="connecting";
    const checkingFunds=!!action&&!fundingReady&&!connectionProblem&&!busy&&!failed&&!verifyingSecurity;
    const paused=checkingFunds&&wallet.preparation?.phase==="paused";
    // Only the seller executes a normal release or agreed return.
    // A pre-signed expiry return belongs to the coordinator. Unlike an
    // interactive withdrawal it never needs an open, unlocked wallet.
    const automaticReturn=trade.state==="withdrawing"&&d.expiryReturn&&!d.expiryReturn.observed?d.expiryReturn:undefined;
    // A signed batch return is executable by the coordinator. An ordinary
    // payout still needs this wallet to finish signing its checkpoints.
    const leg=d.earlyCancellation?.returns[actor];
    const batchWithdrawal=trade.state==="withdrawing"&&actor===trade.maker&&d.outcome==="withdrawal"&&
      !d.released&&!d.expiryReturn&&d.releaseConsent?.command.action==="withdraw"&&d.releaseConsent.command.actor===actor;
    const delegatedReturn=trade.state==="refunding"&&d.outcome==="early_refund"&&
      (leg?.batch||leg?.automatic)&&!leg.swept&&!leg.observed&&leg.consent.command.actor===actor;
    const handedOff=automaticReturn||pairingSubmitted||batchWithdrawal||delegatedReturn||
      progress?.pending&&progress.milestone==="contribution";
    const active=settling?role==="seller"||!!working:busy||verifyingSecurity||trade.state==="withdrawing";
    const running=checkingFunds?!paused:active&&!failed&&!connectionProblem&&(wallet.connected||openingWallet);
    const secureMessage=sellerMaker?commandText.lock:tradeProgressText.secure;

    function emptyChat(){
      if(!conversation||matched||conflict)return;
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
      if(chat==="locked")return pairingSubmitted||busy&&!sellerDone?undefined:guide.chatRestriction;
      if(!matched||role!=="buyer")return;
      if(guide.closure)return "No payment is due.";
      return sellerFunded(trade,d)
        ?"Wait until escrow is ready before paying."
        :"The seller can reply once the payment window opens.";
    }

    function nextAction(){
      if(!visible||closed)return;
      if(automaticReturn)return automaticReturn.timelockRetryAt
        ?"Your deposit is waiting for Bitcoin block time to pass the timelock. This can take several blocks. Arket retries automatically, even if you close the app."
        :"Your offer expired. Arket will return your deposit automatically. You can close the app.";
      if(batchWithdrawal)return "Deposit return approved.";
      if(delegatedReturn)return leg.automatic?"Your funds will return automatically.":"Return approved.";
      if(savedTake||progress?.pending&&(progress.milestone||progress.funding&&progress.intent===local))return progress?.stage;
      if(verifyingSecurity){
        if(failed)return "Securing this trade is paused.";
        if(pairingSubmitted)return "Lock approved. Arket will finish in the background.";
        if(sellerDone)return;
        if(!wallet.connected&&!openingWallet)return "Reconnect your wallet to continue securing this trade.";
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
        case "lock":return guide.lockReason?`${guide.lockReason} Review funding before the deadline.`:"Your offer was accepted.";
        case "wait-maker":return; // Chat already explains what the buyer can do.
        case "secure":return "Your offer was accepted. Secure the trade to continue.";
        case "funding":return fundingWaiting(trade,d.locks,!!d.makerBondPaired);
        case "updating-payment":return role==="buyer"?"Escrow is updating. Wait before sending payment.":"Escrow is updating. Wait for the buyer’s payment report.";
        case "await-payout":return "Don’t pay yet. Keep your wallet unlocked to approve the Bitcoin payout. You can report a payment already sent.";
        case "await-release-approval":return role==="buyer"?
          "Payment reported. Don’t pay again. Keep your wallet unlocked to approve the Bitcoin payout.":
          "The buyer reported payment. Wait for their wallet to approve the Bitcoin payout before release.";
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
          const early=d.earlyCancellation;
          if(!early)return tradeProgressText.refund;
          if(!early.makerTimeout&&leg&&!leg.observed&&!leg.swept)return tradeProgressText.return;
          return;
        }
        case "adjudicating":
          if(d.bitcoin?.handoff)return;
          if(d.bitcoin)return "The exit is approved. Waiting for the coordinator to receive the payout.";
          return role===d.executor?tradeProgressText.ruling:`Waiting for the ${d.executor} to complete the approved payment.`;
        case "releasing":return role==="buyer"?"Bitcoin release pending.":tradeProgressText.release;
      }
    }

    // The worker starts funding after review. Payouts move to execution
    // when the signed approval is recorded. Passive waits have no steps.
    function actionStep():ActionStep|undefined{
      if(publishing)return {current:publicationSteps.get(milestone)??1,total:4};
      if(!role&&!savedTake&&(local==="match"||progress?.pending&&progress.intent==="match")){
        const funding=progress?.intent==="match"&&progress.funding;
        return {current:!funding?1:progress.milestone==="submitted"?3:2,total:3};
      }
      if(role!=="seller")return;
      if(local==="lock")
        return {current:progress?.intent==="secure"&&progress.funding?2:1,total:2};
      if(settling)return {current:2,total:2};
      if(local==="release"||local==="refund")return {current:1,total:2};
    }
    const message=nextAction();
    const background=conversation&&!local&&(verifyingSecurity||progress?.intent==="secure"&&progress.pending);
    const advancing=running&&!handedOff&&!background;
    const status=message?{message,working:advancing,step:advancing?actionStep():undefined,
      label:verifyingSecurity?"Securing trade funds":checkingFunds?"Checking available funds":undefined}
      :undefined;
    const control=busy?undefined:
      needsFunding?{action,disabled:checking||verifyingSecurity||!fundingReady}:
      primary&&{action:primary.action,disabled:primary.disabled||
        (primary.action==="paid"||primary.action==="release")&&(!wallet.connected||!!offline)};
    return {
      guide,status,control,paused,canChat,chatReadOnly,conversation,conflict,chatView,emptyChat:emptyChat(),chatHint:chatHint(),securing,reconcilePairing,
      buyerApproval:approvingPayment&&role==="buyer",
      release:primary?.action==="release"||trade.state==="releasing"&&role==="seller",
      myTurn:needsFunding||primary?.action==="paid"||primary?.action==="release",
    };
  }
  return {role,closed,working,progress,busy,actionError,savedTake,saleReserve,fundingReady,
    agreedReturn,settling,publishing,stage:publishing?1:offerStage(trade),view};
}
