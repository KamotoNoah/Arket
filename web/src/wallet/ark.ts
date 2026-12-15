import {signSellerPairing,verifyMixedPayment} from "./mixed-pairing";
import {readReservedSale,salePublication} from "./sale-reserve";
import {ownedContractHandler,ownedContractKey,ownedContractTypes,type OwnedContractType} from "./owned-contract";
import {CHAIN,COORDINATOR,DEPLOYMENT,NETWORK} from "../deployment";
import {takeRateDeadline,takeRateUsable} from "../trade/rates";
import {contributionCoverage} from "./contribution-coverage";
import {configuredRecoveryRelays} from "./recovery";
import {coordinator,defaultCoordinatorRelay} from "../service";
import {collectContracts} from "@arkade-os/sdk";
import {sdkMaintenance,durableSdkIntents} from "./sdk-maintenance";
import {walletDiscoveryComplete,saveNetworkConfig} from "./storage";
import {sharedIntentRepository,assertUnreserved,reservedInputs,assertSdkInputsUnlocked} from "./input-exclusions";
import {PaymentAmountError,paymentAmount} from "../protocol";
import {
  CachingArkProvider,
  IndexedDBContractRepository,
  IndexedDBIntentRepository,
  IndexedDBWalletRepository,
  Wallet,
  EsploraProvider,
  identityDescriptor,deriveDescriptorLeafPubKey,
  RestExecutorProvider,
  timelockToSequence,watchExecutorContracts,
  RestArkProvider,
  RestIndexerProvider,
  type OnchainProvider,
  type Identity,
  OnchainWallet,
  getArkPsbtFields,
  VtxoTaprootTree,
  type ArkProvider,
  type SettlementEvent,
  P2A,
  canSpendOffchain,
  canRecoverOnchain,
  ArkAddress,
  combineTapscriptSigs,
  resolveEventSource
} from "@arkade-os/sdk";
import { IndexedDbAssetSwapRepository,getSwapLockedOutpoints,type AssetSwapRepository } from "@arkade-os/swap";
import {observeBoarding,observeWithdrawalBitcoin} from "./boarding";
import {prepareWithdrawal,sdkWithdrawal} from "./withdrawal";
import {
  validateFunding,
  finalizationObserved,
  recordedOperator,
  journaledOffchainProvider,
  type FinancialJournal,
  type FinancialObserver,
  resumeFinancial,
  fundingRetryPacket,
  FundingAdmissionRefused,
  type SubmitRecord,
} from "./financial";
import {
  verifySubmissionResponse,
  selectedInputs,
  financialPSBT,
  type Submit,
  withholdCheckpoints,
  MAX_ARK_INPUTS,
  MAX_ARK_PSBT_CHARS,
} from "./psbt";
import { requireExitCoverage,prepareSavedOwnedExit } from "./exit";
import {checkPaymentFields, validatePayment, requireFreshInputs, type Payment, type SelectedEligibility} from "./payment";
import {paymentAddress} from "./destination";
import {type EscrowFunding} from "./escrow-exit";
import {escrowContract, type EscrowBinding} from "./contracts";
import {installOwnedContract} from "./trade";
import type { WriterClient } from "./writer";
import { recoveryRecord,measured } from "./recovery-store";
import { hex } from "../protocol";
import type {Trade} from "../protocol";
import {details,validateTradePolicy,escrowAddress,payoutPeer,roleOf,checkpointTrade,ownedPayouts,settlementPlan,type TradeInput,type TradeMember,type Payout} from "../trade/model";
import {timings} from "./timings";
import {diagnosticStage} from "../diagnostics/tap";
import {WalletPaymentPending,FinancialPending,RenewalPaused,ProviderConfirmationRequired,BatchConnectionUnavailable,PublishRefusal,TradeFundsUnavailable,WalletRefusal} from "./types";
import {walletErrorMessage} from "./command-admission";

// Invocation-local market hooks; unscoped recovery uses the same checks
// resolved from the worker's current Trade session.
export type TradeExecution = {
  automaticSale?:boolean;
  renewing?:()=>void;
  funding?: (id:string,submit:SubmitRecord)=>Promise<Trade|undefined|void>;
  payout?: (id:string,trade:Trade)=>Promise<Trade|undefined|void>;
};

type SpendingSession={maintenanceAllowed?:(reviewedWithdrawal?:boolean)=>boolean;receiving?:()=>boolean;delegating?:()=>boolean;
  watchingDeposit?:()=>boolean;
  boardingChanged?:(value:Omit<NonNullable<import("./types").WalletState["receiving"]>,"address">)=>void;
  conversionChanged?:(value:NonNullable<import("./types").WalletState["conversion"]>)=>void;
  maintenanceChanged?:(state:{phase:"running"|"ready"|"paused";stage:string;reason?:"provider"|"fee"|"recovery"|"outcome"})=>void;
  refresh?:()=>Promise<unknown>;writer:WriterClient;key:Uint8Array;fence:()=>string|undefined;
  settled?:()=>void;
  tradeWriter?:(trade:Trade)=>import("./writer").WriterSession;
  withdrawalObserved?:(id:string,status:{txid:string;confirmed:boolean;checkedAt:number})=>void;
  sdkWithdrawalChanged?:(value:NonNullable<import("./types").WalletState["withdrawal"]>)=>void;
  intentChanged?:(id:string,state:import("@arkade-os/sdk").ArkIntent["state"])=>void;
  escrowOwner:(binding:EscrowBinding)=>Promise<string>;
  current?:()=>boolean;
  reservationsKnown?:()=>boolean;
};

export const walletNetwork = {
  offerLimits:undefined as import("../trade/offer-limits").OfferLimits|undefined,
  economics:undefined as import("../api.gen").components["schemas"]["WalletNetwork"]["economics"],
  fundingWindows:undefined as import("../api.gen").components["schemas"]["WalletNetwork"]["fundingWindows"],
  paymentWindows:[] as NonNullable<import("../api.gen").components["schemas"]["WalletNetwork"]["paymentWindows"]>,
  standingKeys: undefined as import("../api.gen").components["schemas"]["WalletNetwork"]["standingKeys"],
  url: CHAIN.arkURL as string,
  signer: CHAIN.signer as string,
  bitcoinURL: CHAIN.bitcoinURL as string,
  boardingEnabled:false,
  fixture:false,
  lightningEnabled:false,
  bitcoinDisputesAcceptance:false,
  arbiter:"",feeAddress:"",
  recoveryRelays: undefined as string[] | undefined,
  executorURL: CHAIN.executorURL as string|undefined,
};
let indexer = new RestIndexerProvider(walletNetwork.url);
let configured:Promise<void>|undefined;
export function applyWalletNetwork(config:import("../api.gen").components["schemas"]["WalletNetwork"]){
  if((config.network??"mutinynet")!==NETWORK || (config.coordinator??"arket-local-v1")!==COORDINATOR)
    throw new Error("Financial wallet configuration belongs to another deployment.");
  const fixture=NETWORK==="mutinynet" && config.fixture===true && ["127.0.0.1","localhost","[::1]"].includes(self.location.hostname) &&
    new URL(config.arkURL).origin===self.location.origin && new URL(config.bitcoinURL).origin===self.location.origin;
  // A market-only fixture has no wallet provider. It must never fall through
  // to public Mutinynet now that ordinary opening needs no market setup.
  if(config.fixture===true&&!fixture)
    throw new Error("Financial wallet configuration has no isolated provider. No external wallet service was contacted.");
  if(!/^(02|03)[0-9a-f]{64}$/.test(config.signer) || !fixture &&
    (config.signer!==CHAIN.signer || config.arkURL!==CHAIN.arkURL || config.bitcoinURL!==CHAIN.bitcoinURL))
    throw new Error("Financial wallet configuration differs from the pinned network.");
  const fixtureExecutor=fixture&&typeof config.executorURL==="string"&&new URL(config.executorURL).origin===self.location.origin?config.executorURL:undefined;
  // The bundled origin serves assets, not the coordinator's /relay proxy.
  // Resolve coordinator-advertised /relay for installed profiles.
  const installedRelay=import.meta.env?.MODE==="native"?defaultCoordinatorRelay():undefined;
  Object.assign(walletNetwork,{offerLimits:config.offerLimits,economics:config.economics,fundingWindows:config.fundingWindows,paymentWindows:config.paymentWindows??[],url:config.arkURL,signer:config.signer,bitcoinURL:config.bitcoinURL,fixture,
    bitcoinDisputesAcceptance:config.bitcoinDisputesAcceptance===true,
    executorURL:fixture?fixtureExecutor:CHAIN.executorURL,
    boardingEnabled:config.boardingEnabled===true,lightningEnabled:config.lightningEnabled===true,
    arbiter:config.arbiter??"",feeAddress:config.feeAddress??"",
    recoveryRelays:Array.isArray(config.recoveryRelays)?configuredRecoveryRelays(config.recoveryRelays,self.location.origin,installedRelay):undefined,
    standingKeys:Array.isArray(config.standingKeys)?config.standingKeys:undefined});
  indexer=new RestIndexerProvider(walletNetwork.url);
}
// The last validated configuration opens the wallet at once. Its live
// verification follows when the route is ready and replaces the cached flags.
let refreshNetwork:(()=>Promise<void>)|undefined;
export function useCachedWalletNetwork(config:import("../api.gen").components["schemas"]["WalletNetwork"],current:()=>boolean,onRefresh?:()=>void){
  try{applyWalletNetwork(config);}catch{return;}
  configured=Promise.resolve();
  let inflight:Promise<void>|undefined;
  const refresh=()=>inflight??=coordinator().then(c=>c.call<import("../api.gen").components["schemas"]["WalletNetwork"]>("configuration")).then(fresh=>{
    if(refreshNetwork!==refresh||!current())return;
    applyWalletNetwork(fresh);
    if(typeof indexedDB!=="undefined")void saveNetworkConfig(self.location.origin,fresh).catch(()=>{});
    refreshNetwork=undefined;onRefresh?.();
  }).catch(()=>{}).finally(()=>{inflight=undefined;});
  refreshNetwork=refresh;
  void refresh();
}
export function configureWalletNetwork(load?:()=>Promise<import("../api.gen").components["schemas"]["WalletNetwork"]>){
  if(refreshNetwork&&!load){void refreshNetwork();return configured!;}
  return configured ??= (async()=>{
    const config=await (load?load():(await coordinator()).call<import("../api.gen").components["schemas"]["WalletNetwork"]>("configuration"));
    applyWalletNetwork(config);
    if(!load&&typeof indexedDB!=="undefined")void saveNetworkConfig(self.location.origin,config).catch(()=>{});
  })().catch(error=>{configured=undefined;throw error;});
}
export const observeArkFinalization: FinancialObserver = (request,response,saved) =>
  finalizationObserved(indexer,request,response,recordedOperator(saved,walletNetwork.signer.slice(2)));
