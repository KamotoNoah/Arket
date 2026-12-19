import {createHash,randomUUID} from "node:crypto";
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join,resolve} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {browserFactory,type BrowserWallet,type Deployment} from "./browser.ts";
import {publicReads,validate,walletName,walletTabs} from "./commands.ts";
import {CommandError,errorCode} from "./errors.ts";
import {prompts} from "./prompt.ts";
import {profileStorageError} from "./profile.ts";

type Args=Record<string,string>;
type Mode={wallet?:string;mcp?:boolean;tui?:boolean;allowActions?:boolean;preview?:boolean;passwordFd?:number;phraseFd?:number};
type Review={review:unknown;bind:Args};
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
function valid(name:string){
  if(!walletName.test(name))throw new CommandError("INVALID_ARGUMENT","Use 1–48 letters, digits, - or _ for the wallet name. Start with a letter or digit.");
  return name;
}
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
  const profiles=join(root,"wallets"),selection=join(root,"active");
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
  const path=(name:string)=>join(profiles,valid(name));
  // A completed setup records exactly one account digest. Never treat a torn
  // marker, a directory or a linked profile as an independent wallet.
  function ready(directory:string){
    const marker=lstatSync(join(directory,"ready"),{throwIfNoEntry:false});
    return !!marker?.isFile()&&marker.size===64;
  }
  function list(){
    if(!existsSync(profiles))return [];
    return readdirSync(profiles,{withFileTypes:true})
      .filter(e=>e.isDirectory()&&walletName.test(e.name)&&ready(join(profiles,e.name)))
      .map(e=>e.name).sort();
  }
  function checkSetup(name:string,optional=false){
    const directory=path(name);
    const entry=lstatSync(directory,{throwIfNoEntry:false});
    if(!entry)return false;
    if(entry.isDirectory()&&ready(directory))return true;
    if(optional)return false;
    throw new CommandError("WALLET_INCOMPLETE",
      `Setup for wallet "${name}" is incomplete. Wait for setup to finish or choose another name. Keep the existing wallet files.`);
  }
  function known(name:string){
    if(!checkSetup(name))throw new CommandError("WALLET_NOT_FOUND","Wallet not found. See wallet list.");
    return name;
  }
  function selected(){
    if(mode.wallet)return known(mode.wallet);
    if(mode.mcp||!existsSync(selection))return;
    // A missing profile must never select another wallet or block wallet switch.
    const name=readFileSync(selection,"utf8");
    return walletName.test(name)&&checkSetup(name,true)?name:undefined;
  }
  let active=selected();
  let browser:BrowserWallet|undefined,profile:string|undefined;
  const info={network,coordinator};
  function select(name:string){
    const tmp=selection+"-"+randomUUID();
    writeFileSync(tmp,name,{mode:0o600,flag:"wx"});
    renameSync(tmp,selection);
    active=name;
  }
  async function releaseWallet(){
    approvals.clear();
    const current=browser;browser=undefined;profile=undefined;
    await current?.close();
  }
  async function close(){
    const observer=market;market=undefined;
    await Promise.all([releaseWallet(),observer?.then(reader=>reader.close(),()=>{})]);
  }
  async function use(name:string){
    if(!browser||profile!==name){
      if(browser)await close();
      browser=await open(path(known(name)));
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
    const directory=path(name);
    mkdirSync(profiles,{recursive:true,mode:0o700});
    if(checkSetup(name))throw new CommandError("WALLET_EXISTS","Wallet name already in use. Choose another name.");
    const password=await io.password(name,true);
    if(password.length<12)throw new CommandError("INVALID_ARGUMENT","Use a password with at least 12 characters.");
    const phrase=create?undefined:await io.phrase();
    await close();
    try{mkdirSync(directory,{mode:0o700});}
    catch(error){
      if((error as NodeJS.ErrnoException).code==="EEXIST"&&checkSetup(name))
        throw new CommandError("WALLET_EXISTS","Wallet name already in use. Choose another name.");
      throw profileStorageError(directory);
    }
    let ready=false;
    try{
      const next=await open(directory);
      browser=next;profile=name;
      if(create)await io.backup(await next.call<string>("generate"));
      const account=phrase===undefined?await next.call<string>("protect",{password}):await next.call<string>("import",{password,phrase});
      if(!/^[a-f0-9]{64}$/.test(account))throw Error("Could not verify the wallet.");
      const identity=digest(account);
      if(list().some(other=>readFileSync(join(path(other),"ready"),"utf8")===identity))
        throw new CommandError("WALLET_EXISTS","That wallet is already saved. Switch to the existing profile.");
      writeFileSync(join(directory,"ready"),identity,{flag:"wx",mode:0o600});
      ready=true;
      select(name);
      return {...info,active,unlocked:true,restored:!create};
    }finally{
      if(!ready){
        await close();
        // This directory was exclusively created above. It has never traded.
        if(!lstatSync(directory).isSymbolicLink())rmSync(directory,{recursive:true});
      }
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
      const wallets=mode.mcp?(active?[active]:[]):list();
      const unlocked=!!browser&&profile===active&&(await inspect(browser)).status==="unlocked";
      return {...info,wallets,active,unlocked};
    }
    if(op==="wallet.create"||op==="wallet.import")return install(args.name,op==="wallet.create");
    if(op==="wallet.switch"){
      const name=known(args.name);
      await close();select(name);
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
