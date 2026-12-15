import {showReceiveReceipts} from "./receive-observations";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { wallet } from "./client";
import {ActivityRow,ActivityReceipt,type Confirmation} from "./ActivityView";
import {LightningReceipt} from "./LightningReceipt";
import { Button, Empty, Notice } from "../ui/controls";
import { SuccessSplash } from "../ui/SuccessSplash";
import { feedbackHaptic } from "../ui/feedback";
import type { WalletState } from "./types";
import type {Trade} from "../protocol";
import {participantRole} from "../trade/lifecycle";
import {celebratable,activityOrder,markPaymentSeen} from "./activity-presentation";
import type {
  WalletActivity as Entry,
  ActivityList,
  WalletActivityPage,
} from "./activity";

function sameEntry(a: Entry, b: Entry) {
  const keys = Object.keys(a) as (keyof Entry)[];
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => a[key] === b[key])
  );
}

export function mergeActivityPage(
  current: ActivityList,
  page: WalletActivityPage,
): ActivityList {
  const changed = new Map(
    [...page.items, ...page.updates].map((row) => [row.id, row]),
  );
  const removed = new Set(page.removed);
  const items = current.items.filter((row) => !removed.has(row.id)).map((row) => {
    const update = changed.get(row.id);
    return update && !sameEntry(row, update) ? update : row;
  });
  const known = new Set(items.map((row) => row.id));
  for (const row of page.items)
    if (!known.has(row.id)) {
      items.push(row);
      known.add(row.id);
    }
  return { items, next: page.next };
}

