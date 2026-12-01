import {deviceKey,tradeActor,type WalletKeys} from "./keys";
import {standingWindowState,type StandingWindowState,type WindowDeclaration} from "./standing-window";
import {deviceScope,getSecret,putSecrets,listSecrets,secretKeys} from "./storage";
import {blindStanding,finalizeStanding,verifyStanding,standingTier,type StandingKeys,type StandingPass} from "../trade/standing";

// One account-scoped owner of this wallet's marketplace reputation. Every
// admission declares either the rolling pass or the explicit New state;
// there is no opt-out and no silent omission. Pass state persists only as
// AES-GCM ciphertext from a key derived once per session from this device's
// coordination key, and the additional authenticated data binds every record
// to this account, this logical record name and this issuer set — foreign
// or copied ciphertext cannot decrypt, and a decryption failure is corrupt
// state that blocks the affected standing operation, never "absent".
// Consumption is derived from the durable accepted command/receipt supplied
// by the caller's command owner, so a crash between the committed join and
// the local write cannot present an already-spent pass again. Definitive
// refusals persist a terminal disposition; only uncertainty keeps an exact
// retry, and nothing here can replay or reverse a financial effect.

export type StandingDeclaration = { new: true } | StandingPass | WindowDeclaration;
export type StandingProjection = { count: number; tier: string; pendingTrade?:string };
export type StandingJoin = { trade: string; role: "maker" | "taker" };

type Admit = { trade: string; role: "maker" | "taker"; kind: "new" | "pass"; count: number; serial: string };
type Redeemed = { count: number; serial: string };
type Pending = { trade: string; actor: string; count: number; blinded: string; inv: string; serial: string };
type Done = { outcome: "replaced" | "forfeited" | "none"; count: number };

const enc = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const admitKey = (trade: string) => `standing:admit:${trade}`;
const pendingKey = (trade: string) => `standing:pending:${trade}`;
const redeemedKey = (trade: string) => `standing:redeemed:${trade}`;
const doneKey = (trade: string) => `standing:done:${trade}`;
const terminal = ["completed", "withdrawn", "refunded", "resolved"];

export const standingPending = (message: string) => Object.assign(new Error(message), { code: "standing_pending" });
const standingCorrupt = () => standingPending("This wallet's standing state is unreadable and stays non-executable until it can be reconciled.");

export type StandingNotification = (error?:unknown)=>Promise<void>;

export type StandingOwner = {
  pendingTrades():Promise<string[]>;
  // Resolve admissions whose join command has since been accepted.
  // Uncertainty keeps its exact retry; nothing here replays a payment.
  reconcile(): Promise<void>;
  // The declaration signed into this join. Blocks plainly while an earlier
  // standing update is unresolved instead of presenting a stale or spent
  // pass or inventing a fresh New participant.
  admit(join: StandingJoin): Promise<StandingDeclaration>;
  // The join command committed: derive consumption from that fact. A storage
  // failure here only retains the intent; the accepted trade stands.
  settle(join: StandingJoin): Promise<void>;
  reject(join: StandingJoin): Promise<void>;
  // The one replacement this terminal trade role earns, through the caller's
  // durable command owner.
  claim(tradeID: string, state: string, actor: string, command: (payload: { count: number; blinded: string }) => Promise<{ standing?: { count: number; signature: string } }>, notify?:StandingNotification): Promise<StandingPass | undefined>;
  // The mandatory self-view: the verified pass or the explicit New state.
  projection(): Promise<StandingProjection>;
  window?:ReturnType<typeof standingWindowState>;
};

