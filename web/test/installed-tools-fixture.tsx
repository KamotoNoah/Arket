import {StrictMode,useState} from "react";
import {createRoot} from "react-dom/client";
import {QRCodeSVG} from "qrcode.react";
import {desktopShell} from "../src/installed";
import {InstalledSettings} from "../src/ui/InstalledSettings";
import {DesktopActions} from "../src/ui/DesktopActions";
import {Dialog} from "../src/ui/controls";
import {usePaymentInput} from "../src/wallet/usePaymentInput";
import {paymentInput} from "../src/wallet/payment-input";

function Screen(){
  const [page,setPage]=useState("Home");
  const [modal,setModal]=useState("");
  const [recipient,setRecipient]=useState("");
  const [opened,setOpened]=useState(false);
  const [connected,setConnected]=useState(true);
  usePaymentInput(opened?"active":undefined,connected,()=>modal==="send"&&!recipient,(route,input)=>{
    setModal(route);
    setRecipient(input?.text??input?.error??"");
  });
  return <>
    {desktopShell&&<DesktopActions unlocked={opened} attention={page==="Trades"} navigate={setPage}/>}
    <output>{page}</output>
    <button onClick={()=>setOpened(!opened)}>{opened?"Lock":"Unlock"}</button>
    <button onClick={()=>setConnected(!connected)}>{connected?"Disconnect":"Connect"}</button>
    <button onClick={()=>setModal("Review payment")}>Review</button>
    <button onClick={()=>setModal("send")}>Send</button>
    <Dialog open={!!modal} onClose={()=>setModal("")} title={modal}>
      {modal==="send"&&<input aria-label="Recipient" value={recipient} onChange={e=>setRecipient(e.target.value)}/>}
    </Dialog>
    <InstalledSettings/>
    <QRCodeSVG value="lightning:alice@example.org" size={220} marginSize={4}/>
    <QRCodeSVG value="lightning:bob@example.org" size={220} marginSize={4}/>
  </>;
}
export function mount(){
  createRoot(document.body.appendChild(document.createElement("main"))).render(<StrictMode><Screen/></StrictMode>);
}
export async function imageInput(multiple:boolean){
  const canvas=document.createElement("canvas");
  canvas.width=multiple?480:240;canvas.height=240;
  const context=canvas.getContext("2d")!;
  context.fillStyle="white";context.fillRect(0,0,canvas.width,canvas.height);
  const images=document.querySelectorAll("main>svg");
  for(let i=0;i<(multiple?2:1);i++){
    const img=new Image();
    img.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(images[i]));
    await img.decode();
    context.drawImage(img,10+i*240,10);
  }
  return paymentInput({image:canvas.toDataURL().split(",")[1]}).catch(()=>"invalid");
}

// Exercise the real session, storage and lifecycle code with no signer or network.
export async function walletSession(){
  const accountID="47".repeat(32),commands:string[]=[];
  const state={status:"unlocked",connected:true,sessionActor:"session",accountID};
  Object.assign(window,{Worker:class {
    onmessage?:(event:MessageEvent)=>void;
    postMessage({id,command}:{id?:string;command:{method:string}}){
      commands.push(command.method);
      if(id)queueMicrotask(()=>this.onmessage?.(new MessageEvent("message",{data:{id,result:{state}}})));
    }
    terminate(){}
  }});
  const {wallet,useWallet}=await import("../src/wallet/client");
  await wallet.inspect();
  async function prepareVault(){
    const {installVault}=await import("../src/wallet/storage");
    const {encryptPhrase}=await import("../src/wallet/vault");
    await installVault(await encryptPhrase("fixture phrase","fixture password",accountID));
  }
  return {
    commands,prepareVault,lock:wallet.lock,biometric:wallet.unlockDeviceVault,access:wallet.deviceVaultStatus,
    hide(){
      Object.defineProperty(document,"visibilityState",{value:"hidden",configurable:true});
      document.dispatchEvent(new Event("visibilitychange"));
    },
    async signOut(){
      const {loadVault}=await import("../src/wallet/storage");
      const {WalletPanel}=await import("../src/wallet/WalletPanel");
      await prepareVault();
      await wallet.logout().catch(()=>{});
      function Panel(){return <WalletPanel state={useWallet()} hideAmounts={false} onToggleAmounts={()=>{}} view="wallet" settingsSection="menu" onSettings={()=>{}} onMarket={()=>{}}/>;}
      createRoot(document.body.appendChild(document.createElement("main"))).render(<Panel/>);
      return !!(await loadVault());
    },
  };
}

export async function walletScreen(mode:"phrase"|"lock"|"pay"|"unlock"|"settling",enrolled=true,holdStatus=false){
  const [{WalletPanel},{wallet}]=await Promise.all([import("../src/wallet/WalletPanel"),import("../src/wallet/client")]);
  const words=Array.from({length:12},(_,i)=>"fixture"+i).join(" ");
  let enabled=mode==="unlock",prompts=0,created=false;
  let releaseStatus!:()=>void;
  const statusReady=new Promise<void>(resolve=>{releaseStatus=resolve;});
  if(!holdStatus)releaseStatus();
  const trace:string[]=[];
  let settled!:()=>void;
  Object.assign(wallet,{
    prepare:async()=>{},receiveView:()=>{},
    warmUnlock:()=>{},
    deviceVaultStatus:async()=>{await statusReady;return {enabled,available:enrolled,noneEnrolled:!enrolled};},
    enrollDeviceVault:async()=>{enrolled=true;trace.push("enrolled");},
    enableDeviceVault:async(password:string)=>{if(password==="fixture password")enabled=true;},
    unlockDeviceVault:async()=>{prompts++;throw Error("Cancelled");},
    disableDeviceVault:async()=>{enabled=false;},
    destination:async(value:string)=>{trace.push("parse");return {destinations:[{address:value,rail:"ark",amount:"1000"}]};},
    send:async()=>{trace.push("sent");throw Error("Not authorized by this test.");},
  });
  function Wallet(){
    const [backup,setBackup]=useState(false),[locked,setLocked]=useState(mode==="unlock");
    const [withdrawal,showWithdrawal]=useState(mode==="settling");
    settled=()=>showWithdrawal(false);
    wallet.lock=()=>setLocked(true);
    wallet.create=async()=>{created=true;setBackup(true);return {phrase:words};};
    const state:import("../src/wallet/types").WalletState=mode==="phrase"?{status:backup?"backup":"empty",connected:false}:
      locked?{status:"locked",connected:false}:
      {status:"unlocked",connected:true,address:"tark1own",accountID:"fixture",sessionActor:"session",totalSats:"12000",availableSats:"12000",
        withdrawal:withdrawal?{id:"prior",phase:"paused",stage:"Waiting on a saved withdrawal"}:undefined};
    const [hidden, setHidden] = useState(false);
    return <WalletPanel state={state} hideAmounts={hidden} onToggleAmounts={()=>setHidden(!hidden)} view={!locked&&mode==="lock"?"settings":"wallet"} settingsSection={mode==="lock"?"lock":"menu"} onSettings={()=>{}} onMarket={()=>{}}/>;
  }
  createRoot(document.body.appendChild(document.createElement("main"))).render(<Wallet/>);
  return {words,trace,releaseStatus,settle:()=>settled(),stats:()=>({prompts,enabled,created})};
}
