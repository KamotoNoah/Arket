import {scheduleSound,type Sound} from "./sounds";

export type FeedbackCue="selection"|"commit"|"send"|"success"|"reject";
let audio:AudioContext|undefined;

// A peer can act before we press a trade button. Unlock Web Audio on a real
// gesture so a blocked resume never accumulates a backlog of notifications.
function enableAudio(){
  if(document.visibilityState!=="visible")return;
  try{
    if(!audio||audio.state==="closed")audio=new AudioContext({latencyHint:"interactive"});
    if(audio.state!=="running")void audio.resume().catch(()=>{});
  }catch{}
}

export function listenForTradeSounds(){
  document.addEventListener("click",enableAudio,true);
  document.addEventListener("keydown",enableAudio,true);
  return ()=>{
    document.removeEventListener("click",enableAudio,true);
    document.removeEventListener("keydown",enableAudio,true);
    try{void audio?.close().catch(()=>{});}catch{}
    audio=undefined;
  };
}

function playSound(sound:Sound){
  if(document.visibilityState!=="visible"||audio?.state!=="running")return;
  try{scheduleSound(audio,sound);}catch{}
}

const vibration={tick:6,press:12,confirm:[9,52,16],reject:[16,40,8]};
type Haptic=keyof typeof vibration;
const mobile=globalThis as typeof globalThis & {
  arketAndroidShell?:boolean;
  arketMobileShell?:boolean;
  __TAURI__?:{core:{invoke:(command:string,args:{kind:Haptic})=>Promise<void>}};
};
let haptics:boolean|undefined;
let lastHaptic=-Infinity;
export function feedbackHaptic(kind:Haptic,spacing=80){
  const now=performance.now();
  if(document.visibilityState!=="visible"||!document.hasFocus()||now-lastHaptic<spacing)return;
  if(haptics===undefined){
    try{haptics=JSON.parse(localStorage.getItem("arket.feedback.v1")??"null")?.haptics!==false;}
    catch{haptics=true;}
  }
  if(!haptics)return;
  lastHaptic=now;
  try{
    if(mobile.arketAndroidShell||mobile.arketMobileShell){
      void mobile.__TAURI__?.core.invoke("trade_haptic",{kind}).catch(()=>{});
    }else navigator.vibrate?.(vibration[kind]);
  }catch{}
}

// Leave room for a deliberate tap. A fast network reply shouldn't buzz twice.
export function playTradeUpdate(sound:Sound){
  playSound(sound);
  if(sound==="matched"||sound==="ready"||sound==="reported")feedbackHaptic("press",650);
}

// Progressive browser feedback only. Its absence/failure never changes an action.
export function feedbackCue(kind:FeedbackCue){
  feedbackHaptic(kind==="reject"?"reject":kind==="commit"?"press":"tick");
  enableAudio();
  playSound(kind);
}