function operatorPin(expectedSigner: string) {
  return (info: import("@arkade-os/sdk").OperatorInfo) => {
    if (info.network !== CHAIN.sdk || info.signerPubkey !== expectedSigner)
      throw new Error("The Ark operator does not match this wallet’s configured network and signer.");
    if (NETWORK==="mainnet" &&
      (info.checkpointTapscript!==CHAIN.checkpoint || info.unilateralExitDelay!==BigInt(CHAIN.exitDelay) ||
       info.boardingExitDelay!==BigInt(CHAIN.boardingDelay!) || info.forfeitAddress!==CHAIN.forfeitAddress ||
       info.dust!==330n || info.vtxoMinAmount!==330n || info.vtxoMaxAmount!==50_000_000n ||
       info.maxTxWeight!==40_000n || info.maxOpReturnOutputs!==2n))
      throw new Error("The mainnet Ark operator's policy differs from this release.");
  };
}

export class PinnedArkProvider extends RestArkProvider {
  wallet?: Wallet;
  // One preparation owns SDK exclusion and its exact consent. Lightning send
  // selection belongs to that send, not a second ordinary-payment context.
  private preparation?:
    | {kind:"loading"}
    | {kind:"sdk-recovery"}
    | {kind:"payment";dispatched:boolean}
    | {kind:"funding";member:TradeMember;snapshot:Trade;targets:EscrowFunding["targets"];selection:SelectedEligibility;action:"publish"|"take";standing?:NonNullable<EscrowFunding["trade"]>["standing"];retryTag?:string;execution:TradeExecution};
  get preparing() { return this.preparation !== undefined; }
  private sdkSince?:number;
  private batchStream?:{ready:Promise<void>;signal:AbortSignal;lost:()=>void};
  maintenance?:ReturnType<typeof sdkMaintenance>;
  constructor(
    url: string,
    private readonly journal: () => FinancialJournal | undefined,
    private readonly account: string,
    private readonly spending?: SpendingSession,
    private readonly swaps?:AssetSwapRepository,
  ) {
    super(url,{validateInfo:operatorPin(walletNetwork.signer),eventSource:url=>{
      const source=resolveEventSource()(url),stream=this.batchStream;
      // The SDK iterator can be paused at our backup barrier. Its public
      // transport hook still reports disconnects immediately, before dispatch.
      if(new URL(url).pathname.endsWith("/v1/batch/events")&&stream)
        source.addEventListener("error",stream.lost);
      return source;
    }});
  }
  private financial(recover=false,operation?:string,execution=this.preparation?.kind==="funding"?this.preparation.execution:undefined) {
    const journal = this.journal();
    if (!journal)
      throw new Error("Verify both recovery replicas before financial work.");
    const session=this.spending,wallet=this.wallet;
    if(!session || !wallet) throw new Error("Financial dispatch is disabled in this wallet session.");
    const initial=operation?journal.operations.get(operation)?.stages.get("submit"):undefined;
    const trade=initial?.stage==="submit"?(initial.funding?.trade??initial.payment?.trade):undefined;
    if(trade&&initial?.stage==="submit"&&initial.protocol!=="arket.market.v1")
      throw new Error("This saved trade uses an unsupported protocol. Its records and reserved inputs are retained; no effect was repeated.");
    const writer=trade?session.tradeWriter?.(trade.snapshot):session.writer;
    if(!writer)throw new Error("This trade's device authority is unavailable.");
    const fence=()=>{
      const value=trade?(writer as import("./writer").WriterSession).dispatchFence(operation):session.fence();
      if(this.journal()!==journal || !value) throw new Error("Writer coordination: verify recovery and claim this browser before financial work.");
      return value;
    };
    const disclosureGuard=(id:string)=>{
      if(journal.operations.get(id)?.status==="superseded"){
        throw new Error("Financial approval was superseded by an observed settlement.");
      }
      const submit=journal.operations.get(id)?.stages.get("submit");
      if(submit?.stage!=="submit"){
        throw new Error("Financial submission is missing.");
      }
      if(submit.payment)checkPaymentFields(submit.payment);
      return fence;
    };
    const transport:Pick<ArkProvider,"submitTx"|"finalizeTx">={
        submitTx: async (signedArkTx, checkpointTxs) => {
          const id=financialPSBT(signedArkTx).id,guard=disclosureGuard(id);
          if(!wallet.intentRepository)throw new Error("SDK intent storage is unavailable.");
          await assertSdkInputsUnlocked({signedArkTx,checkpointTxs},wallet.intentRepository);
          const saved=journal.operations.get(id)?.stages.get("submit")??await journal.saved(id,"submit");
          if(saved?.stage==="submit"&&saved.payment?.trade&&checkpointTxs.some(cp=>{
            const input=financialPSBT(cp).getInput(0);return input.tapScriptSig?.length||input.tapKeySig||input.finalScriptWitness?.length||input.finalScriptSig?.length;
          }))
            throw new Error("Financial trade checkpoint signatures must remain withheld until finalization.");
          guard();
          const recovery=await recoveryRecord(this.account,`financial:${id}:submit`);
          return writer.execute(fence(),id,"submit",{signedArkTx,checkpointTxs},guard,false,recovery);
        },
        finalizeTx: async (arkTxid,finalCheckpointTxs) => {
          const guard=disclosureGuard(arkTxid);
          const beforeSend=()=>{guard();journal.checkFinalize(arkTxid);};
          beforeSend();
          const recovery=await recoveryRecord(this.account,`financial:${arkTxid}:finalize`);
          await writer.execute(fence(),arkTxid,"finalize",{arkTxid,finalCheckpointTxs},beforeSend,false,recovery);
        },
      };
    let funded = false;
    return journaledOffchainProvider(
      transport,
      journal,
      async (id,phase,saved) => {
        const destination=await onchainAddress(wallet.identity);
        if(saved.funding) {
          for(const input of saved.funding.inputs??[])await installOwnedContract(wallet,input);
          if(saved.funding.destination!==destination) throw new Error("Escrow recovery wallet destination differs.");
          for(const {binding} of saved.funding.targets)
            if(binding.keys.operator!==walletNetwork.signer.slice(2) ||
              binding.keys[binding.owner]!==await session.escrowOwner(binding))
              throw new Error("Escrow funding is not bound to this wallet, platform and trade generation.");
          // SDK restore cannot discover an unpaid HD change address while its
          // funding transaction is still pending. Save the public descriptor
          // before submit, then restore it through SDK APIs without scans.
          for(const contract of saved.funding.contracts??[]){
            const output=financialPSBT(saved.request.signedArkTx).getOutput(contract.vout);
            await installOwnedContract(wallet,{...contract,address:new ArkAddress(wallet.operatorPubkey,output.script!.slice(2),CHAIN.hrp).encode()});
          }
        }
        if(saved.payment && saved.payment.destination!==destination)
          throw new Error("Payment recovery wallet destination differs.");
        if(!trade)await requireExitCoverage(this.account,session.key,saved.request,destination);
        await this.checkOutputs(saved.request,saved.funding,saved.payment);
        if(saved.funding?.trade&&!funded){
          const reserve=execution?.funding;
          if(!reserve)throw new Error("Financial trade funding reservation is unavailable.");
          await reserve(id,saved);
          funded=true;
        }
        if(phase==="finalize" && saved.payment?.trade&&!saved.payment.trade.takeFunding){
          const prepare=execution?.payout;
          if(!prepare)throw new Error("Financial trade recovery acknowledgement is unavailable.");
          await prepare(id,saved.payment.trade.snapshot);
        }
        if(phase==="submit") {
          // A durable coordinator reply must remain readable after inputs are
          // spent. Skipping fresh eligibility never skips the disclosure guard
          // on pending proofs or transport, including proven-unsent retries.
          // For a never-started effect the coordinator's guarded SDK submission
          // still validates those exact inputs; it cannot rebuild/select others.
          const record=await recoveryRecord(this.account,`financial:${id}:submit`);
          if(record?.dispatch?.state!=="prepared"){
            disclosureGuard(id)();
            return;
          }
          await requireFreshInputs(wallet,saved.request,this.preparation&&"selection" in this.preparation?this.preparation.selection:undefined);
        }
        disclosureGuard(id)(); // Recheck after asynchronous eligibility reads.
      },
      async id => {
        const submit=await journal.saved(id,"submit");
        if(submit?.stage!=="submit") throw new Error("Financial submission is missing.");
        const guard=disclosureGuard(id);
        guard();
        const coins=selectedInputs(submit.request).map(input=>({
          txid:input.txid,vout:input.vout,value:Number(input.value),script:input.script,
          createdAt:new Date(),isUnrolled:false,virtualStatus:{state:"settled" as const},
          tapTree:getArkPsbtFields(input.checkpoint,0,VtxoTaprootTree)[0],
          forfeitTapLeafScript:input.input.tapLeafScript![0],
          proofTapLeafScript:input.input.tapLeafScript![0],status:{confirmed:true},
        }));
        // Match the SDK's bounded pending-proof batches. One owned input
        // can discover the exact transaction. Check the complete saved request
        // before consuming a reply, including inputs in the other chunks.
        const proofLimit=20;
        const tradePayment=submit.payment?.trade;
        for(let i=0;i<coins.length;i+=proofLimit){
          const intent=tradePayment
            ?{message:{type:"get-pending-tx" as const,expire_at:0},proof:tradePayment.pendingProof}
            :await wallet.makeGetPendingTxIntentSignature(coins.slice(i,i+proofLimit));
          guard();
          const response=(await this.getPendingTxs(intent)).find(tx=>tx.arkTxid===id);
          guard();
          if(response){
            verifySubmissionResponse(submit.request,response,recordedOperator(submit,walletNetwork.signer.slice(2)));
            return response;
          }
          if(tradePayment)break;
        }
        return undefined;
      },
      observeArkFinalization,
      recover?transport:undefined,
      (coin,transactions,roots,destination)=>prepareSavedOwnedExit(wallet,coin,transactions,roots,destination),
      fence,
    );
  }
  private async checkOutputs(request:Submit,funding?:EscrowFunding,payment?:Payment) {
    if(funding)validateFunding(request,funding);
    if(funding?.trade)validateTradePolicy(funding.trade.snapshot);
    if(payment) validatePayment(request,payment);
    if(payment?.trade)return;
    const transaction=financialPSBT(request.signedArkTx);
    for(let vout=0;vout<transaction.outputsLength;vout++) {
      const output=transaction.getOutput(vout);
      if(hex(output.script!)===hex(P2A.script) && output.amount===P2A.amount ||
        hex(output.script!).startsWith("6a") && output.amount===0n ||
        funding?.targets.some(target=>target.vout===vout) || funding?.subdust?.some(change=>change.vout===vout) || payment && vout===0) continue;
      const [contract]=await collectContracts(this.wallet!.contractRepository, {script:hex(output.script!)});
      if(!contract || !ownedContractHandler(contract.type,contract.params))
        throw new Error("Prepare exact funding terms and recovery coverage before dispatching an unknown output.");
    }
  }
  override submitTx(tx: string, checkpoints: string[]) {
    return this.submitWithRecovery(tx,checkpoints);
  }
  async submitWithRecovery(tx:string,checkpoints:string[],beforeDisclosure?:(owner:"wallet"|"provider")=>Promise<void>) {
    // One Taproot script signature adds up to 132 binary bytes per input.
    if(this.preparation?.kind==="funding" && (checkpoints.length>MAX_ARK_INPUTS ||
      tx.length+176*checkpoints.length>MAX_ARK_PSBT_CHARS ||
      checkpoints.some(cp=>cp.length+176>MAX_ARK_PSBT_CHARS)))
      throw new TradeFundsUnavailable("This contribution needs too many wallet inputs. Renew your Ark funds in Wallet and try again.");
    if(this.sdkSince!==undefined){timings.sdkPreparationMs+=performance.now()-this.sdkSince;this.sdkSince=undefined;}
    if(this.swaps){
      const request={signedArkTx:tx,checkpointTxs:checkpoints},id=financialPSBT(tx).id;
      const locked=new Set((await getSwapLockedOutpoints(this.swaps,id)).map(p=>`${p.txid}:${p.vout}`));
      if(selectedInputs(request).some(p=>locked.has(`${p.txid}:${p.vout}`)))throw new FinancialPending("These inputs belong to a saved Lightning attempt.");
      this.checkSession();
    }
    if(!this.preparation||this.preparation.kind==="payment"){
      this.checkSession();
      const request={signedArkTx:tx,checkpointTxs:checkpoints};
      assertUnreserved(request,this.journal()?.operations.values()??[],undefined,this.journal()?.retainedInputs.values());
      if(!this.wallet!.intentRepository)throw new Error("SDK intent storage is unavailable.");
      await assertSdkInputsUnlocked(request,this.wallet!.intentRepository);
      this.checkSession();
      if(this.spending?.reservationsKnown?.()===false)throw new FinancialPending("Saved trade reservations are not restored.");
      await beforeDisclosure?.("wallet");
      this.checkSession();
      if(this.preparation?.kind==="payment")this.preparation.dispatched=true;
      const started=performance.now();
      try{return await super.submitTx(tx,checkpoints);}
      finally{timings.sdkMs+=performance.now()-started;this.sdkSince=performance.now();}
    }
    const journal=this.journal();
    if(!journal || !this.wallet) throw new Error("Verify recovery before financial preparation.");
    const transaction=financialPSBT(tx);
    if(this.preparation?.kind==="funding"&&transaction.inputsLength>50){
      const info=await this.wallet.getOperatorInfo({requireLive:true});
      this.checkSession();
      // Wallet funding uses two signatures on the checkpoint's cooperative leaf.
      // Budget lengths conservatively, including compact lengths and sighash bytes.
      let weight=4*transaction.unsignedTx.length+2;
      for(let i=0;i<transaction.inputsLength;i++){
        const leaf=transaction.getInput(i).tapLeafScript?.[0];
        if(!leaf)throw new WalletRefusal("Financial funding input is missing its cooperative leaf.");
        weight+=1+2*66+3+leaf[1].length+3+33+32*leaf[0].merklePath.length;
      }
      if(info.maxTxWeight!==undefined&&BigInt(weight)>info.maxTxWeight)
        throw new TradeFundsUnavailable("This contribution exceeds the Ark provider’s input size limit. Renew your Ark funds in Wallet and try again.");
    }
    const phase=await journal.phase(transaction.id,"submit");
    const saved=phase.value;
    const request={signedArkTx:tx,checkpointTxs:checkpoints};
    const preparing=this.preparation;
    let preparedFunding:EscrowFunding|undefined;
    if(preparing?.kind==="funding"){
      const f=preparing,destination=await onchainAddress(this.wallet.identity);
      const owned:number[]=[],contracts:NonNullable<EscrowFunding["contracts"]>=[],subdust:NonNullable<EscrowFunding["subdust"]>=[],parsed=transaction;
      // The SDK parks change below the server dust limit as OP_RETURN plus the
      // wallet's own vtxo key, exactly as its send path derives it. Bind that
      // script like any other change output: it is this wallet's money, held
      // back for later SDK recovery, and never a fee or a third party's output.
      const parkedScript=hex(this.wallet.offchainTapscript.address(this.wallet.network.hrp,this.wallet.operatorPubkey).subdustPkScript);
      for(let i=0;i<parsed.outputsLength;i++)if(!f.targets.some(t=>t.vout===i)){
        const output=parsed.getOutput(i),outputScript=hex(output.script!);
        if(outputScript===parkedScript&&output.amount!==undefined&&output.amount>0n&&output.amount<330n){
          subdust.push({vout:i,script:outputScript,value:Number(output.amount)});continue;
        }
        const [contract]=await collectContracts(this.wallet.contractRepository, {script:outputScript});
        if(contract && ownedContractHandler(contract.type,contract.params)){
          // SDK contracts for the identity key can omit the descriptor, including
          // its executor renewal contract. Bind the signer to the actual owner key.
          const descriptor=contract.metadata?.signingDescriptor??await identityDescriptor(this.wallet.identity);
          if(typeof descriptor!=="string"||hex(deriveDescriptorLeafPubKey(descriptor))!==ownedContractKey(contract.type,contract.params))
            throw new WalletRefusal("Your wallet couldn’t verify where your change would return. Funding stopped before submission.");
          owned.push(i);contracts.push({vout:i,type:contract.type as OwnedContractType,descriptor,params:contract.params});
        }
      }
      const inputs:NonNullable<EscrowFunding["inputs"]>=[];
      for(const input of selectedInputs(request)){
        const [contract]=await collectContracts(this.wallet.contractRepository, {script:input.script});
        if(!contract || !ownedContractHandler(contract.type,contract.params))throw new Error("Financial funding input contract is unknown.");
        const descriptor=contract.metadata?.signingDescriptor??await identityDescriptor(this.wallet.identity);
        if(typeof descriptor!=="string")throw new Error("Financial funding input locator is missing.");
        inputs.push({outpoint:`${input.txid}:${input.vout}`,type:contract.type as OwnedContractType,address:contract.address!,descriptor,params:contract.params});
      }
      preparedFunding={destination,targets:f.targets,owned,contracts,subdust,inputs,trade:{member:f.member,snapshot:f.snapshot,action:f.action,...(f.standing?{standing:f.standing}:{}),...(f.retryTag?{retryTag:f.retryTag}:{})}};
      await journal.prepareFunding(request,preparedFunding,phase);
    }
    // Missing terms must not create an immutable plain submission which cannot
    // later accept its funding binding. Restored dispatch checks this too.
    const current=preparedFunding?undefined:preparing&&preparing.kind!=="loading"&&preparing.kind!=="sdk-recovery" ? await journal.saved(transaction.id,"submit") : saved;
    await this.checkOutputs(request,preparedFunding??(current?.stage==="submit"?current.funding:undefined),current?.stage==="submit"?current.payment:undefined);
    if(this.journal()!==journal) throw new Error("Recovery authority changed during preparation.");
    // The writer cannot dispatch until the journal has saved the exact request and inputs.
    await beforeDisclosure?.("provider");
    const result=await this.financial(false,transaction.id).submitTx(tx,checkpoints);
    this.sdkSince=performance.now();return result;
  }
  override async finalizeTx(id: string, checkpoints: string[]) {
    if(this.sdkSince!==undefined){timings.sdkPreparationMs+=performance.now()-this.sdkSince;this.sdkSince=undefined;}
    if((!this.preparation||this.preparation.kind==="payment"||this.preparation.kind==="sdk-recovery")) {
      this.checkSession();
      const started=performance.now();
      try{return await super.finalizeTx(id,checkpoints);}
      finally{timings.sdkMs+=performance.now()-started;}
    }
    return this.financial(false,id).finalizeTx(id,checkpoints);
  }
  // Batch settlement has different effects from offchain submit/finalize.
  // Only explicit boarding/renewal/withdrawal open these methods: awaited hooks save
  // signed exits before disclosure; the shared writer lock guards each effect.
  override registerIntent: ArkProvider["registerIntent"] = async intent=>{
    const stream=this.batchStream;
    if(!stream||!this.maintenance?.active())return batchUnavailable();
    await stream.ready;
    stream.signal.throwIfAborted();
    if(this.batchStream!==stream)throw new Error("Financial batch connection changed before submission. No new intent was registered.");
    return this.maintenance!.provider.registerIntent(intent);
  };
  override deleteIntent: ArkProvider["deleteIntent"] = intent=>this.maintenance?.active()?this.maintenance.provider.deleteIntent(intent):batchUnavailable();
  override confirmRegistration: ArkProvider["confirmRegistration"] = id=>this.maintenance?.active()?this.maintenance.provider.confirmRegistration(id):batchUnavailable();
  override submitTreeNonces: ArkProvider["submitTreeNonces"] = (...args)=>this.maintenance?.active()?this.maintenance.provider.submitTreeNonces(...args):batchUnavailable();
  override submitTreeSignatures: ArkProvider["submitTreeSignatures"] = (...args)=>this.maintenance?.active()?this.maintenance.provider.submitTreeSignatures(...args):batchUnavailable();
  override submitSignedForfeitTxs: ArkProvider["submitSignedForfeitTxs"] = (...args)=>this.maintenance?.active()?this.maintenance.provider.submitSignedForfeitTxs(...args):batchUnavailable();
  override getEventStream(signal:AbortSignal,topics:string[]) {
    const currentSignal=signal;
    // SDK 0.4.79 primes next() but registers before awaiting it. Wait for the
    // public stream_started event, using the SAME SDK iterator, before any
    // registration. A failed stream must not create an orphan intent.
    const openingError=()=>new BatchConnectionUnavailable("Financial batch connection could not open. Nothing was submitted; retry when the provider is available.");
    let timer!:ReturnType<typeof setTimeout>;
    let opened!:()=>void,failed!:()=>void;
    const ready=new Promise<void>((resolve,reject)=>{
      opened=resolve;failed=()=>reject(openingError());
      timer=setTimeout(()=>reject(openingError()),10000);
    });
    void ready.catch(()=>{}); // The SDK can close before it calls registerIntent.
    const owner=this,round=this.maintenance?.signal,context=this.batchStream={ready,signal:currentSignal,lost:()=>{
      if(owner.batchStream===context)owner.maintenance?.interrupt(round);
    }};
    const stream=this.maintenance?.active()?this.maintenance.provider.getEventStream(currentSignal,topics):super.getEventStream(currentSignal,topics);
    const first=stream.next();
    void first.then(result=>{
      if(result.done||result.value.type!=="stream_started")failed();else opened();
    },failed).finally(()=>clearTimeout(timer));
    return (async function*():AsyncGenerator<SettlementEvent,void>{
      try{
        const initial=await first;
        if(!initial.done)yield initial.value;
        yield* stream;
        throw new Error("Batch stream ended without the SDK completing settlement.");
      }catch{
        throw new FinancialPending("Financial batch connection was interrupted. Saved work is retained; check its exact outcome before another payment.");
      }finally{
        clearTimeout(timer);
        // Closing an old stream must not abort another session/round. Never
        // reconnect a MuSig stream without replay/terminal-evidence support.
        if(owner.batchStream===context){
          owner.batchStream=undefined;
        }
        await stream.return?.();
      }
    })();
  }
  private checkSession() {
    if(!this.wallet||this.spending?.current?.()===false)throw new Error("Wallet session changed.");
  }
  async ordinaryPending(){
    this.checkSession();
    // The pinned SDK exposes storage but no public pending-state getter.
    // Read its own durable flag; never maintain or clear a second journal.
    const pending=await sdkPending(this.wallet!.walletRepository);
    this.checkSession();
    return pending;
  }
  async ordinaryObserved(id:string,address:string,amount:string){
    this.checkSession();
    const script=hex(paymentAddress(address,walletNetwork.signer.slice(2),this.wallet!.network.hrp).pkScript);
    const {vtxos,page}=await this.wallet!.indexerProvider.getVtxos({outpoints:[{txid:id,vout:0}]});
    this.checkSession();
    if(page&&page.current<page.total||vtxos.length>1)throw new Error("Payment observation returned an unexpected output set.");
    if(!vtxos.length)return false;
    const output=vtxos[0];
    if(output.txid!==id||output.vout!==0||output.script!==script||!Number.isSafeInteger(output.value)||BigInt(output.value)!==BigInt(amount))
      throw new Error("Payment observation differs from the approved recipient and amount.");
    return true;
  }
  async recoverOrdinary(){
    if(this.preparation||this.maintenance?.active()||this.wallet?.isTransactionBusy())throw new Error("Wallet signing is active.");
    this.preparation={kind:"sdk-recovery"};
    try{
      this.checkSession();
      const manager=await this.wallet!.getContractManager();
      // 0.4.79's default pending recovery omits settled inputs whose submit
      // reply was lost before finalization. Supply SDK-annotated ordinary inputs
      // for this explicit check; never use it as a routine history refresh.
      const snapshots=await Promise.all(ownedContractTypes.map(type=>manager.getContractsWithVtxos({type},100,{requireSynced:true,unspentOnly:false,maxSyncAgeMs:0})));
      const excluded=new Set(reservedInputs(this.journal()?.operations.values()??[],undefined,this.journal()?.retainedInputs.values()).map(input=>`${input.txid}:${input.vout}`));
      const coins=snapshots.flat().flatMap(contract=>contract.vtxos).filter(coin=>!excluded.has(`${coin.txid}:${coin.vout}`));
      this.checkSession();
      return await this.wallet!.finalizePendingTxs(await manager.annotateVtxos(coins));
    }finally{this.finishPreparation();}
  }
  override async getPendingTxs(intent:Parameters<ArkProvider["getPendingTxs"]>[0]){
    const response=await super.getPendingTxs(intent);
    if(this.preparation?.kind!=="sdk-recovery")return response;
    this.checkSession();
    const blocked=new Set((this.swaps?await getSwapLockedOutpoints(this.swaps):[]).map(p=>`${p.txid}:${p.vout}`));
    // RFQ recovery owns its exact persisted finalize boundary; the ordinary
    // wallet's boolean pending flag must never finalize one behind its back.
    const pending=response.filter(tx=>!selectedInputs({signedArkTx:tx.finalArkTx,checkpointTxs:tx.signedCheckpointTxs}).some(p=>blocked.has(`${p.txid}:${p.vout}`)));
    // finalizePendingTxs clears its flag for an empty response in the pinned SDK.
    // Absence cannot prove an interrupted submit was rejected. Throw before
    // that SDK write, retaining its own durable pending marker across reload.
    // A funding bundle that was rejected before transport recovers by resuming
    // its exact saved operation, which does not pass through this gate.
    if(!pending.length)throw new ProviderConfirmationRequired("The provider has not reported a pending payment or an authoritative rejection. No replacement was sent.");
    // SDK recovery may discover unrelated pending work. Existing marketplace
    // and guarded inputs must keep their original exact-recovery authority.
    return pending.filter(tx=>{
      assertUnreserved({signedArkTx:tx.finalArkTx,checkpointTxs:tx.signedCheckpointTxs},this.journal()?.operations.values()??[],undefined,this.journal()?.retainedInputs.values());
      return true;
    });
  }
  private finishPreparation() {
    this.preparation=undefined;
    this.sdkSince=undefined;
  }
  async send(address:string,amount:string) {
    if(this.spending?.reservationsKnown?.()===false)
      throw new FinancialPending("Saved trade reservations have not been restored. Your funds are visible; restore those records before sending.");
    const journal=this.journal();
    if(!this.wallet || !journal)
      throw new Error("Connect your wallet before sending.");
    if(this.preparation) throw new Error("A wallet payment is already being prepared.");
    // The SDK treats a lock-repository read failure as best effort. Refuse
    // malformed retained exclusions before it signs or sets its pending flag;
    // the exact selected inputs are checked again at the transport boundary.
    reservedInputs(journal.operations.values());
    const intents=this.wallet.intentRepository;
    if(!intents)throw new Error("The SDK intent repository is unavailable. No payment was started.");
    await intents.getLockedVtxoOutpoints();
    this.checkSession();
    if(this.wallet.isTransactionBusy())throw new FinancialPending("A wallet operation is finishing. No new payment has started; retry once it completes.");
    paymentAddress(address,walletNetwork.signer.slice(2),this.wallet.network.hrp);
    const sats=paymentAmount(amount);
    const preparation=this.preparation={kind:"payment" as const,dispatched:false};
    try {
      if(await this.ordinaryPending())throw new FinancialPending("A wallet payment still needs provider confirmation. Check pending payments before starting a replacement.");
      // Wallet.send owns its SDK read, eligibility and selection. A separate
      // preflight repeated that work without binding the chosen inputs.
      this.sdkSince=performance.now();
      return await this.wallet.send({recipients:[{address,amount:sats}],maxChangeFee:0});
    }catch(error){
      if(preparation.dispatched)throw new FinancialPending("Submission outcome is not confirmed. Check pending wallet payments before starting a replacement.");
      if(error instanceof Error&&error.message==="Insufficient funds")
        throw new PaymentAmountError("The amount exceeds your available, unreserved Ark funds.");
      if(error instanceof Error&&/^Cannot form minimum change amount of \d+ sats$/.test(error.message))
        throw new PaymentAmountError("This amount cannot be sent with zero fees using the available funds. Try a different amount.");
      throw error;
    }finally { this.finishPreparation(); }
  }
  private async selectTradeCoins(wallet:Wallet,member:TradeMember,snapshot:Trade,action:"publish"|"take"|"lock",amount:number,execution:TradeExecution,reservedSale?:Awaited<ReturnType<typeof readReservedSale>>){
      if(await this.ordinaryPending())throw new WalletPaymentPending("Open your wallet to check the earlier payment before locking more funds.");
      const walletUnavailable=()=>new PublishRefusal({kind:"wallet"},"Couldn’t check your deposit. Try again.");
      const readFunding=()=>measured(this.account,member.id,"SDK funding input eligibility",()=>wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false}).then(coins=>coins.filter(coin=>!coin.assets?.length))).catch(()=>{
        this.checkSession();
        if(action==="publish")throw walletUnavailable();
        throw new WalletRefusal("Arket couldn’t refresh available Bitcoin from the wallet provider. Check the wallet connection and try again.");
      });
      const [info,inputs]=await Promise.all([wallet.getOperatorInfo().catch(()=>{throw walletUnavailable();}),execution.automaticSale?[]:readFunding()]);
      const minimumChange=Math.max(action==="lock"?330:0,Number(info.vtxoMinAmount));
      const max=Number(info.vtxoMaxAmount);
      if(max>=0&&(action==="lock"?amount+Number(snapshot.maker_bond_sats):amount)>max)
        throw new TradeFundsUnavailable("The escrow amount exceeds the provider’s maximum output.");
      // Only an explicit approval can supplement the original wallet output.
      // A held coin must never be sent to maintenance for automatic renewal.
      let fresh=reservedSale?[reservedSale,...inputs.filter(c=>c.txid!==reservedSale.txid||c.vout!==reservedSale.vout)]:inputs;
      this.checkSession();

      const terms=details(snapshot);
      const assess=contributionCoverage(terms,snapshot.trade_window??0,action,amount,walletNetwork.paymentWindows,walletNetwork.offerLimits);
      let allowRenewal=!!this.maintenance&&!reservedSale&&!execution.automaticSale;
      let coins:typeof fresh;
      for(;;){
        const decision=assess(fresh,Date.now(),allowRenewal,minimumChange);
        if("coins" in decision){
          coins=decision.coins;
          break;
        }
        allowRenewal=false;
        const scope=[member.id,terms.generation,action,snapshot.revision].join(":");
        try{
          execution.renewing?.();
          await this.maintenance!.prepareTradeFunds(decision.points,decision.threshold,scope);
        }catch(error){
          if(error instanceof RenewalPaused&&error.reason==="provider"){
            if(action==="publish")throw walletUnavailable();
            throw new WalletRefusal("Arket couldn’t check whether these funds can be renewed. Try again.");
          }
          if(action==="publish"&&error instanceof BatchConnectionUnavailable)throw walletUnavailable();
          if(!(error instanceof RenewalPaused) || error.reason!=="fee"){
            // The maintenance owner reports uncertain submissions as FinancialPending.
            // Keep those records actionable and give other provider failures a safe message.
            if(walletErrorMessage(error))throw error;
            const message="Your wallet couldn’t renew the funds for this deposit. Check your wallet connection and try again.";
            if(action==="publish")throw new PublishRefusal({kind:"wallet"},message);
            throw new WalletRefusal(message);
          }
          if(action!=="publish")
            throw new TradeFundsUnavailable("Your wallet couldn’t confirm a free renewal for this trade. No fee was approved.");
          // A shorter listing can still use the original inputs. Recheck its
          // exact limit below before asking the maker to review new terms.
        }
        this.checkSession();
        fresh=await readFunding();
        this.checkSession();
      }
      return coins;
  }

  async pairSale(member:TradeMember,plan:ReturnType<typeof settlementPlan>,maker:Identity,execution:TradeExecution) {
    const wallet=this.wallet,journal=this.journal(),trade=plan.trade;
    if(!wallet||!journal||!this.spending?.tradeWriter?.(trade).dispatchFence()||this.preparation||wallet.isTransactionBusy()||
      this.spending.reservationsKnown?.()===false||trade.maker!==member.actor)
      throw new FinancialPending("Wait for the wallet to finish checking your trade funds.");
    this.preparation={kind:"loading"};
    try{
      const bond=plan.details.locks.find(l=>l.role==="maker_bond");
      const reserve=bond&&salePublication(plan,member,journal.operations.get(bond.txid));
      const held=reserve&&await readReservedSale(wallet,reserve);
      if(execution.automaticSale&&(!held||held.value<Number(trade.principal_sats)))
        throw new TradeFundsUnavailable("The sale reserve can’t cover this match. Review funding.");
      const coins=await this.selectTradeCoins(wallet,member,trade,"lock",Number(trade.principal_sats),execution,held);
      if(execution.automaticSale&&(coins.length!==1||coins[0]!==held))
        throw new Error("The selected inputs differ from the approved sale reserve.");
      this.checkSession();
      const payout=await signSellerPairing(wallet,plan,maker,coins);
      const tx=financialPSBT(payout.signedArkTx);
      verifyMixedPayment(plan,payout,member,tx.outputsLength===3?[1]:[],false);
      if(!wallet.intentRepository)throw new Error("Wallet input reservations unavailable.");
      await assertSdkInputsUnlocked(payout,wallet.intentRepository);
      const swaps=this.swaps?await getSwapLockedOutpoints(this.swaps):[];
      assertUnreserved(payout,journal.operations.values(),held?.txid,[...journal.retainedInputs.values(),...swaps]);
      if(!plan.details.fundingDeadline||Date.now()>=plan.details.fundingDeadline*1000)throw new WalletRefusal("The funding window has ended.");
      this.checkSession();
      if(!this.spending.tradeWriter(trade).dispatchFence())throw new FinancialPending("The active trade device has changed.");
      return payout;
    }finally{this.finishPreparation();}
  }
  async fundTrade(member:TradeMember,snapshot:Trade,targets:EscrowFunding["targets"],action:"publish"|"take",standing?:NonNullable<EscrowFunding["trade"]>["standing"],execution:TradeExecution={}) {
    const wallet=this.wallet;
    if(!wallet||!this.spending?.tradeWriter||this.preparation||
      (action==="take"?!standing||!details(snapshot).directFunding||snapshot.taker!==member.actor:!this.spending.tradeWriter(snapshot).dispatchFence()))
      throw new Error("Writer coordination: this trade needs current device authority.");
    if(wallet.isTransactionBusy())throw new FinancialPending("A wallet operation is finishing. No new payment has started; retry once it completes.");
    this.preparation={kind:"loading"};
    try{
      const terms=details(snapshot);
      const sale=action==="publish"?Number(terms.directFunding?.autoPairSellerMaxSats??0):0;
      const coins=await this.selectTradeCoins(wallet,member,snapshot,action,targets.reduce((sum,t)=>sum+t.value,sale),execution);
      // Renewal and wallet sync can outlast the review. Only a new take gets a
      // deadline; saved funding and its exact return must still reconcile.
      const rate=terms.acceptedRate;
      if(action==="take"&&!takeRateUsable(rate))throw new WalletRefusal("The price needs updating. Review the current rate before locking funds.");
      const validUntil=action==="take"&&rate?takeRateDeadline(rate):undefined;
      const needsRetryTag=(action==="take"||action==="publish")&&[...this.journal()?.operations.values()??[]].some(operation=>{
        const stage=operation.stages.get("submit");
        return operation.status==="refused"&&stage?.stage==="submit"&&stage.funding?.trade?.action===action&&stage.funding.trade.member.id===member.id&&stage.funding.trade.member.generation===member.generation;
      });
      const retryTag=needsRetryTag?crypto.randomUUID():undefined;
      // Wallet.send enters the provider once for submit and again for finalize.
      // Only this invocation can reuse the reservation from its exact submit.
      const reserve=execution.funding;
      let reserved:string|undefined,reservedTrade:Trade|undefined,reservationRequested=false;
      const funding:TradeExecution["funding"]=reserve&& (async(id,saved)=>{
        if(reserved===id)return reservedTrade;
        reservationRequested=true;
        reservedTrade=(await reserve(id,saved))??undefined;
        reserved=id;
        return reservedTrade;
      });
      this.preparation={kind:"funding",member,snapshot:checkpointTrade(snapshot),targets,selection:{coins,until:Date.now()+30000},action,standing,retryTag,execution:{funding}};
      this.sdkSince=performance.now();
      const retry=retryTag?fundingRetryPacket(retryTag,action==="publish"?"publish":"take"):undefined;
      const recipients=targets.map(target=>({address:escrowAddress(snapshot,target.binding.role),amount:target.value,
        tapTree:escrowContract(target.binding).encode(),...(retry&&target.vout===0?{extensions:[retry]}:{})}));
      if(sale){
        const handler=ownedContractHandler(member.type??"default",member.params);
        if(!handler)throw new Error("The sale reserve needs a verified wallet address.");
        recipients.push({address:member.address,amount:sale,tapTree:handler.createScript(member.params).encode()});
      }
      return await measured(this.account,member.id,"SDK funding send (includes journal)",()=>wallet.send({recipients:recipients as [typeof recipients[number],...typeof recipients[number][]],selectedVtxos:coins,maxChangeFee:0,validUntil})).catch(error=>{
        if(walletErrorMessage(error)||error instanceof FundingAdmissionRefused)throw error;
        if(reserved)throw new FinancialPending("The trade service reserved this contribution. Arket needs to check the exact transaction with the wallet provider.");
        if(reservationRequested)throw new FinancialPending("Arket couldn’t confirm the trade service’s reservation. Check the exact saved contribution.");
        if(validUntil&&Date.now()>=validUntil*1000)throw new WalletRefusal("The price needs updating. Review the current rate before locking funds.");
        if(error instanceof Error&&error.message.startsWith("Cannot sign input for "))
          throw new WalletRefusal("Arket couldn’t sign with the selected wallet inputs. Their signing details are missing. Your trade approval is saved.");
        throw new WalletRefusal("Arket couldn’t prepare the signed contribution in this wallet. The trade service hasn’t reserved it.");
      });
    }finally{this.finishPreparation();}
  }
  async tradePayout(member:TradeMember,snapshot:TradeInput,payout:Payout,takeFunding?:string,execution?:TradeExecution) {
    const plan=settlementPlan(snapshot);
    const journal=this.journal(),wallet=this.wallet,session=this.spending;
    if(!journal||!wallet||!session?.tradeWriter?.(plan.trade).dispatchFence(financialPSBT(payout.signedArkTx).id))throw new Error("This trade needs current device authority.");
    const destination=await onchainAddress(wallet.identity);
    const request=withholdCheckpoints({signedArkTx:payout.signedArkTx,checkpointTxs:payout.checkpointTxs});
    await journal.preparePayment(request,{destination,owned:takeFunding?[0]:ownedPayouts(plan,roleOf(plan,member.actor)!,plan.details),trade:{member,snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,...(takeFunding?{takeFunding}:{})}});
    return this.resume(financialPSBT(payout.signedArkTx).id,execution);
  }
  async resume(id:string,execution?:TradeExecution) {
    if(this.preparation)throw new Error("Financial preparation is still running. Continue the exact saved operation after it finishes.");
    const wallet=this.wallet;
    const journal=this.journal();
    if(!wallet || !journal) throw new Error("Verify both recovery replicas before resuming.");
    if(journal.operations.get(id)?.status==="superseded")throw new Error("Financial approval was superseded by an observed settlement.");
    const saved=await journal.saved(id,"submit");
    if(saved?.stage==="submit"&&saved.payment)checkPaymentFields(saved.payment);
    if(saved?.stage==="submit"&&saved.funding?.inputs)for(const contract of saved.funding.inputs)await installOwnedContract(wallet,contract);
    if(saved?.stage==="submit"&&saved.payment?.trade&&!saved.payment.trade.takeFunding&&details(saved.payment.trade.snapshot).outcome!=="withdrawal"&&roleOf(saved.payment.trade.snapshot,saved.payment.trade.member.actor)===payoutPeer(saved.payment.trade.snapshot)){
      // Buyer authorization is the same exact incoming operation, never a
      // second dispatcher. Its normal observer finishes after seller release.
      await journal.observe(id,observeArkFinalization);return;
    }
    await resumeFinancial(journal,this.financial(true,id,execution),id,walletNetwork.signer.slice(2),async (tx,script)=>{
      const submit=await journal.saved(id,"submit");
      if(submit?.stage==="submit" && submit.payment?.trade){
        const shares=submit.payment.trade.checkpointTxs?.find(cp=>financialPSBT(cp).id===tx.id);
        if(!shares)throw new Error("Financial trade exact checkpoint shares are missing.");
        // The operator can normalize PSBT metadata. Merge only the retained
        // signatures with the SDK's checkpoint helper, as Wallet.send does;
        // combining whole PSBT maps can reject that harmless normalization.
        return combineTapscriptSigs(financialPSBT(shares),tx);
      }
      const [contract]=await collectContracts(wallet.contractRepository, {script});
      if(!contract || !ownedContractHandler(contract.type,contract.params)) throw new Error("Recovery exit resumption needs a known ordinary wallet contract. Discover HD funds separately.");
      const descriptor=contract.metadata?.signingDescriptor;
      const signer=typeof descriptor==="string"?await wallet.signerForDescriptor(descriptor):wallet.identity;
      return signer.sign(tx,[0]);
    });
  }

}
const bitcoinUnavailable = async (): Promise<never> => {
  throw new Error("Bitcoin reads are outside this Ark-only wallet session.");
};
const batchUnavailable = async (): Promise<never> => {
  throw new Error("Financial batch settlement is disabled outside an active SDK operation.");
};
export const arkOnly: OnchainProvider = {
  getCoins: bitcoinUnavailable,
  getFeeRate: bitcoinUnavailable,
  broadcastTransaction: bitcoinUnavailable,
  getTxOutspends: bitcoinUnavailable,
  getTransactions: bitcoinUnavailable,
  getRawTransaction: bitcoinUnavailable,
  getTxStatus: bitcoinUnavailable,
  getChainTip: bitcoinUnavailable,
  watchAddresses: bitcoinUnavailable,
};
const onchainAddresses = new WeakMap<Identity, Promise<string>>();
export function onchainAddress(identity: Identity): Promise<string> {
  let pending = onchainAddresses.get(identity);
  if (!pending) {
    pending = OnchainWallet.create(identity, CHAIN.sdk, arkOnly).then(
      (wallet) => wallet.address,
    );
    onchainAddresses.set(identity, pending);
  }
  return pending;
}
export const sdkContracts=(actor:string)=>new IndexedDBContractRepository(`arket.v1.sdk.${DEPLOYMENT}:${actor}.contracts`);
export const sdkWalletRepository=(actor:string)=>new IndexedDBWalletRepository(`arket.v1.sdk.${DEPLOYMENT}:${actor}.wallet`);
export const sdkIntents=(actor:string)=>new IndexedDBIntentRepository(`arket.v1.sdk.${DEPLOYMENT}:${actor}.batches`);
// The SDK's ordinary pending flag does not retain exact unknown input locators.
// Until its recovery resolves that flag, another protocol cannot safely assume
// those inputs are free. This local read also works during independent exits.
export async function sdkPending(repository:Pick<Wallet["walletRepository"],"getWalletState">){
  return (await repository.getWalletState())?.settings?.hasPendingTx===true;
}
// Arkade Money's ordinary wallet contract parameters, shared by registration and seed restore.
const walletRenewal = {renewalWindow: 30 * 60, maxFee: 1_000} as const;
const mainnetExecutorEmulator = "0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e";

