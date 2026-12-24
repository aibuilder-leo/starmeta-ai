/* global scope, chrome */
// No broad tabs, cookies, storage, scripting, or webRequest access. The tab is owned for one poll only.
let pending;
async function finish(poll, ok) {
  if (pending !== poll) return;
  clearTimeout(poll.timer);
  try {
    const id = poll.tab;
    if (id && await chrome.tabs.sendMessage(id,{check:poll.marker}) && !(await chrome.tabs.get(id)).active) {
      await chrome.tabs.remove(id);
    }
  } catch { /* Closed, signed out, or navigated elsewhere. Leave those tabs alone. */ }
  if (!ok) await chrome.alarms.clear('project');
  await chrome.action.setBadgeText({text:ok ? '' : '!'});
  await chrome.action.setTitle({title:ok ? '项目列表已核对' : '检查 Galaxy 登录、列表筛选范围和本机采集器'});
  pending = undefined;
}
async function inspect() {
  if (pending) return;
  const poll = {marker:'#starmate-'+crypto.randomUUID()};
  pending = poll;
  try {
    const tab = await chrome.tabs.create({url:scope.root+poll.marker,active:false});
    poll.tab = tab.id;
    poll.timer = setTimeout(()=>void finish(poll,false),20000);
  } catch { await finish(poll,false); }
}
function start() {
  chrome.alarms.create('project',{periodInMinutes:2});
  void inspect();
}
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener(alarm=>{ if (alarm.name==='project') void inspect(); });
chrome.action.onClicked.addListener(start);
chrome.runtime.onMessage.addListener((data,sender,reply)=>{
  const poll = pending;
  if (!poll || poll.sending || sender.id!==chrome.runtime.id || sender.frameId!==0 ||
      sender.tab?.id!==poll.tab || sender.url!==scope.root+poll.marker || data.marker!==poll.marker) return;
  poll.sending = true;
  const {count,scanned,rows,offset} = data;
  chrome.runtime.sendNativeMessage(scope.host,{url:scope.root,processorId:scope.processorId,count,scanned,rows,offset})
    .then(res=>res?.ok===true,()=>false).then(ok=>{reply(ok);return finish(poll,ok);});
  return true;
});
