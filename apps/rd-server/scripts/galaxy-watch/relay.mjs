/* global scope, location, window, chrome */
(() => {
  const marker = location.hash;
  if (location.origin + location.pathname !== scope.root || !/^#starmate-[0-9a-f-]{36}$/.test(marker)) return;
  chrome.runtime.onMessage.addListener((query,_,reply)=>{
    if (query.check === marker && location.href === scope.root+marker) reply(true);
  });
  window.addEventListener('message',event=>{
    if (event.source !== window || event.origin !== location.origin || event.data?.marker !== marker ||
        location.href !== scope.root+marker || !Array.isArray(event.data.rows)) return;
    const {count,scanned,rows} = event.data;
    void chrome.runtime.sendMessage({marker,count,scanned,rows,offset:new Date().getTimezoneOffset()}).catch(()=>{});
  });
})();
