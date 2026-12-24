/* global scope, location, window, XMLHttpRequest */
// Only runs inside the short-lived project list opened by this companion.
// Observe the site's own list response. Never read request headers, storage or credentials.
(() => {
  const {root,project,requirement,processorId} = scope;
  const marker = location.hash;
  if (location.origin + location.pathname !== root || !/^#starmate-[0-9a-f-]{36}$/.test(marker)) return;
  const match = href => {
    const url = new URL(href);
    return url.origin === location.origin && url.pathname === '/galaxy-api/issue/list' &&
      url.searchParams.get('project__in') === project && url.searchParams.get('page') === '1' &&
      url.searchParams.get('relatedToMe') === String(processorId);
  };
  const text = html => String(html ?? '').replace(/<[^>]*>/g,' ').replace(/data:[^\s]+/gi,' ')
    .replace(/\s+/g,' ').trim().slice(0,2000);
  let done = false;
  function projectRows(response) {
    if (done || location.origin + location.pathname !== root || location.hash !== marker) return;
    const data = response?.data;
    if (!Array.isArray(data?.results) || data.next || data.count !== data.results.length ||
        data.results.some(i => String(i.projectId) !== project)) return;
    const rows = data.results.filter(i => String(i.requirementId) === requirement).map(i => ({
      id:i.id,projectId:i.projectId,requirementId:i.requirementId,processorId:i.processorId,
      title:i.title,description:i.processorId===processorId ? text(i.description) : '',
      status:i.statusNameObj?.name, resolution:i.solutionNameObj?.name ?? '', priority:i.priorityName ?? '',
      created:i.createTime,updated:i.updateTime,
    }));
    done = true;
    window.postMessage({marker,count:data.count,scanned:data.results.length,rows},location.origin);
  }
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load',() => {
      try {
        if (this.status === 200 && match(this.responseURL)) projectRows(this.responseType === 'json' ? this.response : JSON.parse(this.responseText));
      } catch { /* Never publish a malformed or incomplete result. */ }
    },{once:true});
    return send.apply(this,args);
  };
  const fetchPage = window.fetch;
  window.fetch = async function (...args) {
    const response = await fetchPage.apply(this,args);
    if (response.ok && response.url && match(response.url)) response.clone().json().then(projectRows).catch(()=>{});
    return response;
  };
})();
