// Amounts are integer strings in the selected currency's minor units. The
// side is always the subscriber's side, as in the Market filter.
export type TelegramRule={
  side:"buy"|"sell"|"either";currency:string;method:string;
  minMinor?:string;maxMinor?:string;minBps?:number;maxBps?:number;
};
export type TelegramPreferences={trades:boolean;offers:boolean;rules:TelegramRule[]};
export type TelegramStatus={
  available:boolean;linked:boolean;bot?:string;link?:string;expiresAt?:number;
  version:string;preferences:TelegramPreferences;
};
export type TelegramRequest={
  action:"status"|"link"|"disconnect"|"save"|"test";version?:string;
  code?:string;preferences?:TelegramPreferences;
};

export async function openTelegram(link:string){
  const native=(globalThis as typeof globalThis&{__TAURI__?:{core:{invoke(name:string,args:object):Promise<void>}}}).__TAURI__;
  if(!native||!/^https:\/\/t\.me\/[a-zA-Z][a-zA-Z0-9_]{4,31}\?start=[A-Za-z0-9_-]{43}$/.test(link))
    throw new Error("Open Telegram and use the start command instead.");
  await native.core.invoke("open_telegram",{link});
}