const noTrades:Trade[]=[];
const noActor=()=>undefined;
const noProjection={rows:[] as Entry[],covered:new Set<string>()};
const noBindings={txids:[] as string[],spends:[] as import("../trade/activity").TradeSpend[]};
export function WalletActivity({
  state,
  visible,
  hideSplashAmount,
  openWallet,
  onSettings,
  list = true,
  trades=noTrades,actorFor=noActor,onTrade,
}: {
  state: WalletState;
  visible: boolean;
  hideSplashAmount?: boolean;
  openWallet: () => void;
  onSettings: () => void;
  // Home keeps this owner for its observed-payment confirmation and renders no
  // list; the Activity page owns the rows.
  list?: boolean;
  trades?:Trade[];actorFor?:(trade:Trade)=>string|undefined;onTrade?:(id:string)=>void;
}) {
  const [page, setPage] = useState<ActivityList>({ items: [] }),
    [localRows,setLocalRows]=useState<Entry[]>([]),
    [loaded, setLoaded] = useState(false),
    [loading, setLoading] = useState(false),
    [splashID, setSplashID] = useState<string>();
  // Rows already settled when this wallet opened, or already celebrated. Old
  // history must not applaud, and one row must not fire twice across refreshes.
  const settledBefore = useRef<Set<string> | null>(null);
  const displayed = useRef(page);
  const [observedTransactions,setObservedTransactions]=useState<{id:string;createdAt?:number}[]>([]);
  const owned=useMemo(()=>trades.filter(trade=>trade.details&&participantRole(trade,actorFor(trade))),[trades,actorFor]);
  const needsProjection=owned.length>0;
  const [projection,setProjection]=useState<typeof import("../trade/activity")>();
  const [projectionError,setProjectionError]=useState(false);
  const [projectionRetry,retryProjection]=useState(0);
  useEffect(()=>{
    if(!visible||!needsProjection||projection)return;
    let current=true;
    setProjectionError(false);
    void import("../trade/activity").then(module=>{
      if(current)setProjection(module);
    }).catch(()=>{if(current)setProjectionError(true);});
    return ()=>{current=false;};
  },[visible,needsProjection,projection,projectionRetry]);
  const projected=useMemo(()=>projection?.tradeActivity(owned,actorFor,observedTransactions)??noProjection,[projection,owned,actorFor,observedTransactions]);
  const {next}=page;
  const waitingForProjection=needsProjection&&!projection;
  const items=useMemo(()=>!loaded?localRows:waitingForProjection?[]:[...page.items.filter(row=>!row.txid||!projected.covered.has(row.txid)),...projected.rows].sort(activityOrder),[loaded,localRows,page.items,projected,waitingForProjection]);
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [selected,setSelected]=useState<string>();
  const splash = splashID ? items.find(row => row.id === splashID && celebratable(row)) : undefined;
  const homeReceipt = !list && selected ? items.find(row => row.id === selected) : undefined;
  useEffect(()=>{
    setSelected(undefined);
    setSplashID(undefined);
  },[visible,list,state.accountID,state.sessionActor]);
  useEffect(() => {
    settledBefore.current = null;
  }, [state.accountID]);
  // One quiet celebration when the projection newly observes a payment. It is
  // feedback only: the row below stays the durable statement of what happened.
  useEffect(() => {
    if (!state.accountID || !loaded) return;
    const initial = !settledBefore.current;
    const seen = settledBefore.current ??= new Set<string>();
    const fresh = items.filter(row => celebratable(row) && markPaymentSeen(seen, row));
    if (initial || !visible || !fresh.length) return;
    if (fresh.some(row => row.direction === "in")) feedbackHaptic("confirm", 650);
    if (showReceiveReceipts(state.accountID, fresh)) return;
    // Don't interrupt another dialog or present a batch as a single payment.
    if (fresh.length === 1 && !document.querySelector("dialog[open]"))
      setSplashID(fresh[0].id);
  }, [items, loaded, visible, state.accountID]);
  const failed = useRef<{ before?: string; refresh: boolean } | undefined>(
    undefined,
  );
  const bindings=useMemo(()=>projection?.tradeActivityBindings(owned)??noBindings,[projection,owned]);
  const bindingsKey=useMemo(()=>`${bindings.txids.join(",")}|${bindings.spends.map(s=>`${s.id}:${s.inputs.map(i=>`${i.txid}:${i.vout}:${i.spender??""}`).join("+")}`).join(",")}`,[bindings]);
  const reading = useRef(false),
    requested = useRef(false),
    current = useRef({ state, visible, openWallet, trades, bindings, onTrade });
  current.current = { state, visible, openWallet, trades, bindings, onTrade };
  const openSaved = useCallback((row:Entry) => {
    if(row.tradeID) current.current.onTrade?.(row.tradeID);
    else if(row.nativeIntent || row.lightningReceiptID || !["prepared", "submitted"].includes(row.status))
      setSelected(previous=>previous===row.id?undefined:row.id);
    else current.current.openWallet();
  }, []);
  const generation = useRef(0);
  // The account key remounts this view. An old account's completion/finally
  // cannot publish data or clear a new account's in-flight request.
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  async function load(before?: string, refresh = false) {
    if (!state.accountID || (needsProjection && !projection)) return;
    if (reading.current) {
      requested.current = true;
      return;
    }
    reading.current = true;
    setLoading(true);
    const version = generation.current;
    try {
      const { bindings: activeBindings } = current.current;
      const result = (
        await wallet.activity({
          account: state.accountID,
          before,
          refresh,
          ids: displayed.current.items.map((row) => row.id),
          tradeTxids:activeBindings.txids,tradeSpends:activeBindings.spends,
        })
      ).activity!;
      if (version !== generation.current) return;
      // Update the ref before a coalesced follow-up: React may not have committed
      // the More response yet, but that follow-up must reconcile its new IDs.
      // A cursor page introduces older payments to the view. Its updates to
      // already displayed rows can still be genuine new completions.
      if (before && settledBefore.current) {
        for (const row of result.items) {
          if (celebratable(row)) markPaymentSeen(settledBefore.current, row);
        }
      }
      displayed.current = mergeActivityPage(displayed.current, result);
      setPage(displayed.current);setObservedTransactions(result.observedTransactions??[]);
      if (!before) setLoaded(true);
      if (failed.current?.before === before) {
        failed.current = undefined;
        setError("");
      }
    } catch {
      if (version === generation.current) {
        // A head update cannot replace the cursor of a failed More request.
        if (!failed.current || before !== undefined)
          failed.current = { before, refresh };
        setError(
          "Wallet activity is unavailable. Your saved operations are unchanged.",
        );
      }
    } finally {
      if (version !== generation.current) return;
      reading.current = false;
      setLoading(false);
      if (requested.current) {
        requested.current = false;
        if (current.current.visible && current.current.state.connected)
          void load();
      }
    }
  }
  useEffect(()=>{
    if(!list||!visible||!state.accountID||loaded||localRows.length)return;
    let current=true;
    void wallet.activity({account:state.accountID,local:true,ids:[]}).then(result=>{
      if(current&&result.activity?.items.length)setLocalRows(result.activity.items);
    },()=>{});
    return ()=>{current=false;};
  },[list,visible,state.accountID,state.sessionActor,state.address,loaded,localRows.length]);
  useEffect(() => {
    if (visible && state.connected) void load();
  }, [visible, state.connected, state.activityRevision,bindingsKey,waitingForProjection]);
  const checkBitcoin = useCallback(async (id: string) => {
    const version = generation.current;
    setConfirmation({ id, pending: true });
    try {
      await wallet.withdrawal({ action: "check", id });
      if (version === generation.current)
        setConfirmation({ id, pending: false });
    } catch (error) {
      if (version === generation.current)
        setConfirmation({
          id,
          pending: false,
          error:
            error instanceof Error
              ? error.message
              : "Bitcoin confirmation is unavailable. Retry this saved withdrawal.",
        });
    }
  }, []);
  return (
    <>
    {visible && splash && (
      <SuccessSplash key={splash.id}
        splash={{id:splash.id, amount:splash.amount, direction:splash.direction,
          channel:splash.kind==="Ark transfer"?"Ark":"Lightning"}}
        hideAmount={hideSplashAmount} onDone={() => setSplashID(undefined)}
        onReceipt={() => {setSplashID(undefined);setSelected(splash.id);}} />
    )}
    {visible && homeReceipt && <ActivityReceipt row={homeReceipt} onClose={()=>setSelected(undefined)}/>}
    {list && <section aria-label="Wallet activity" aria-busy={loading} hidden={!visible}>
      <div className="activity-toolbar">
        <p className="caption">
          Wallet payments, locked trade funds and completed trade movements.
        </p>
        <Button
          variant="quiet"
          aria-label="Refresh wallet activity"
          disabled={loading || !state.connected}
          onClick={() => void load(undefined, true)}
        >
          <RefreshCw aria-hidden="true" className={loading?"pending-icon":undefined}/>
          Refresh
        </Button>
      </div>
      {!state.connected && (
        <Button onClick={() => openWallet()}>Open wallet to connect</Button>
      )}
      <p
        className="loading-status activity-progress-slot"
        role="status"
        style={{ visibility: loading ? "visible" : "hidden" }}
      >
        Updating wallet activity…
      </p>
      <div className="payment-history">
        {items.map(row => (
          <ActivityRow key={row.id}
            row={row}
            openWallet={openSaved}
            onMovementReceipt={setSelected}
            selected={row.id===selected}
            checkBitcoin={loaded?checkBitcoin:undefined}
            confirmation={confirmation?.id===row.id ? confirmation : undefined}
          >
            {visible && row.id===selected && (row.lightningReceiptID
              ? <LightningReceipt id={row.lightningReceiptID} state={state}
                  onClose={()=>setSelected(undefined)} onSettings={onSettings}/>
              : <ActivityReceipt row={row} onClose={()=>setSelected(undefined)}/>)}
          </ActivityRow>
        ))}
      </div>
      {loaded && !waitingForProjection && !items.length && !error && (
        <Empty title="No wallet payments yet.">
          Send or receive Bitcoin to get started.
        </Empty>
      )}
      {visible&&needsProjection&&projectionError&&(
        <Notice tone="caution" role="status">Trade activity could not load. <Button onClick={()=>retryProjection(value=>value+1)}>Retry trade activity</Button></Notice>
      )}
      {error && (
        <Notice tone="danger" role="status">
          {error}
        </Notice>
      )}
      {(next || error) && (
        <Button
          className="load-more"
          disabled={loading}
          onClick={() =>
            void load(
              error ? failed.current?.before : next,
              error ? failed.current?.refresh : false,
            )
          }
        >
          {error ? "Retry wallet activity" : "More wallet activity"}
        </Button>
      )}
    </section>}
    </>
  );
}