// Seed restore needs the same contract parameters as the issuing wallet.
// These local watches let the SDK scan rotated keys without registering any delegation.
export async function restoreExecutorFunds(wallet: Wallet, executor: Pick<RestExecutorProvider, "getInfo">, current: () => boolean) {
  const guard = () => { if (!current()) throw new Error("Wallet session changed during discovery."); };
  try {
    const [operator, service] = await Promise.all([wallet.getOperatorInfo(), executor.getInfo()]);
    const emulatorPubkey = operator.network === "bitcoin" ? mainnetExecutorEmulator : undefined;
    if (service.network !== operator.network || service.operatorPubkey !== operator.signerPubkey ||
        (emulatorPubkey && service.emulatorPubkey !== emulatorPubkey))
      throw new Error("Financial executor information differs from the wallet network.");
    const keys = {operatorPubkey: service.operatorPubkey, batchCosignerPubkey: service.batchCosignerPubkey, emulatorPubkey};
    const sequence = (value: bigint) => timelockToSequence({type: value < 512n ? "blocks" : "seconds", value});
    guard();
    await watchExecutorContracts(wallet, keys, {...walletRenewal, exitDelay: sequence(operator.unilateralExitDelay),
      boardingExitDelay: sequence(operator.boardingExitDelay)});
  } finally {
    // A failed executor lookup still leaves ordinary funds discoverable.
    guard();
    await wallet.restore();
  }
  guard();
}

