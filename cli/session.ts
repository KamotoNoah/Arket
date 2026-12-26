import {createHash,randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {join,resolve} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {browserFactory,type BrowserWallet,type Deployment} from "./browser.ts";
import {publicReads,validate,walletTabs} from "./commands.ts";
import {CommandError,errorCode} from "./errors.ts";
import {walletProfiles} from "./profile.ts";
import {prompts} from "./prompt.ts";

type Args=Record<string,string>;
type Mode={wallet?:string;mcp?:boolean;tui?:boolean;allowActions?:boolean;preview?:boolean;passwordFd?:number;phraseFd?:number};
type Review={review:unknown;bind:Args};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
function isReview(result:unknown):result is Review{
  return !!result&&typeof result==="object"&&Object.hasOwn(result,"review")&&Object.hasOwn(result,"bind");
}

// At most one live review. Consume before dispatch, including on interruption.
// Bind the hidden quote/revision to the wallet, action and exact original input.
export class Approval{
  private pending?:{id:string;expires:number;wallet:string;op:string;args:Args;bind:Args};
  clear(){this.pending=undefined;}
  issue(wallet:string,op:string,args:Args,bind:Args){
    const id=randomUUID(),expires=Date.now()+90_000;
    this.pending={id,expires,wallet,op,args:{...args},bind};
    return {approval:id,expiresAt:new Date(expires).toISOString()};
  }
  consume(id:string,wallet:string,op:string,args:Args){
    const p=this.pending;this.clear();
    if(!p||p.id!==id||Date.now()>=p.expires||wallet!==p.wallet||op!==p.op||!isDeepStrictEqual(p.args,{...args}))
      throw new CommandError("APPROVAL_INVALID","Approval expired, was used, or does not match this request. Review again.");
    return {...p.args,...p.bind,confirm:"true"};
  }
}

type Wallet=Pick<BrowserWallet,"call"|"close">;
type OpenWallet=(directory:string)=>Promise<Wallet>;
type Profiles=ReturnType<typeof walletProfiles>;

// Own a profile from the first request to open it. Closing invalidates all
// continuations immediately, but the next owner waits for the actual browser
// (including a late launch) to release its SQLite lock.
class WalletSession {
  readonly approvals=new Approval();
  private opening?:Promise<Wallet>;
  private browser?:Wallet;
  private profile?:string;
  private setup?:Awaited<ReturnType<Profiles["reserve"]>>;
  private closing?:Promise<void>;
  private lifetime=new AbortController();
  readonly signal=this.lifetime.signal;
  constructor(private open:OpenWallet,private profiles:Profiles,readonly previous:Promise<void>=Promise.resolve()){}
  get closed(){return this.closing!==undefined;}
  check(){this.signal.throwIfAborted();}
  owns(name:string|undefined){
    return !!this.browser&&this.profile===name;
  }
  async connect(name:string,install=false){
    this.check();
    if(!this.opening){
      this.profile=name;
      this.opening=this.previous.then(async()=>{
        this.check();
        if(!install)return this.open(this.profiles.directory(name));
        this.setup=await this.profiles.reserve(name);
        this.check();
        return this.open(this.setup.directory);
      });
    }
    if(this.profile!==name)throw new CommandError("WALLET_BUSY","Another wallet is opening.");
    try{
      const browser=await this.opening;
      this.check();
      this.browser=browser;
    }catch(error){
      await this.close();
      throw error;
    }
  }
  save(account:string){
    this.check();
    if(!this.setup||!/^[a-f0-9]{64}$/.test(account))throw Error("Could not verify the wallet.");
    const name=this.setup.save(digest(account));
    this.setup=undefined;
    return name;
  }
  async call<T=unknown>(op:string,args?:Args,signal?:AbortSignal){
    this.check();
    if(!this.browser)throw new CommandError("WALLET_LOCKED","Unlock the selected wallet first.");
    const result=await this.browser.call<T>(op,args,signal);
    this.check();
    return result;
  }
  async inspect(refresh=false){
    const status=await this.call<{status:string}>("wallet.status",refresh?{refresh:"true"}:{}).catch(async error=>{
      // A failed local snapshot leaves no usable session. A remote refresh
      // can fail on a healthy wallet when the coordinator is offline.
      if(!refresh||errorCode(error)==="SESSION_INTERRUPTED")await this.close();
      throw error;
    });
    if(status.status!=="unlocked")await this.close();
    return status;
  }
  async unlock(password:()=>Promise<string>,watchLock:boolean){
    try{
      const {status}=await this.call<{status:string}>("wallet.status");
      this.check();
      if(status==="unlocked")return;
      this.approvals.clear();
      await this.call("unlock",{password:await password()});
      if(watchLock){
        // MCP may never issue another command. This notification belongs
        // only to this browser, even after a replacement has opened.
        const release=()=>void this.close().catch(()=>{/* The next open waits for cleanup. */});
        void this.call("waitForLock").then(release,release);
      }
    }catch(error){
      await this.close();
      throw error;
    }
  }
  close(){
    if(this.closing)return this.closing;
    this.approvals.clear();
    // A failed launch already released its claim in browserFactory.
    const released=this.opening?.then(browser=>browser.close(),()=>{})??this.previous;
    this.opening=undefined;
    this.browser=undefined;
    this.closing=released.then(()=>this.setup?.discardUnfinished());
    this.lifetime.abort(new CommandError("SESSION_INTERRUPTED","Wallet session closed. Check saved status before repeating an action."));
    return this.closing;
  }
}

export function session(config:Deployment,mode:Mode,io=prompts(mode),
  open:OpenWallet=browserFactory(config,mode.mcp?"MCP":mode.tui?"TUI":"CLI")){
  const {release,origin,network,coordinator}=config;
  const root=resolve(process.env.ARKET_CLI_HOME||join(process.env.XDG_DATA_HOME||join(homedir(),".local/share"),"arket-cli"),
    network+"-"+digest(JSON.stringify({release,origin,network,coordinator})).slice(0,20));
  const profiles=walletProfiles(root);
  let market:ReturnType<typeof openMarket>|undefined;
  function openMarket(){
    // Only failed startup or worker shutdown invalidates the shared reader.
    const opening=import("./public-reader.ts").then(({publicReader})=>publicReader(config,reset));
    function reset(){if(market===opening)market=undefined;}
    opening.catch(reset);
    return opening;
  }
  let active=mode.wallet?profiles.known(mode.wallet):mode.mcp?undefined:profiles.selected();
  const info={network,coordinator};
  let wallet=new WalletSession(open,profiles);
  function replace(){
    wallet=new WalletSession(open,profiles,wallet.close());
    return wallet;
  }
  async function close(){
    const observer=market;market=undefined;
    await Promise.all([wallet.close(),observer?.then(reader=>reader.close(),()=>{})]);
  }
  async function install(name:string,create:boolean){
    const before=wallet;
    profiles.available(name);
    const password=await io.password(name,true,before.signal);
    before.check();
    if(password.length<12)throw new CommandError("INVALID_ARGUMENT","Use a password with at least 12 characters.");
    const phrase=create?undefined:await io.phrase(before.signal);
    before.check();
    const owner=replace();
    try{
      await owner.connect(name,true);
      if(create){
        const words=await owner.call<string>("generate");
        owner.check();
        await io.backup(words,owner.signal);
      }
      const account=phrase===undefined?await owner.call<string>("protect",{password}):await owner.call<string>("import",{password,phrase});
      active=owner.save(account);
      return {...info,active,unlocked:true,restored:!create};
    }catch(error){
      await owner.close();
      throw error;
    }
  }
  async function run(op:string,input:Args,background=false,signal?:AbortSignal){
    const {approval,...args}=input;
    const cmd=validate(op,args);
    // Navigation must never open a profile, prompt or approve anything.
    // These three views also check the live wallet state in the browser.
    if(background){
      if(!mode.tui||!walletTabs.has(op)||cmd.effect||approval!==undefined)
        throw new CommandError("ACCESS_DENIED","This command requires the foreground.");
      if(!wallet.owns(active))throw new CommandError("WALLET_LOCKED","Unlock the selected wallet first.");
      return wallet.call(op,args);
    }
    if(mode.mcp&&cmd.local)throw new CommandError("ACCESS_DENIED","Use the local terminal for this command.");
    if(approval!==undefined&&(!cmd.effect||!mode.mcp||!mode.allowActions))throw new CommandError("ACCESS_DENIED","Action approvals are disabled.");
    if(publicReads.has(op))
      return (await (market??=openMarket())).read(op,args);
    if(op==="wallet.list"){
      const wallets=mode.mcp?(active?[active]:[]):profiles.list();
      const unlocked=wallet.owns(active)&&(await wallet.inspect()).status==="unlocked";
      return {...info,wallets,active,unlocked};
    }
    if(op==="wallet.switch"){
      const name=profiles.known(args.name);
      const next=replace();
      await next.previous;
      next.check();
      active=profiles.select(name);
      return {...info,active,unlocked:false};
    }
    if(op==="wallet.lock"){await wallet.close();return {...info,active,unlocked:false};}
    const owner=wallet.closed?replace():wallet;
    const waiting=op==="trade.wait"&&signal?AbortSignal.any([owner.signal,signal]):undefined;
    waiting?.throwIfAborted();
    if(op==="wallet.create"||op==="wallet.import")return install(args.name,op==="wallet.create");
    // A concurrent switch selects its target only after the old profile closes.
    await owner.previous;
    if(!active)throw new CommandError("WALLET_REQUIRED","Select a wallet first. Use wallet create, wallet import or --wallet NAME.");
    const name=active,{approvals}=owner;
    await owner.connect(name);
    waiting?.throwIfAborted();
    if(op!=="wallet.status"||mode.passwordFd!==undefined)await owner.unlock(()=>io.password(name,false,waiting??owner.signal),!!mode.mcp);
    if(op==="wallet.status")return {...info,active:name,...await owner.inspect(true)};
    owner.check();
    if(op==="wallet.unlock")return {...info,active:name,unlocked:true};
    if(cmd.effect&&!approval)approvals.clear();
    const execute=(a:Args)=>owner.call(op,a,waiting);
    let result=await execute(approval?approvals.consume(approval,name,op,args):args);
    while(isReview(result)){
      if(!cmd.effect)throw Error("Unexpected review.");
      owner.check();
      const review={...info,wallet:name,action:op,details:result.review};
      if(mode.preview||mode.mcp&&!mode.allowActions)return {review,execution:"disabled"};
      const token=approvals.issue(name,op,args,result.bind);
      if(mode.mcp)return {review,...token};
      await io.approve(review,owner.signal);
      owner.check();
      result=await execute(approvals.consume(token.approval,name,op,args));
    }
    return result;
  }
  return {run,close};
}
