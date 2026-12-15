// Only the packaged page gets a bridge. Both phone shells use the same
// commands, while the desktop window never receives device-vault permission.
const host=globalThis as typeof globalThis & {
  arketAndroidShell?:true;
  arketMobileShell?:true;
  __TAURI__?:{core:{invoke<T>(command:string,args?:object):Promise<T>}};
};
export const installed=import.meta.env?.MODE==="native"?host.__TAURI__?.core:undefined;
export const androidShell=!!installed&&host.arketAndroidShell===true;
export const mobileShell=androidShell||!!installed&&host.arketMobileShell===true;
export const desktopShell=!!installed&&!mobileShell;
let hidden=false;
export const appVisible=()=>!hidden&&globalThis.document?.visibilityState!=="hidden";
if(desktopShell){
  for(const event of ["arket-hide","arket-show"])globalThis.addEventListener(event,()=>{
    hidden=event==="arket-hide";
    globalThis.dispatchEvent(new Event("arket-visibility"));
  });
}

// Never silently downgrade a protected copy if a native clipboard refuses it.
export function copyPrivate(text:string){
  return installed?installed.invoke<void>("copy_private",{text}):navigator.clipboard.writeText(text);
}