export async function connectArk(
  identity: Identity,
  actor: string,
  journal: () => FinancialJournal | undefined,
  spending?: SpendingSession,
) {
  const started=performance.now();
  await configureWalletNetwork();
  const swaps=new IndexedDbAssetSwapRepository(`arket-swaps:${DEPLOYMENT}:${actor}`);
  const transport=new PinnedArkProvider(walletNetwork.url,journal,actor,spending,swaps);
  const provider = Object.assign(new CachingArkProvider(transport,30_000),{
    submitWithRecovery:transport.submitWithRecovery.bind(transport),
  });
  const walletRepository = sdkWalletRepository(actor);
  const contractRepository=sdkContracts(actor);
  const storedIntents=sdkIntents(actor);
  // Observation must retain known exclusions even while archive admission is
  // incomplete. Throwing here makes the SDK fail open to an unfiltered balance.
  // New ordinary dispatch is separately refused by send() before signing.
  const intentRepository=sharedIntentRepository(durableSdkIntents(storedIntents,(id,state)=>spending?.intentChanged?.(id,state)),()=>journal()?.operations.values()??[],async()=>{
    return [...journal()?.retainedInputs.values()??[],...await getSwapLockedOutpoints(swaps)];
  });
  async function close() {
    try {
      await transport.maintenance?.close();
    } finally {
      try {
        await transport.wallet?.dispose();
      } finally {
        provider.dispose();
        await Promise.all([
          swaps[Symbol.asyncDispose](),
          walletRepository[Symbol.asyncDispose](),
          contractRepository[Symbol.asyncDispose](),
          intentRepository[Symbol.asyncDispose](),
        ]);
      }
    }
  }
  try {
    // Reads are exposed only for explicit discovery/receiving. Routine
    // balance and send use Ark-only public methods; mutations remain guarded.
    const explorer = new EsploraProvider(walletNetwork.bitcoinURL);
    // HD discovery probes many boarding addresses at once. Pace only its read
    // burst and retain the SDK's full gap window and failure reporting.
    let discoveryReads:Promise<void>|undefined;
    function addressRead<T>(read:()=>Promise<T>):Promise<T>{
      if(!discoveryReads)return read();
      const result=discoveryReads.then(async()=>{
        try{return await read();}
        catch(error){
          const failure=error as {name?:string;status?:number;retryAfterMs?:number};
          if(failure?.name!=="FetchError" && failure?.status!==429)throw error;
          const delay=failure.retryAfterMs??1500;
          if(delay>10000)throw error;
          await new Promise(resolve=>setTimeout(resolve,delay));
          return read();
        }
      });
      discoveryReads=result.then(()=>{},()=>{});
      return result;
    }
    const executorURL = walletNetwork.executorURL;
    const executorProvider = executorURL ? new RestExecutorProvider(executorURL) : undefined;
    if (executorProvider) {
      const register = executorProvider.registerDelegation.bind(executorProvider);
      executorProvider.registerDelegation = (...args) => {
        if (spending?.delegating?.() !== true)
          throw new Error("Offline renewal is paused.");
        return register(...args);
      };
    }
    const wallet = await Wallet.create({
      identity,
      executorProvider,
      walletMode: "hd",
      settlementConfig: false,
      oneShotSubmit: false,
      manualOnchainSync: true,
      arkProvider: provider,
      indexerProvider: indexer,
      onchainProvider: { ...arkOnly,
        getCoins: address=>addressRead(()=>explorer.getCoins(address)),
        getTransactions: address=>addressRead(()=>explorer.getTransactions(address)),
        getRawTransaction: explorer.getRawTransaction.bind(explorer),
        getTxStatus: explorer.getTxStatus.bind(explorer),
        getMedianTimePast: explorer.getMedianTimePast.bind(explorer),
      },
      storage: { walletRepository, contractRepository, intentRepository },
    });
    diagnosticStage("sdk.wallet",started);
    transport.wallet=wallet;
    const batchObserver=observeBoarding(wallet.indexerProvider,explorer,spending?.withdrawalObserved);
    const maintenanceProvider=new RestArkProvider(walletNetwork.url,{validateInfo:transport.validateInfo,eventSource:url=>{
      const source=resolveEventSource()(url),round=transport.maintenance?.signal;
      source.addEventListener("error",()=>transport.maintenance?.interrupt(round));
      return source;
    }});
    transport.maintenance=sdkMaintenance(wallet,maintenanceProvider,intentRepository,{
      current:()=>spending?.current?.()??true,
      allowed:reviewedWithdrawal=>spending?.reservationsKnown?.()!==false&&(spending?.maintenanceAllowed?.(reviewedWithdrawal)??true),
      receiving:()=>spending?.receiving?.()??false,
      watchingDeposit:spending?.watchingDeposit,
      boardingChanged:next=>spending?.boardingChanged?.(next),
      conversionChanged:next=>spending?.conversionChanged?.(next),
      operations:()=>journal()?.operations.values()??[],retainedInputs:()=>journal()?.retainedInputs.values()??[],swaps,
      changed:next=>spending?.maintenanceChanged?.(next),
      refresh:()=>spending?.refresh?.()??Promise.resolve(),
      settled:()=>spending?.settled?.(),
      chainTip:()=>explorer.getChainTip(),
      exclusive:action=>journal()?.run(action)??action(),
    });
    let registration: Promise<void> | undefined;
    const registerOfflineRenewal = () => {
      if (!executorProvider || spending?.delegating?.() !== true) return Promise.resolve();
      registration ??= (async () => {
        const executor = await wallet.getExecutorManager();
        await executor?.registerRenewal(walletRenewal,
          NETWORK === "mainnet" ? {emulatorPubkey: mainnetExecutorEmulator} : undefined);
      })().finally(() => { registration = undefined; });
      return registration;
    };
    diagnosticStage("sdk.connect",started);
    return {
      inputBindingsKnown:true,
      wallet,swaps,refundMaturity:{getChainTip:explorer.getChainTip.bind(explorer)},
      async renewalFeePolicy(){return (await transport.getInfo()).fees.intentFee;},
      // The Bitcoin dispute owner may recognize one exact, non-executable
      // recipient approval. Native SDK/swap reservations are never excepted.
      getLockedVtxoOutpoints:(exceptFinancial?:string)=>intentRepository.getLockedVtxoOutpoints(undefined,exceptFinancial),
      async discover(force=false){
        if(transport.maintenance?.active())throw new Error("A signing session is active. Finish it before discovery.");
        const provider = `${walletNetwork.url}|${walletNetwork.signer}|${executorURL ?? ""}`;
        if (!force && await walletDiscoveryComplete(actor, provider)) return;
        const current = () => spending?.current?.() ?? true;
        discoveryReads=Promise.resolve();
        try{
          if (executorProvider) await restoreExecutorFunds(wallet, executorProvider, current);
          else await wallet.restore();
        }finally{discoveryReads=undefined;}
        if (!current()) throw new Error("Wallet session changed during discovery.");
        await walletDiscoveryComplete(actor, provider, true);
      },
      observeBoarding:batchObserver,
      get maintenanceStarted(){return transport.maintenance!.started;},
      executorURL,
      registerOfflineRenewal,
      startMaintenance:()=>transport.maintenance!.start(),
      async retryDelegation(){
        if (!executorProvider) throw new FinancialPending("Offline renewal is unavailable.");
        try { await registerOfflineRenewal(); }
        catch { throw new FinancialPending("Offline renewal could not connect. Try again later."); }
      },
      maintenancePending:()=>transport.maintenance!.pending(),
      renew:()=>transport.maintenance!.renew(),
      conversion:(action:"review"|"send"|"cancel"|"inspect",id?:string)=>transport.maintenance!.conversion(action,id),
      // Explicit consent must see current fees rather than the routine
      // provider's 30-second info cache. The pinned public provider is reused.
      prepareWithdrawal:(address:string,amount?:string)=>prepareWithdrawal(wallet,address,amount,transport),
      withdraw:(plan:import("./withdrawal").WithdrawalPlan)=>transport.maintenance!.withdraw(plan),
      withdrawalById:(id:string)=>sdkWithdrawal(wallet,intentRepository,explorer,id,()=>spending?.current?.()??true),
      pendingWithdrawal:()=>sdkWithdrawal(wallet,intentRepository,explorer,undefined,()=>spending?.current?.()??true),
      async checkWithdrawal(id:string){
        const native=await sdkWithdrawal(wallet,intentRepository,explorer,id,()=>spending?.current?.()??true);
        if(native){spending?.sdkWithdrawalChanged?.(native);return true;}
        const initial=await journal()?.saved(id,"boarding"),final=await journal()?.saved(id,"boarding-finalize");
        if(initial?.stage!=="boarding"||!initial.request.withdrawal||final?.stage!=="boarding-finalize")
          throw new Error("Financial withdrawal needs its exact saved commitment.");
        return observeWithdrawalBitcoin(initial,final,explorer,spending?.withdrawalObserved);
      },
      batchActive:()=>!!transport.maintenance?.active(),
      get preparing(){return transport.preparing;},
      resume:(...args:Parameters<typeof transport.resume>)=>transport.resume(...args),
      send:(address:string,amount:string)=>transport.send(address,amount),
      recoverOrdinary:()=>transport.recoverOrdinary(),
      ordinaryPending:()=>transport.ordinaryPending(),
      ordinaryObserved:(id:string,address:string,amount:string)=>transport.ordinaryObserved(id,address,amount),
      pairSale:(...args:Parameters<typeof transport.pairSale>)=>transport.pairSale(...args),
      fundTrade:(...args:Parameters<typeof transport.fundTrade>)=>transport.fundTrade(...args),
      tradePayout:(...args:Parameters<typeof transport.tradePayout>)=>wallet.withTransactionLock(()=>transport.tradePayout(...args)),
      close,
    };
  } catch (error) {
    await close().catch(()=>{});
    throw error;
  }
}
type ArkReads = Pick<Wallet, "getAddress" | "getSpendableVtxos"|"getBalance"|"getContractManager"|"dustAmount"|"intentRepository">;
const DISPLAY_SYNC_MAX_AGE_MS=30_000;
const snapshots = new WeakMap<ArkReads, Promise<Awaited<ReturnType<typeof readArkSnapshot>>>>();
export function arkSnapshot(wallet: ArkReads,inputBindingsKnown=true) {
  const current = snapshots.get(wallet);
  if (current) return current;
  const result = readArkSnapshot(wallet,inputBindingsKnown).finally(() => snapshots.delete(wallet));
  snapshots.set(wallet, result);
  return result;
}
export function arkBalanceView(wallet: ArkReads,observedContracts?:import("@arkade-os/sdk").ContractWithVtxos[]) {
  // getBalance has no public rail filter. Keep its SDK bucketing, but restrict
  // the public manager read to ordinary Ark contracts: a discovered boarding
  // contract would otherwise sync Bitcoin even with getBoardingUtxos disabled.
  // Receiving observes those inputs separately. Selection stays on the real wallet.
  return new Proxy(wallet,{get(target,name,receiver){
    if(name==="getBoardingUtxos")return async()=>[];
    if(name==="getContractManager")return async()=>{
      const manager=await (target as Wallet).getContractManager();
      return new Proxy(manager,{get(owner,method,view){
        if(method==="getContractsWithVtxos")return (...[filter,pageSize,options]:Parameters<typeof manager.getContractsWithVtxos>)=>
          observedContracts?Promise.resolve(observedContracts):owner.getContractsWithVtxos({...filter,type:ownedContractTypes},pageSize,{...options,maxSyncAgeMs:DISPLAY_SYNC_MAX_AGE_MS});
        return Reflect.get(owner,method,view);
      }});
    };
    return Reflect.get(target,name,receiver);
  }});
}
export const localArkSnapshot=(wallet:ArkReads,inputBindingsKnown:boolean)=>readArkSnapshot(wallet,inputBindingsKnown,true);
async function readArkSnapshot(wallet: ArkReads,inputBindingsKnown:boolean,local=false) {
  // One read-scoped SDK snapshot, never a persisted/display authorization cache.
  // Both public SDK projections use the same ordinary, unspent contract scope.
  // History retains its separate full scope; dispatch still reads fresh exclusions.
  const manager=await wallet.getContractManager(),filter={type:ownedContractTypes};
  const contracts=local?await manager.getStoredContractsWithVtxos(filter,{unspentOnly:true}):
    await manager.getContractsWithVtxos(filter,undefined,{unspentOnly:true,maxSyncAgeMs:DISPLAY_SYNC_MAX_AGE_MS,requireSynced:inputBindingsKnown});
  const reporting=arkBalanceView(wallet,contracts.map(row=>row.vtxos.some(coin=>coin.assets?.length)
    ? {...row,vtxos:row.vtxos.filter(coin=>!coin.assets?.length)} : row));
  const [address, eligible] = await Promise.all([
    wallet.getAddress(),
    inputBindingsKnown?reporting.getSpendableVtxos({ withRecoverable: true, maxSyncAgeMs: DISPLAY_SYNC_MAX_AGE_MS, requireSynced: !local }):[],
  ]);
  const balance=await reporting.getBalance();
  const now = { timestamp: new Date() };
  const coins: Awaited<ReturnType<ArkReads["getSpendableVtxos"]>> = [];
  let available = 0n, recoverable = 0n, subdust = 0n;
  for (const coin of eligible) {
    if (!Number.isSafeInteger(coin.value) || coin.value < 0)
      throw new Error("Invalid Ark amount.");
    if (canSpendOffchain(coin, now)) {
      coins.push(coin);
      available += BigInt(coin.value);
    }
    else if (canRecoverOnchain(coin, now)) {
      const value=BigInt(coin.value);
      recoverable+=value;
      if(value<wallet.dustAmount)subdust+=value;
    }
  }
  const total=balance.total-balance.boarding.total-balance.unrolled;
  if(!Number.isSafeInteger(total)||total<0)throw new Error("Invalid Ark balance.");
  return {address,totalSats:String(total),reservedSats:String(balance.pendingSettlement+balance.reserved+balance.gated),
    availableSats:available.toString(),recoverableSats:recoverable.toString(),pendingRecoverySats:String(balance.pendingRecovery??0),
    belowMinimum:subdust>0n?{sats:String(subdust),minimum:String(wallet.dustAmount)}:undefined,coins};
}