export function standingOwner(keys: WalletKeys, account: string, issuer: StandingKeys,
  accepted: ((join: StandingJoin) => Promise<boolean | "rejected">)|undefined,
  windowOptions?:{service:()=>Promise<string>;current:()=>void}): StandingOwner {
  const context = crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(issuer))).then(digest => hex(new Uint8Array(digest)));
  let secret: Promise<CryptoKey> | undefined;
  const key = () => (secret ??= (async () =>
    crypto.subtle.importKey("raw", new Uint8Array(deviceKey(keys, await deviceScope(account))), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]))());
  const aad = async (name: string) => enc.encode(`arket.standing.v1\u0000${account}\u0000${name}\u0000${await context}`);
  async function read<T>(name: string): Promise<{ state: "absent" } | { state: "ok"; value: T } | { state: "corrupt" }> {
    const raw = await getSecret(account, name);
    if (!raw) return { state: "absent" };
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: await aad(name) }, await key(), raw.slice(12));
      return { state: "ok", value: JSON.parse(new TextDecoder().decode(plain)) as T };
    } catch {
      return { state: "corrupt" }; // Never absent: copied or damaged ciphertext is not permission to re-mint.
    }
  }
  async function value<T>(name: string): Promise<T | undefined> {
    const found = await read<T>(name);
    if (found.state === "corrupt") throw standingCorrupt();
    return found.state === "ok" ? found.value : undefined;
  }
  async function seal(name: string, plain: unknown): Promise<[string, Uint8Array]> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: await aad(name) }, await key(), enc.encode(JSON.stringify(plain))));
    const out = new Uint8Array(iv.byteLength + ct.byteLength);
    out.set(iv); out.set(ct, iv.byteLength);
    return [name, out];
  }
  async function currentPass(): Promise<StandingPass | undefined> {
    const pass = await value<StandingPass>("standing:pass");
    if (!pass) return undefined;
    if (!await verifyStanding(issuer, pass)) throw standingCorrupt(); // A pass that fails its issuer is not a pass.
    return pass;
  }
  async function applyAdmitted(row: Admit): Promise<void> {
    // Consumption comes from the accepted join, never from the mere fact
    // that a pass was once readable.
    await putSecrets(account,
      [await seal(redeemedKey(row.trade), { count: row.count, serial: row.serial } satisfies Redeemed)],
      [admitKey(row.trade), ...(row.kind === "pass" ? ["standing:pass"] : [])]);
  }
  async function unresolved(): Promise<{ open: Admit[]; corrupt: string[] }> {
    const rows: Admit[] = [];
    const corrupt: string[] = [];
    for (const [storageKey, bytes] of await listSecrets(account, "standing:admit:")) {
      const name = storageKey.slice("secret:".length, -(`:${account}`).length);
      const trade = name.slice("standing:admit:".length);
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: await aad(name) }, await key(), bytes.slice(12));
        const row = JSON.parse(new TextDecoder().decode(plain)) as Admit;
        if (row.trade !== trade || (row.kind !== "new" && row.kind !== "pass")) throw standingCorrupt();
        rows.push(row);
      } catch {
        // Unreadable intent: that trade's join stays non-executable, and its
        // history is never re-minted from nothing.
        corrupt.push(trade);
      }
    }
    return { open: rows, corrupt };
  }
  async function declarationFor(row: Admit): Promise<StandingDeclaration> {
    if (row.kind === "new") return { new: true };
    const pass = await currentPass();
    if (!pass || pass.serial !== row.serial || pass.count !== row.count) throw standingCorrupt();
    return { count: pass.count, serial: pass.serial, signature: pass.signature };
  }
  async function pendingClaim(): Promise<{trade:string;claimSaved:boolean}|undefined> {
    // Even unreadable working rows fence admission. Only the key is used for
    // the trade reference; it is not proof of the current trade outcome.
    for(const prefix of ["standing:pending:","standing:redeemed:"]){
      const [name]=await secretKeys(account,prefix,1);
      if(name)return {trade:name.slice(prefix.length),claimSaved:prefix==="standing:pending:"};
    }
  }
  async function reconcileAdmissions():Promise<Admit[]> {
    const found = await unresolved();
    if (found.corrupt.length) throw standingCorrupt();
    const remaining:Admit[]=[];
    for (const row of found.open) {
      if(!accepted)throw new Error("The retired reputation command is not executable.");
      const status = await accepted(row);
      if (status === true) await applyAdmitted(row);
      else if (status === "rejected") await putSecrets(account, [], [admitKey(row.trade)]);
      else remaining.push(row);
    }
    return remaining;
  }

  async function doClaim(tradeID: string, state: string, actor: string,
    command: (payload: { count: number; blinded: string }) => Promise<{ standing?: { count: number; signature: string } }>): Promise<StandingPass | undefined> {
    await reconcileAdmissions();
    if (await value<Done>(doneKey(tradeID))) return undefined; // Terminal disposition persists; hints must not re-mint.
    let pending = await value<Pending>(pendingKey(tradeID));
    const redeemed = await value<Redeemed>(redeemedKey(tradeID));
    if (!pending) {
      if (!redeemed) throw standingPending(`The standing record for trade ${tradeID} is missing, so its replacement cannot be derived yet.`);
      const next = state === "completed" ? Math.min(redeemed.count + 1, 10) : redeemed.count;
      if (next < 1) {
        await putSecrets(account, [await seal(doneKey(tradeID), { outcome: "none", count: 0 } satisfies Done)], [redeemedKey(tradeID)]);
        return undefined;
      }
      const blind = await blindStanding(issuer, next);
      pending = { trade: tradeID, actor, count: next, blinded: blind.blinded, inv: blind.inv, serial: blind.serial };
      await putSecrets(account, [await seal(pendingKey(tradeID), pending)], []);
    }
    // Validate the authenticated pending record against the exact claim it
    // authorizes before dispatch: the account is bound by the AAD, and the
    // embedded trade, persona, count and request must all agree.
    const expect = state === "completed" ? Math.min((redeemed?.count ?? 0) + 1, 10) : redeemed?.count ?? 0;
    if (pending.trade !== tradeID || pending.actor !== actor || pending.count !== expect) throw standingCorrupt();
    try {
      const receipt = await command({ count: pending.count, blinded: pending.blinded });
      if (!receipt.standing) throw new Error("The standing command receipt carries no grant.");
      const pass = await finalizeStanding(issuer, receipt.standing.count, pending, receipt.standing.signature);
      const held = await currentPass();
      const keep = held && held.count > pass.count ? held : pass; // A replacement never silently overwrites an unrelated newer pass.
      await putSecrets(account,
        [await seal("standing:pass", keep), await seal(doneKey(tradeID), { outcome: "replaced", count: pass.count } satisfies Done)],
        [pendingKey(tradeID),redeemedKey(tradeID)]);
      return keep;
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      // A definitive refusal grants nothing and cannot be retried into a
      // grant: persist the terminal disposition and release the blind.
      // Transport uncertainty keeps the exact pending record for its replay.
      if (code === "standing_forfeit") {
        const forfeited = await value<Redeemed>(redeemedKey(tradeID));
        const held = await currentPass();
        await putSecrets(account,
          [await seal(doneKey(tradeID), { outcome: "forfeited", count: pending.count } satisfies Done)],
          [pendingKey(tradeID), redeemedKey(tradeID), ...(forfeited && held?.serial === forfeited.serial ? ["standing:pass"] : [])]);
        return undefined;
      }
      // Already-issued or invalid requests do not prove a forfeiture and
      // cannot discard the inverse needed to recover an accepted signature.
      throw error;
    }
  }

  const window=windowOptions&&standingWindowState({issuer,service:windowOptions.service,
    read:async()=>{windowOptions.current();const result=await value<StandingWindowState>("standing:window");windowOptions.current();return result;},
    write:async state=>{
      const record=await seal("standing:window",state);windowOptions.current();
      await putSecrets(account,[record],[],windowOptions.current);
    },
  });
  const claims = new Map<string, Promise<StandingPass | undefined>>();
  let serial = Promise.resolve();
  function ordered<T>(work:()=>Promise<T>):Promise<T>{
    const result=serial.then(work);serial=result.then(()=>{},()=>{});return result;
  }
  const owner:StandingOwner = {
    async pendingTrades(){
      const prefixes=["standing:pending:","standing:redeemed:"];
      const names=await Promise.all(prefixes.map(prefix=>secretKeys(account,prefix)));
      return [...new Set(names.flatMap((rows,i)=>rows.map(name=>name.slice(prefixes[i].length))))];
    },
    async reconcile() {
      await reconcileAdmissions();
    },
    async admit(join) {
      const remaining = await reconcileAdmissions();
      const same = remaining.find(row => row.trade === join.trade && row.role === join.role);
      if (remaining.length && !same)
        throw standingPending(`Trade ${remaining[0].trade.slice(-6)} is still pending. Open it in Trades to check progress before starting another trade.`);
      const pending=await pendingClaim();
      if(pending){
        const ref=pending.trade.slice(-6);
        throw standingPending(pending.claimSaved
          ? `Trade ${ref} has a saved reputation update pending. Choose Retry reputation in Market before publishing or accepting another offer.`
          : `Trade ${ref} has a pending reputation outcome. Check it in Trades. If it has finished, choose Retry reputation in Market.`);
      }
      // A retry of this very join re-presents the identical declaration;
      // the durable admit record is what makes the retry exact.
      if (same) return declarationFor(same);
      const pass = await currentPass();
      const row: Admit = pass
        ? { trade: join.trade, role: join.role, kind: "pass", count: pass.count, serial: pass.serial }
        : { trade: join.trade, role: join.role, kind: "new", count: 0, serial: "" };
      await putSecrets(account, [await seal(admitKey(join.trade), row)], []);
      return pass ? { count: pass.count, serial: pass.serial, signature: pass.signature } : { new: true };
    },
    async reject(join) {
      const row=await value<Admit>(admitKey(join.trade));
      if(row?.role===join.role)await putSecrets(account,[],[admitKey(join.trade)]);
    },
    async settle(join) {
      const found = await read<Admit>(admitKey(join.trade));
      if (found.state !== "ok" || found.value.role !== join.role) return; // A concurrent settle or a foreign record decides nothing.
      await applyAdmitted(found.value);
    },
    async claim(tradeID, state, actor, command, notify) {
      if (!terminal.includes(state)) return undefined;
      const existing = claims.get(tradeID);
      if (existing) return existing;
      const running = ordered(async()=>{
        let result:StandingPass|undefined;
        try{result=await doClaim(tradeID,state,actor,command);}
        catch(error){await notify?.(error);throw error;}
        await notify?.();
        return result;
      }).finally(() => claims.delete(tradeID));
      claims.set(tradeID, running);
      return running;
    },
    async projection() {
      const pass = await currentPass();
      const count = pass?.count ?? 0;
      const pending=await pendingClaim();
      return {count,tier:standingTier(count),...(pending?{pendingTrade:pending.trade}:{})};
    },
  };
  if(window)return {...owner,window,
    admit:join=>window.admit(join.trade,tradeActor(keys,join.trade)),
    settle:async()=>{},reject:async()=>{},reconcile:async()=>{},
    pendingTrades:window.pendingTrades,projection:window.projection,
  };
  return {...owner,
    reconcile:()=>ordered(()=>owner.reconcile()),
    admit:join=>ordered(()=>owner.admit(join)),
    settle:join=>ordered(()=>owner.settle(join)),
    reject:join=>ordered(()=>owner.reject(join)),
  };
}
