import {AmberDashboard} from "./AmberDashboard";
import { NetworkLabel } from "../ui/NetworkLabel";
import {coordinator,closeCoordinator,type SavedServiceAttempt,type ServiceOperation} from "../service";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CSVMultisigTapscript, SingleKey, type Wallet } from "@arkade-os/sdk";
import { hex, unhex, POLICY, type Trade, type Receipt } from "../protocol";
import { allocateContributions, returnContributions, type Allocation } from "./terms";
import { read, writeCommand } from "./storage";
import {
  approverRoles,
  details,
  payoutTemplate,
  roleOf,
  rulingConsent,
  requiredRulingExecutor,
  rulingDigest,
  settlementPlan,
  validatePayoutBundle,
  verifyDispute,
  verifyRuling,
  type Payout,
  type RulingApprovers,
  type SignedTradeCommand,
} from "./model";
import {psbtString} from "../wallet/psbt";
import {
  arbiterCommand,
  decryptEvidence,
  type SelectedEvidence,
} from "../wallet/dispute";
import { Button, Disclosure, Field, Notice } from "../ui/controls";
import { Scale } from "lucide-react";
import { Persona } from "../ui/Persona";
import {Brand} from "../ui/Brand";
import { AdminBoard, type AdminQuery, type AdminSnapshot } from "./AdminBoard";
import {DisputeAllocation,allocationDraft,allocationFromDraft,type AllocationDraft} from "./DisputeAllocation";
import {RulingReview} from "./RulingReview";
import {BitcoinDisputeInspection} from "../wallet/BitcoinDispute";

