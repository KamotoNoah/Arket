import {APP_STORAGE} from "../deployment";
import type {Trade} from "../protocol";
import {noticeTag} from "./notice-target";

const key=APP_STORAGE+".mobile-return";
type Place={tag:string;at:number;revision:string;y:number;chat?:number};
const position=(n:number)=>Number.isFinite(n)&&n>=0&&n<10_000_000;
const matches=(account:string,id:string,place:Place)=>noticeTag(account+"/"+id,place.tag.slice(0,32))===place.tag;

// A short-lived local bookmark, never a saved action or a copy of the chat.
// Resolve against this account's own records only after the wallet opens.
export function savePlace(account:string,trade:Trade,y:number,chat?:number,now=Date.now()){
  try{
    const place:Place={tag:noticeTag(account+"/"+trade.id),at:now,revision:trade.revision,y,chat};
    localStorage.setItem(key,JSON.stringify(place));
  }catch{/* Private storage can be unavailable. The live room stays open. */}
}
export function forgetPlace(){try{localStorage.removeItem(key);}catch{}}
export function savedPlace(now=Date.now()):Place|undefined{
  try{
    const place=JSON.parse(localStorage.getItem(key)??"null") as Place|null;
    if(!place)return;
    if(typeof place.tag==="string"&&/^[a-f0-9]{64}$/.test(place.tag)&&
      typeof place.revision==="string"&&/^[0-9]{1,20}$/.test(place.revision)&&
      Number.isSafeInteger(place.at)&&now>=place.at&&now-place.at<30*60_000&&
      position(place.y)&&(place.chat===undefined||position(place.chat)))return place;
  }catch{}
  forgetPlace();
}
export function returnTrade(account:string,trades:Trade[],place:Place){
  return trades.find(row=>matches(account,row.id,place));
}
export function samePlace(account:string,trade:Trade,place:Place){
  return matches(account,trade.id,place)&&trade.revision===place.revision;
}
