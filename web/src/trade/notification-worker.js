// This worker has no fetch handler, wallet keys, session or polling loop.
// A provider may wake it, never supply the text, target or an instruction.
const inbox="arket-trades-inbox";
self.addEventListener("message",event=>{
  if(event.data==="arket-notification-client"&&event.source?.type==="window")
    event.ports[0]?.postMessage(event.source.id);
});

self.addEventListener("push",event=>{
  event.waitUntil(self.registration.showNotification("Arket",{
    tag:inbox,body:"Open the app to check your updates.",icon:"/assets/brand/arket-192.png",
  }));
});

self.addEventListener("notificationclick",event=>{
  const {tag,data}=event.notification;
  event.notification.close();
  if(!tag.startsWith("arket-trades-"))return;
  event.waitUntil((async()=>{
    if(tag===inbox){
      const tabs=await self.clients.matchAll({type:"window",includeUncontrolled:true});
      const tab=tabs.find(client=>new URL(client.url).pathname==="/");
      if(tab){
        tab.postMessage(inbox);
        await tab.focus();
      }else await self.clients.openWindow("/#updates");
      return;
    }
    // Only opaque browser and notification IDs leave the tab. Older posts
    // carried just the client ID, so only the inbox is a safe destination.
    const legacy=typeof data==="string";
    if(!legacy&&(typeof data?.client!=="string"||typeof data.tap!=="string"))return;
    const tab=await self.clients.get(legacy?data:data.client);
    if(tab?.type==="window"){
      tab.postMessage(legacy?inbox:{tag,tap:data.tap});
      await tab.focus();
    }else await self.clients.openWindow("/#updates");
  })());
});
