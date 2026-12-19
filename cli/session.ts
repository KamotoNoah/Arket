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

export function session(config:Deployment,mode:Mode,io=prompts(mode)){
  const {release,origin,network,coordinator}=config;
  const root=resolve(process.env.ARKET_CLI_HOME||join(process.env.XDG_DATA_HOME||join(homedir(),".local/share"),"arket-cli"),
    network+"-"+digest(JSON.stringify({release,origin,network,coordinator})).slice(0,20));
  const profiles=walletProfiles(root);
  const open=browserFactory(config,mode.mcp?"MCP":mode.tui?"TUI":"CLI");
  let market:ReturnType<typeof openMarket>|undefined;
  function openMarket(){
    // Only failed startup or worker shutdown invalidates the shared reader.
    const opening=import("./public-reader.ts").then(({publicReader})=>publicReader(config,reset));
    function reset(){if(market===opening)market=undefined;}
    opening.catch(reset);
    return opening;
  }
  const approvals=new Approval();
  let active=mode.wallet?profiles.known(mode.wallet):mode.mcp?undefined:profiles.selected();
  let browser:BrowserWallet|undefined,profile:string|undefined;
  const info={network,coordinator};
  let closing=Promise.resolve();
  function releaseWallet(){
    approvals.clear();
    const current=browser;browser=undefined;profile=undefined;
    if(current)closing=current.close();
    return closing;
  }
  // An MCP server may never receive another private call. Observe the wallet's
  // own lock transition without polling or keeping a second idle clock.
  function releaseOnLock(current:BrowserWallet){
    const release=()=>{
      if(current===browser)void releaseWallet().catch(()=>{/* The next use awaits the same close. */});
    };
    void current.call("waitForLock").then(release,release);
  }
  async function close(){
    const observer=market;market=undefined;
    await Promise.all([releaseWallet(),observer?.then(reader=>reader.close(),()=>{})]);
  }
  async function use(name:string){
    if(!browser||profile!==name){
      if(browser)await close();
      else await closing;
      browser=await open(profiles.directory(name));
      profile=name;
    }
    return browser;
  }
  async function inspect(current:BrowserWallet,refresh=false){
    const status=await current.call<{status:string}>("wallet.status",refresh?{refresh:"true"}:{}).catch(async error=>{
      // A failed local snapshot leaves no usable session. A remote refresh
      // can fail on a healthy wallet when the coordinator is offline.
      if(!refresh||errorCode(error)==="SESSION_INTERRUPTED")await releaseWallet();
      throw error;
    });
    if(status.status!=="unlocked")await releaseWallet();
    return status;
  }
  async function install(name:string,create:boolean){
    profiles.available(name);
    const password=await io.password(name,true);
    if(password.length<12)throw new CommandError("INVALID_ARGUMENT","Use a password with at least 12 characters.");
    const phrase=create?undefined:await io.phrase();
    await close();
    const setup=profiles.reserve(name);
    try{
      const next=await open(setup.directory);
      browser=next;profile=name;
      if(create)await io.backup(await next.call<string>("generate"));
      const account=phrase===undefined?await next.call<string>("protect",{password}):await next.call<string>("import",{password,phrase});
      if(!/^[a-f0-9]{64}$/.test(account))throw Error("Could not verify the wallet.");
      active=await setup.save(digest(account));
      return {...info,active,unlocked:true,restored:!create};
    }catch(error){
      await close();
      setup.discardUnfinished();
      throw error;
    }
  }
  async function run(op:string,input:Args,background=false){
    const {approval,...args}=input;
    const cmd=validate(op,args);
    // Navigation must never open a profile, prompt or approve anything.
    // These three views also check the live wallet state in the browser.
    if(background){
      if(!mode.tui||!walletTabs.has(op)||cmd.effect||approval!==undefined)
        throw new CommandError("ACCESS_DENIED","This command requires the foreground.");
      if(!active||!browser||profile!==active)throw new CommandError("WALLET_LOCKED","Unlock the selected wallet first.");
      return browser.call(op,args);
    }
    if(mode.mcp&&cmd.local)throw new CommandError("ACCESS_DENIED","Use the local terminal for this command.");
    if(approval!==undefined&&(!cmd.effect||!mode.mcp||!mode.allowActions))throw new CommandError("ACCESS_DENIED","Action approvals are disabled.");
    if(op==="wallet.list"){
      const wallets=mode.mcp?(active?[active]:[]):profiles.list();
      const unlocked=!!browser&&profile===active&&(await inspect(browser)).status==="unlocked";
      return {...info,wallets,active,unlocked};
    }
    if(op==="wallet.create"||op==="wallet.import")return install(args.name,op==="wallet.create");
    if(op==="wallet.switch"){
      const name=profiles.known(args.name);
      await close();
      active=profiles.select(name);
      return {...info,active,unlocked:false};
    }
    if(op==="wallet.lock"){await close();return {...info,active,unlocked:false};}
    if(publicReads.has(op))
      return (await (market??=openMarket())).read(op,args);
    if(!active)throw new CommandError("WALLET_REQUIRED","Select a wallet first. Use wallet create, wallet import or --wallet NAME.");
    const current=await use(active);
    if(op==="wallet.status"&&mode.passwordFd===undefined)return {...info,active,...await inspect(current,true)};
    try{
      if((await current.call<{status:string}>("wallet.status")).status!=="unlocked"){
        approvals.clear();
        await current.call("unlock",{password:await io.password(active,false)});
        if(mode.mcp)releaseOnLock(current);
      }
    }catch(error){
      // A cancelled prompt or failed unlock cannot leave a locked profile
      // occupied by a long-lived TUI or MCP server.
      await releaseWallet();
      throw error;
    }
    if(op==="wallet.unlock")return {...info,active,unlocked:true};
    if(op==="wallet.status")return {...info,active,...await inspect(current,true)};
    if(cmd.effect&&!approval)approvals.clear();
    const execute=(a:Args)=>current.call(op,a);
    let result=await execute(approval?approvals.consume(approval,active,op,args):args);
    while(isReview(result)){
      if(!cmd.effect)throw Error("Unexpected review.");
      const review={...info,wallet:active,action:op,details:result.review};
      if(mode.preview||mode.mcp&&!mode.allowActions)return {review,execution:"disabled"};
      const token=approvals.issue(active,op,args,result.bind);
      if(mode.mcp)return {review,...token};
      await io.approve(review);
      result=await execute(approvals.consume(token.approval,active,op,args));
    }
    return result;
  }
  return {run,close};
}