// The existing arbiter key stays in memory in this tab. Each participant may
// disclose the frozen complete chat or no chat; neither participant's chat key
// nor wallet phrase is requested.
export function Arbiter() {
  const live = useRef(true),
    fileRead = useRef(0);
  const key = useRef<Uint8Array>(undefined),
    pending = useRef<SignedTradeCommand>(undefined);
  const [loaded, setLoaded] = useState(false),
    [id, setID] = useState(""),
    [trade, setTrade] = useState<Trade>();
  const [script, setScript] = useState(""),
    [evidence, setEvidence] = useState<
      { actor: string; value: SelectedEvidence }[]
    >([]);
  const [draft,setDraft]=useState<AllocationDraft>(()=>allocationDraft(returnContributions("buyer")));
  const [reviewed, setReviewed] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [caseOpen, setCaseOpen] = useState(false),
    [dashboardRevision, setDashboardRevision] = useState(0);
  const [renewalStatus,setRenewalStatus]=useState("");
  const [approvers,setApprovers]=useState<RulingApprovers>("either");
  const [confirmation,setConfirmation]=useState<{token:string;allocation:Allocation;approvers:RulingApprovers;owner:Uint8Array}>();
  const submitting=useRef(false);
  const resultHeading = useRef<HTMLHeadingElement>(null),
    focusResult = useRef(false);
  const rulingID = trade
    ? details(trade).ruling?.command.command_id
    : undefined;
  const tradeDetails = trade ? details(trade) : undefined;
  const requiredExecutor=trade&&requiredRulingExecutor(trade,tradeDetails);
  const executorActor=tradeDetails&&["buyer","seller"].includes(tradeDetails.executor??"")
    ?trade!.maker_role===tradeDetails.executor?tradeDetails.maker.actor:tradeDetails.taker?.actor:undefined;
  const disputeOpener = tradeDetails?.dispute?.command.actor;
  const openerRole =
    trade && disputeOpener ? roleOf(trade, disputeOpener) : undefined;
  const pool=tradeDetails?.locks.reduce((sum,lock)=>sum+BigInt(lock.value),0n)??0n;
  let allocation:Allocation|undefined, awards:ReturnType<typeof allocateContributions>|undefined;
  try {
    allocation=tradeDetails?.ruling?tradeDetails.allocation:allocationFromDraft(draft);
    if(trade&&allocation)awards=allocateContributions(tradeDetails!.locks,allocation);
  } catch { /* An incomplete allocation keeps review disabled. */ }
  const reviewToken=JSON.stringify([trade?.id,trade?.revision,tradeDetails?.generation,Object.values(tradeDetails?.evidence??{}).map(item=>item.command.command_id).sort(),allocation,approvers]);
  const currentReview=useRef(reviewToken);currentReview.current=reviewToken;
  function reviewRuling(){
    if(renewalStatus||!trade||!key.current||!allocation||!awards||!reviewed||busy)return;
    const saved=pending.current&&JSON.parse(pending.current.command.payload);
    setConfirmation({token:reviewToken,allocation:saved?.allocation??allocation,approvers:saved?.approvers??approvers,owner:key.current});
  }
  useLayoutEffect(() => {
    if (busy || !focusResult.current) return;
    focusResult.current = false;
    resultHeading.current?.focus({ preventScroll: true });
    resultHeading.current?.scrollIntoView({
      block: "start",
      behavior: "instant",
    });
  }, [busy, rulingID]);
  useEffect(
    () => () => {
      live.current = false;
      key.current?.fill(0);closeCoordinator();
    },
    [],
  );
  function requireSession(owner: Uint8Array | undefined) {
    if (!owner || key.current !== owner || !live.current) throw new Error("Platform session changed.");
  }
  async function request<T>(signed:SignedTradeCommand,operation:ServiceOperation="arbiter"):Promise<T>{
    const owner=key.current,guard=()=>requireSession(owner);guard();
    const channel=await coordinator();guard();
    if(signed.command.action!=="ruling"){const value=await channel.call<T>(operation,signed);guard();return value;}
    const id=`arbiter:${signed.command.trade_id}:${signed.command.expected_revision}`;
    const saved=await read<{id:string;signed:SignedTradeCommand;status:string;transport?:SavedServiceAttempt}>("commands",id);guard();
    if(saved?.transport){
      try{const receipt=await channel.call<T>("receipt",signed);guard();return receipt;}
      catch(error){if((error as {status?:number}).status!==404)throw error;}
    }
    const response=await channel.sendSaved(operation,signed,saved?.transport,
      transport=>writeCommand({id,signed,status:"pending",transport},guard),guard);
    guard();
    const result=JSON.parse(response.payload);if(response.status>=400)throw Object.assign(new Error(result.message),{code:result.code});return result as T;
  }
  const query = useCallback(async (value: AdminQuery) => {
    if (!key.current) throw new Error("Load the platform key first.");
    const identity = SingleKey.fromPrivateKey(key.current);
    return request<AdminSnapshot>(await arbiterCommand(identity, {
      id: "00000000-0000-4000-8000-000000000000", revision: "0",
    }, "admin", { ...value, at: Math.floor(Date.now() / 1000) }), "admin");
  }, []);
  async function review(selected = id) {
    if (busy || pending.current || !key.current) return;
    const owner=key.current;
    setID(selected);
    setCaseOpen(true);
    setTrade(undefined);
    setEvidence([]);
    setReviewed(false);
    focusResult.current = true;
    setBusy(true);
    setError("");
    try {
      const identity = SingleKey.fromPrivateKey(key.current!);
      const result = await request<{ trade: Trade; checkpointScript: string; chat: SignedTradeCommand[]; renewalStatus?:string }>(
        await arbiterCommand(identity, { id: selected, revision: "0" }, "review", {
          at: Math.floor(Date.now() / 1000),
        }),
      );
      if (!live.current) return;
      verifyDispute(result.trade);
      const ruling=details(result.trade).ruling;
      if(ruling)verifyRuling(result.trade);
      if (
        details(result.trade).arbiter !== hex(await identity.xOnlyPublicKey())
      )
        throw new Error("This key does not match the platform for this trade.");
      setEvidence(
        Object.values(details(result.trade).evidence ?? {}).map((s) => ({
          actor: s.command.actor,
          value: decryptEvidence(key.current!, result.trade, s, result.chat),
        })),
      );
      setRenewalStatus(result.renewalStatus??"");
      setTrade(result.trade);
      setScript(result.checkpointScript);
      setReviewed(false);
      const restored=details(result.trade);
      setApprovers(restored.priorRuling&&restored.approvers?restored.approvers:"either");
      setDraft(allocationDraft(restored.priorRuling&&restored.allocation?restored.allocation:returnContributions(result.trade.maker_role)));
      setConfirmation(undefined);
      const saved = await read<{
        id: string;
        signed: SignedTradeCommand;
        status: string;
      }>("commands", `arbiter:${result.trade.id}:${ruling?.command.expected_revision??result.trade.revision}`);
      if(!live.current||key.current!==owner)return;
      if(saved?.status==="pending"&&ruling){
        if(rulingDigest(saved.signed)!==rulingDigest(ruling))throw new Error("Another ruling is saved for this trade. The earlier signed decision is retained.");
        // Inspection only retrieves the original committed receipt. Even an
        // empty lookup cannot dispatch a ruling from this read-only path.
        const channel=await coordinator();
        if(!live.current||key.current!==owner)return;
        const receipt=await channel.call<Receipt>("receipt",saved.signed);
        if(!live.current||key.current!==owner)return;
        await writeCommand({...saved,status:"done",receipt},()=>requireSession(owner));
      }
      if (saved?.status === "pending" && !details(result.trade).ruling) {
        pending.current = saved.signed;
        setReviewed(true);
        const retained=JSON.parse(saved.signed.command.payload).allocation as Allocation|undefined;
        const signer=JSON.parse(saved.signed.command.payload).approvers;if(approverRoles(signer).length)setApprovers(signer);
        if(retained)setDraft(allocationDraft(retained));
      }
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : "Review failed.");
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function rule() {
    const review=confirmation;
    if(submitting.current||busy||!trade||!reviewed||!evidence.length||!review)return;
    const sessionGuard=()=>requireSession(review.owner);
    const guard=()=>{if(!live.current||key.current!==review.owner||currentReview.current!==review.token)throw new Error("The case or platform session changed. Go back and review the current terms.");};
    submitting.current=true;
    setBusy(true);
    setError("");
    try {
      guard();
      if (!pending.current) {
        const fresh=await request<{trade:Trade;checkpointScript:string;chat:SignedTradeCommand[];renewalStatus?:string}>(await arbiterCommand(SingleKey.fromPrivateKey(review.owner),trade,"review",{at:Math.floor(Date.now()/1000)}));guard();
        const freshDetails=details(fresh.trade),shownDetails=details(trade);
        if(fresh.trade.id!==trade.id||fresh.trade.revision!==trade.revision||freshDetails.generation!==shownDetails.generation||JSON.stringify(Object.values(freshDetails.evidence??{}).map(s=>s.command.command_id).sort())!==JSON.stringify(Object.values(shownDetails.evidence??{}).map(s=>s.command.command_id).sort())){
          setTrade(undefined);setReviewed(false);setConfirmation(undefined);throw new Error("The case changed. Select Review submissions to read the updated case before signing.");
        }
        if(fresh.renewalStatus){setRenewalStatus(fresh.renewalStatus);setReviewed(false);setConfirmation(undefined);return;}
        verifyDispute(fresh.trade,freshDetails);
        if(fresh.trade.policy_id!==POLICY)throw new Error("This trade does not authorize the current ruling policy.");
        const currentTrade=fresh.trade,d=freshDetails,allocation=review.allocation,approvers=review.approvers;
        const awards=allocateContributions(d.locks,allocation),identity=SingleKey.fromPrivateKey(review.owner);
        const wallet={serverUnrollScript:CSVMultisigTapscript.decode(unhex(script))} as Wallet;
        const bundles:Partial<Record<"buyer"|"seller",Payout>>={};
        for(const executor of approverRoles(approvers)){
          const plan=settlementPlan(currentTrade,{outcome:"dispute",allocation,approvers,executor,parsed:d});
          const template=payoutTemplate(wallet,plan);
          const sign=async(tx:Parameters<typeof identity.sign>[0])=>{guard();const signed=await identity.sign(tx);guard();return psbtString(signed);};
          const payout={signedArkTx:await sign(template.arkTx),checkpointTxs:await Promise.all(template.checkpoints.map(sign)),pendingProof:await sign(template.proof)};
          validatePayoutBundle(plan,payout,template,[d.arbiter]);bundles[executor]=payout;
        }
        guard();
        pending.current=await arbiterCommand(identity,currentTrade,"ruling",{generation:d.generation,dispute:d.dispute!.command.command_id,allocation,approvers,
          feeSats:awards.arbiter.toString(),penaltySats:"0",reviewed:true,evidenceIDs:Object.values(d.evidence??{}).map(s=>s.command.command_id).sort(),bundles});
      }
      // Pending bytes now define the retry even if the popup is reopened.
      const signed=pending.current;
      if(!live.current||key.current!==review.owner)throw new Error("Platform session changed.");
      // Every transport attempt, including retry after a failed local save,
      // must follow the exact durable command. Never create a new ruling here.
      const slot=`arbiter:${signed.command.trade_id}:${signed.command.expected_revision}`;
      const retained=await read<Record<string,unknown>>("commands",slot);
      await writeCommand({...retained,id:slot,signed,status:"pending"},guard);
      guard();
      const receipt=await request<Receipt>(signed);
      if(!live.current||key.current!==review.owner)return;
      await writeCommand({
        id: `arbiter:${signed.command.trade_id}:${signed.command.expected_revision}`,
        signed,
        status: "done",
        receipt,
      }, sessionGuard);
      sessionGuard();
      focusResult.current = true;
      setTrade(receipt.trade);
      setDashboardRevision(value => value + 1);
      pending.current = undefined;setConfirmation(undefined);
    } catch (e) {
      if (!live.current || key.current !== review.owner) return;
      if (
        (e as { code?: string }).code === "revision_changed" &&
        pending.current
      ) {
        const signed = pending.current;
        try {
          await writeCommand({
            id: `arbiter:${signed.command.trade_id}:${signed.command.expected_revision}`,
            signed,
            status: "rejected",
          }, sessionGuard);
          sessionGuard();
        } catch {
          if (live.current && key.current === review.owner) setError("The signed ruling is saved. Resend it to check its result.");
          return;
        }
        pending.current = undefined;
        setReviewed(false);
        setError(
          "The trade changed. Review the current submissions before signing another ruling.",
        );
      } else
        setError(
          e instanceof Error
            ? e.message
            : "The signed ruling is saved. Resend it to check its result.",
        );
    } finally {
      submitting.current=false;setBusy(false);
    }
  }
  async function closeCase() {
    if (busy) return;
    const owner=key.current;
    try {
      if (pending.current) {
        const signed = pending.current;
        const id=`arbiter:${signed.command.trade_id}:${signed.command.expected_revision}`;
        await writeCommand({...await read<Record<string,unknown>>("commands",id),id,signed,status:"pending"},()=>requireSession(owner));
        requireSession(owner);
      }
      pending.current = undefined;
      setCaseOpen(false); setTrade(undefined); setEvidence([]); setError("");
    } catch { setError("The ruling could not be saved on this device. Try saving it again before leaving this case."); }
  }
  return (
    <div className="arbiter-page admin-page" data-application>
      <header className="shell-topbar">
        <a className="brand" href="/">
          <Brand/>
        </a>
        <NetworkLabel administration />
      </header>
      <main>
        <header className="page-title">
          <div>
            <h1>Administration</h1>
            <p>{loaded ? "Key loaded in this tab." : "Platform activity and dispute resolution."}</p>
          </div>
          {loaded ? <Button onClick={() => {
              if (busy) return;
              fileRead.current++; key.current?.fill(0); key.current = undefined;closeCoordinator();
              pending.current = undefined; setLoaded(false); setTrade(undefined);
              setEvidence([]); setCaseOpen(false); setError("");
            }} disabled={busy}>Lock administration</Button> : <Scale aria-hidden="true" />}
        </header>
        {!loaded&&<AmberDashboard/>}
        <section hidden={loaded} className="admin-access form-stack" aria-label="Platform access">
            {!loaded && <h2>Unlock administration</h2>}
            <Field
              label="Platform key file"
              hint={
                loaded
                  ? "Key loaded in this tab."
                  : "The existing 32-byte private key stays in this tab's memory."
              }
            >
              <input
                type="file"
                disabled={loaded || busy || !!pending.current}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  if (file.size !== 32) {
                    setError("Use the existing 32-byte platform key file.");
                    return;
                  }
                  const version = ++fileRead.current;
                  void file.arrayBuffer().then((buffer) => {
                    const raw = new Uint8Array(buffer);
                    if (!live.current || version !== fileRead.current) {
                      raw.fill(0);
                      return;
                    }
                    if (raw.length !== 32) {
                      raw.fill(0);
                      setError("Use the existing 32-byte platform key file.");
                      return;
                    }
                    try { SingleKey.fromPrivateKey(raw); } catch {
                      raw.fill(0); setError("This file is not a valid platform key."); return;
                    }
                    key.current?.fill(0);
                    key.current = raw;
                    setLoaded(true);
                    setTrade(undefined);
                    setEvidence([]);
                    setCaseOpen(false);
                    setError("");
                  }).catch(() => setError("The key file could not be read. Try again."));
                }}
              />
            </Field>
            {!loaded && error && <Notice tone="danger">{error}</Notice>}
        </section>
        {loaded && <>
          <div hidden={caseOpen}>
            <AdminBoard query={query} revision={dashboardRevision} disabled={busy || !!pending.current} onSelect={selected => void review(selected)} />
          </div>
          <div hidden={!caseOpen} className="admin-case">
            <Button disabled={busy} onClick={() => void closeCase()}>Back to dashboard</Button>
            <p className="caption">The designated trader must approve the ruling before funds can move. A deadline alone does not prove nonpayment.</p>
          </div>
          <div className={caseOpen ? "admin-case-layout" : "admin-case-lookup"}>
          <section className="form-stack" aria-label="Find a dispute">
            <h2>Find a dispute</h2>
            <Field label="Trade ID">
              <input
                value={id}
                disabled={busy || !!pending.current}
                onChange={(event) => setID(event.target.value)}
              />
            </Field>
            <Button
              disabled={!loaded || busy || !!pending.current}
              onClick={() => void review()}
            >
              Review submissions
            </Button>
            {busy && (
              <p role="status" className="loading-status">
                Opening the dispute…
              </p>
            )}
            {!trade && error && <Notice tone="danger">{error}</Notice>}
          </section>
          <section
            className="form-stack"
            aria-label="Dispute submissions"
            hidden={!caseOpen}
          >
            {!trade ? (
              <div className="empty-state">
                <h2>Evidence will appear here</h2>
                <p>
                  Load the platform key and a trade reference. Each trader
                  can send one statement with the complete frozen chat or no chat.
                </p>
              </div>
            ) : (
              <>
                <header>
                  <p className="context-label">
                    Trade {trade.id.slice(-6)} · {trade.state}
                  </p>
                  <h2 ref={resultHeading} tabIndex={-1}>
                    {rulingID
                      ? "Exact ruling saved."
                      : "Review the submissions"}
                  </h2>
                  {rulingID && (
                    <Notice tone="positive">
                      {executorActor&&rulingConsent(trade,executorActor)?`The ${tradeDetails!.executor}'s approval is saved. Payment is not yet confirmed.`:
                       requiredExecutor?`The ${requiredExecutor} must review and approve this payment.`:
                       tradeDetails!.approvers==="either"?"Either trader may approve. The first accepted approval starts settlement.":`The ${tradeDetails!.approvers} may approve this payment.`}
                    </Notice>
                  )}
                </header>
                {renewalStatus && <Notice tone="caution">{renewalStatus}</Notice>}
                {disputeOpener && (
                  <section className="arbiter-opener" aria-label="Dispute opener">
                    <Persona
                      publicKey={disputeOpener}
                      appearance={
                        disputeOpener === tradeDetails!.maker.actor
                          ? tradeDetails!.maker.appearance
                          : tradeDetails!.taker?.appearance
                      }
                    />
                    <div>
                      <p className="context-label">Dispute opened by</p>
                      <strong>
                        {openerRole
                          ? `The ${openerRole}`
                          : disputeOpener.slice(0, 12)}
                      </strong>
                    </div>
                  </section>
                )}
                <dl className="value-list" aria-label="Case summary">
                  <div><dt>Trade amount</dt><dd>{Number(trade.principal_sats).toLocaleString()} sats</dd></div>
                  <div><dt>Locked pool, including deposits</dt><dd>{pool.toLocaleString()} sats</dd></div>
                  <div><dt>Buyer statement</dt><dd>{evidence.some(item => roleOf(trade, item.actor) === "buyer") ? "Submitted" : "Not submitted"}</dd></div>
                  <div><dt>Seller statement</dt><dd>{evidence.some(item => roleOf(trade, item.actor) === "seller") ? "Submitted" : "Not submitted"}</dd></div>
                </dl>
                {evidence.map(({ actor, value }) => (
                  <section className="evidence-submission" key={actor}>
                    <header className="evidence-author">
                      <Persona
                        publicKey={actor}
                        name={false}
                        appearance={
                          actor === tradeDetails!.maker.actor
                            ? tradeDetails!.maker.appearance
                            : tradeDetails!.taker?.appearance
                        }
                      />
                      <div>
                        <h3>
                          {roleOf(trade, actor)
                            ? `${roleOf(trade, actor) === "buyer" ? "Buyer" : "Seller"} statement`
                            : "Participant statement"}
                        </h3>
                        <p className="caption">
                          {value.chatDisclosure === "all"
                            ? `Complete frozen chat · ${value.messages.length} ${value.messages.length === 1 ? "message" : "messages"}`
                            : "No chat shared"}
                        </p>
                      </div>
                    </header>
                    <p className="evidence-statement">{value.statement}</p>
                    {value.chatDisclosure === "all" && (
                      <Disclosure title="Complete frozen chat">
                        <div className="evidence-transcript">
                          {value.messages.map((message) => (
                            <blockquote key={message.id}>
                              <strong>
                                {roleOf(trade, message.actor) ?? "Participant"}
                              </strong>
                              <p>{message.text}</p>
                            </blockquote>
                          ))}
                        </div>
                      </Disclosure>
                    )}
                  </section>
                ))}
                <Disclosure title="Evidence and authorization limits">
                  <p>
                    Shared chat includes the full conversation saved when the dispute opened.
                    Traders cannot select individual messages. Chat alone does not prove
                    that the currency payment happened. A deadline does not prove nonpayment.
                  </p>
                  <p>Trade reference: {trade.id}</p>
                  <p>Funding generation: {details(trade).generation}</p>
                </Disclosure>
                {!details(trade).ruling ? (
                  <form
                    className="form-stack"
                    onSubmit={(event) => {
                      event.preventDefault();
                      reviewRuling();
                    }}
                  >
                    <h3>Review the dispute payment</h3>
                    <Button disabled={busy||!!pending.current||!!tradeDetails?.priorRuling} onClick={()=>{setDraft(allocationDraft(returnContributions(trade.maker_role)));setReviewed(false);}}>Return contributions</Button>
                    <DisputeAllocation trade={trade} draft={draft} disabled={busy||!!pending.current||!!tradeDetails?.priorRuling} onChange={value=>{setDraft(value);setReviewed(false);}}/>
                    <Field label="Who may approve" help={requiredExecutor?"The previously selected trader must approve the payment on the renewed escrow.":"The first accepted approval starts settlement. Only one trader's signature is required."}><select value={requiredExecutor??approvers} disabled={busy||!!pending.current||!!tradeDetails?.priorRuling} onChange={event=>{setApprovers(event.target.value as RulingApprovers);setReviewed(false);}}><option value="buyer">Buyer</option><option value="seller">Seller</option><option value="either">Either trader</option></select></Field>
                    <p className="caption">
                      Funding checks must confirm the trade amount and both deposits
                      before this payment can proceed.
                    </p>
                    {details(trade).locks.length !== 3 && <Notice>This trade is only partly funded. The current dispute policy does not allow a payment yet.</Notice>}
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={reviewed}
                        disabled={busy || !!pending.current}
                        onChange={(event) => setReviewed(event.target.checked)}
                      />
                      I reviewed every submitted statement and all shared chat.
                      This decision is not based on a deadline alone.
                    </label>
                    {error && <Notice tone="danger">{error}</Notice>}
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={
                        busy ||
                        !!renewalStatus || !reviewed ||
                        !evidence.length ||
                        (!pending.current&&(!awards||trade.policy_id!==POLICY)) ||
                        details(trade).locks.length !== 3
                      }
                    >
                      {pending.current
                        ? "Review saved ruling"
                        : "Review ruling"}
                    </Button>
                  </form>
                ) : awards ? <><DisputeAllocation trade={trade} allocation={tradeDetails!.allocation}/><BitcoinDisputeInspection key={rulingID} trade={trade} secret={()=>key.current}/></> : null}
              </>
            )}
          </section>
        </div>
        </>}
      </main>
      <RulingReview open={!!confirmation} trade={trade} allocation={confirmation?.allocation} approvers={confirmation?.approvers} saved={!!pending.current}
        busy={busy} stale={confirmation?.token!==reviewToken||confirmation?.owner!==key.current} error={error} onBack={()=>setConfirmation(undefined)} onConfirm={()=>void rule()}/>
    </div>
  );
}
