// Only handles taps on local notices. No fetch interception, wallet session,
// push subscription or background polling. The page owns the live stream.
self.addEventListener("message",event=>{
  if(event.data==="arket-notification-client"&&event.source?.type==="window")
    event.ports[0]?.postMessage(event.source.id);
});

self.addEventListener("notificationclick",event=>{
  const {tag,data}=event.notification;
  event.notification.close();
  if(!tag.startsWith("arket-trades-")||typeof data!=="string")return;
  event.waitUntil((async()=>{
    const tab=await self.clients.get(data);
    if(tab?.type==="window"){
      tab.postMessage(tag);
      await tab.focus();
    }else{
      // An already displayed alert can outlive its page. Reopen only the
      // normal entry point, without any route, action or trade identifier.
      await self.clients.openWindow("/");
    }
  })());
});