// SDK 0.5 has no Ark-only history option. After a contract event it has already
// synchronized; reuse its public freshness check instead of fetching/writing the
// same outputs again. Initial/explicit reads still sync. Never narrow
// history's contract filter: gated contracts classify escrow deposits/returns.
export function arkOnlyHistory(wallet:Wallet,observed:boolean|"local"=false){
  const view=new Proxy(wallet,{get(target,name,receiver){
    if(name==="getBoardingTxs")return async()=>({boardingTxs:[],commitmentsToIgnore:new Set<string>()});
    // The SDK may look up an unknown transaction timestamp. The local pass
    // leaves it unknown; only live history may query the indexer.
    if(name==="indexerProvider"&&observed==="local")return {getVtxos:async()=>({vtxos:[]})};
    if(name==="getContractManager")return async()=>{
      const manager=await target.getContractManager();
      return new Proxy(manager,{get(owner,method,view){
        if(method==="getContractsWithVtxos")return (...[filter,pageSize,options]:Parameters<typeof manager.getContractsWithVtxos>)=>
          observed==="local"?owner.getStoredContractsWithVtxos(filter):owner.getContractsWithVtxos(filter,pageSize,{...options,maxSyncAgeMs:
            observed&&owner.getSyncState().mode==="online"?DISPLAY_SYNC_MAX_AGE_MS:0});
        return Reflect.get(owner,method,view);
      }});
    };
    return Reflect.get(target,name,receiver);
  }});
  return wallet.getTransactionHistory.call(view);
}
