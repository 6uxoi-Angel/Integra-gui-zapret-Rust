import {bridgeRequest, loadState, normalizeDomains, batches, MAX_BULK_DOMAINS} from './api.js';

// Only called after a user gesture in the popup. URLs and page text stay in the tab.
function collectLinks(limit) {
  const hosts = new Set();
  if (!['https:','http:'].includes(location.protocol)) return [];
  hosts.add(location.hostname);
  for (const a of document.querySelectorAll('a[href]')) {
    if (hosts.size >= limit) break;
    try {
      const url = new URL(a.href, location.href);
      if (['http:','https:'].includes(url.protocol)) hosts.add(url.hostname);
    } catch { /* malformed link */ }
  }
  return [...hosts];
}

export async function inspectTab(tabId) {
  const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  if (!Number.isInteger(tabId) || tab?.id!==tabId || !/^https?:\/\//i.test(tab.url || '')) return {ok:false,error:'noTab'};
  let frames;
  for (const allFrames of [true,false]) {
    try {
      frames = await chrome.scripting.executeScript({
        target:{tabId,allFrames}, func:collectLinks, args:[MAX_BULK_DOMAINS+1]
      });
      break;
    } catch { /* fall back to the main document if subframes are restricted */ }
  }
  if (!frames) return {ok:false,error:'restricted'};
  const raw = new Set();
  for (const frame of frames) {
    if (!Array.isArray(frame.result)) continue;
    for (const h of frame.result) {
      raw.add(h);
      if (raw.size > MAX_BULK_DOMAINS) break;
    }
    if (raw.size > MAX_BULK_DOMAINS) break;
  }
  const domains = normalizeDomains(raw);
  return domains.length ? {ok:true,domains,limited:raw.size>MAX_BULK_DOMAINS} : {ok:false,error:'empty'};
}

// Finish a confirmed bulk operation even when the popup closes. Never silently
// switch the destination profile while the user is reviewing the selection.
export async function submit({domains,mode,profile}) {
  if (!['bypass','exclude'].includes(mode) || !Array.isArray(domains) ||
      !domains.length || domains.length>MAX_BULK_DOMAINS || !profile || typeof profile!=='string') {
    return {ok:false,error:'request'};
  }
  const clean = normalizeDomains(domains);
  if (clean.length!==domains.length) return {ok:false,error:'invalid'};
  const {token,port} = await loadState();
  if (!token) return {ok:false,error:'auth'};
  const report={added:0,duplicates:0,invalid:0,processed:0};
  for (const body of batches(clean,mode,profile)) {
    const res = await bridgeRequest(port,'/api/domains',{method:'POST',token,body});
    if (!res.ok) return {ok:false,error:res.error,report};
    for (const key of ['added','duplicates','invalid']) report[key]+=res.data[key]?.length || 0;
    report.processed+=body.domains.length;
  }
  return {ok:true,report};
}

chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  if (!['inspectTab','submit'].includes(message?.type)) return false;
  const task = message.type==='inspectTab' ? inspectTab(message.tabId) : submit(message);
  task.then(sendResponse).catch(()=>sendResponse({ok:false,error:'request'}));
  return true;
});
