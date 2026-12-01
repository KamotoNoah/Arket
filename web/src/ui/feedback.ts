import {useSyncExternalStore} from "react";

export type FeedbackCue="selection"|"commit"|"success"|"reject";
export type FeedbackSettings={sound:boolean;haptics:boolean};
const key="arket.feedback.v1",listeners=new Set<()=>void>();
let audio:AudioContext|undefined;
const defaults:FeedbackSettings={sound:true,haptics:true};
let snapshot:FeedbackSettings|undefined;

export function feedbackSettings():FeedbackSettings{
  if(snapshot)return snapshot;
  try{
    const saved=JSON.parse(localStorage.getItem(key)??"null");
    snapshot={sound:saved?.sound!==false,haptics:saved?.haptics!==false};
  }catch{snapshot=defaults;}
  return snapshot;
}
export function setFeedbackSettings(next:FeedbackSettings){
  snapshot=next;
  try{localStorage.setItem(key,JSON.stringify(next));}catch{}
  for(const listener of listeners)listener();
}
export function useFeedbackSettings(){
  return useSyncExternalStore(listener=>{listeners.add(listener);return()=>listeners.delete(listener);},feedbackSettings,()=>defaults);
}

const tones:Record<FeedbackCue,readonly [number,number,number?][]>={
  selection:[[420,0.025]],
  commit:[[330,0.035],[440,0.045]],
  success:[[440,0.04],[554,0.05],[659,0.07]],
  reject:[[250,0.055],[190,0.075]],
};
const vibration:Record<FeedbackCue,number|number[]>={selection:8,commit:12,success:[12,35,18],reject:[18,35,18]};

// Progressive browser feedback only. It never represents settlement and its
// absence/failure never changes an action or state transition.
export function feedbackCue(kind:FeedbackCue){
  const settings=feedbackSettings();
  if(settings.haptics&&"vibrate" in navigator)try{navigator.vibrate(vibration[kind]);}catch{}
  if(!settings.sound)return;
  try{
    audio??=new AudioContext({latencyHint:"interactive"});
    void audio.resume().then(()=>{
      const now=audio!.currentTime;let offset=0;
      for(const [frequency,duration,gain=0.035] of tones[kind]){
        const oscillator=audio!.createOscillator(),volume=audio!.createGain();
        oscillator.type="sine";oscillator.frequency.value=frequency;
        volume.gain.setValueAtTime(0,now+offset);
        volume.gain.linearRampToValueAtTime(gain,now+offset+0.008);
        volume.gain.exponentialRampToValueAtTime(0.0001,now+offset+duration);
        oscillator.connect(volume).connect(audio!.destination);
        oscillator.start(now+offset);oscillator.stop(now+offset+duration+0.01);
        offset+=duration+0.018;
      }
    }).catch(()=>{});
  }catch{}
}
