import {DEFAULT_PORT, bridgeRequest, clearState, isPairCode, loadState, probe, qs, rawToHostname, saveState, validPort} from './api.js';
import {lang, t} from './strings.js';

const $ = id=>document.getElementById(id);
const state = {token:null, port:DEFAULT_PORT, profile:'', target:'', tabId:null, ready:false};
let busy=false, membership=null, timer, checkController, revision=0;

function notice(text='',kind='error') {
  $('notice').textContent=text;
  $('notice').dataset.kind=kind;
  $('notice').hidden=!text;
}
function controls() {
  const locked = !state.ready || busy;
  const valid = !!rawToHostname($('domain').value);
  for (const id of ['refresh','disconnect','check','code','port','connect','cancel']) $(id).disabled=busy;
  $('profile').disabled=busy || !$('review').hidden || !$('profile').options.length;
  $('domain').disabled=busy || !state.ready;
  $('add').disabled=locked || !valid || !!membership?.bypass;
  $('exclude').disabled=locked || !valid || !!membership?.exclude;
  $('remove').disabled=locked || !valid;
  $('capture').disabled=locked || state.tabId===null;
  if (!$('review').hidden) {
    $('mode').disabled=locked;
    $('all').disabled=locked;
    $('apply').disabled=locked || !$('domains').querySelector(':checked');
  }
}
async function run(action) {
  if (busy) return;
  busy=true;
  notice();
  controls();
  try { await action(); }
  catch { notice(t('request')); }
  finally { busy=false; controls(); }
}

function cancelLookup() {
  revision++;
  clearTimeout(timer);
  checkController?.abort();
  membership=null;
  $('membership').textContent='';
  $('membership').dataset.kind='';
}
function resetStatus() {
  cancelLookup();
  state.ready=false;
  state.target='';
  $('running').textContent=t('unknown');
  $('running').dataset.on='';
  $('strategy').textContent='';
  $('strategy').title='';
  $('counts').textContent='';
}
function showPanel(main) {
  $('pair').hidden=main;
  $('dashboard').hidden=!main;
  $('refresh').hidden=!main;
  $('port').value=String(state.port);
  $('connection').textContent='127.0.0.1:'+state.port+' · API v2';
  if (!main) {
    $('code').value='';
    $('profile').replaceChildren();
    closeReview();
    resetStatus();
    $('code').focus();
  }
}
async function forget() {
  await clearState();
  state.token=null;
  state.profile='';
  $('mode').value='bypass';
  showPanel(false);
}
async function fail(error,prefix='') {
  resetStatus();
  if (error==='auth') await forget();
  if (!$('pair').hidden && ['offline','origin','protocol','badPort'].includes(error)) $('settings').open=true;
  notice(prefix + t(error));
}

async function checkBridge() {
  const port=$('port').value;
  if (!validPort(port)) {await fail('badPort'); return false;}
  notice(t('checking'),'info');
  const res=await probe(Number(port));
  if (!res.ok) {await fail(res.error); return false;}
  return true;
}
async function pair() {
  const code=$('code').value.trim();
  if (!isPairCode(code)) return notice(t('format'));
  if (!await checkBridge()) return;
  const port=Number($('port').value);
  const res=await bridgeRequest(port,'/pair',{method:'POST',body:{code}});
  if (!res.ok) return fail(res.error==='auth'?'badCode':res.error);
  const {token,api_version,port:reportedPort}=res.data;
  if (typeof token!=='string' || !token || reportedPort!==port || api_version!==2) return fail('protocol');
  await saveState({token,port,profile:'',apiVersion:2});
  Object.assign(state,{token,port,profile:''});
  $('code').value='';
  showPanel(true);
  notice();
  await refresh();
}

async function detectTab() {
  state.tabId=null;
  let host='';
  try {
    const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
    if (Number.isInteger(tab?.id) && /^https?:\/\//i.test(tab.url || '')) {
      state.tabId=tab.id;
      host=rawToHostname(new URL(tab.url).hostname);
    }
  } catch { /* manual input still works */ }
  $('domain').value=host;
}
function profiles(list) {
  const options=$('profile');
  options.replaceChildren();
  const active=list.find(p=>p.active);
  if (!list.length) {notice(t('noProfiles')); return null;}
  if (active) options.add(new Option(t('automatic',{name:active.name}),''));
  for (const p of list) options.add(new Option(p.name,p.id));
  const target=state.profile ? list.find(p=>p.id===state.profile) : active;
  if (!target) {
    const placeholder=new Option(t('choose'),'__choose__');
    placeholder.disabled=true;
    options.add(placeholder,0);
    options.selectedIndex=0;
    notice(t(state.profile?'gone':'choose'));
    return null;
  }
  options.value=state.profile;
  return target;
}
async function refresh() {
  resetStatus();
  const {port,token}=state;
  const res=await bridgeRequest(port,'/api/profiles',{token});
  if (!res.ok) return fail(res.error);
  if (!Array.isArray(res.data.profiles)) return fail('protocol');
  const target=profiles(res.data.profiles);
  if (!target) return;
  const status=await bridgeRequest(port,'/api/status'+qs({profile:target.id}),{token});
  if (!status.ok) return fail(status.error);
  const data=status.data;
  if ('profile_id' in data && data.profile_id!==target.id) return fail('gone');
  // Older bridges scope counts to the selected profile but report global status.
  if (data.profile_id===target.id || target.active) {
    if (typeof data.zapret_running==='boolean') {
      $('running').textContent=t(data.zapret_running?'running':'stopped');
      $('running').dataset.on=String(data.zapret_running);
    }
    $('strategy').textContent=data.strategy || '—';
    $('strategy').title=data.strategy || '';
  }
  const counts=data.counts || {};
  const labels=[t('listGeneral')+' '+(counts['list-general']??counts.bypass??0),
                t('listExclude')+' '+(counts['list-exclude']??counts.exclude??0)];
  if (data.shared_lists) labels.push(t('shared'));
  $('counts').textContent=labels.join('   ·   ');
  state.target=target.id;
  state.ready=true;
  await lookup();
}
async function lookup() {
  cancelLookup();
  if (!state.ready) return;
  const domain=rawToHostname($('domain').value);
  if (!domain) { $('membership').textContent=t($('domain').value.trim()?'invalid':'noTab'); return; }
  const tag=revision;
  checkController=new AbortController();
  $('membership').textContent=t('checking');
  const res=await bridgeRequest(state.port,'/api/domain'+qs({domain,profile:state.target}),{
    token:state.token,signal:checkController.signal
  });
  if (tag!==revision) return;
  if (!res.ok) {
    $('membership').textContent='';
    if (res.error==='request') $('membership').textContent=t('invalid');
    else await fail(res.error);
  } else {
    membership=res.data;
    const {bypass,exclude}=membership;
    $('membership').dataset.kind=bypass&&exclude?'warn':bypass||exclude?'ok':'';
    $('membership').textContent=t(bypass?(exclude?'both':'inBypass'):(exclude?'inExclude':'neither'));
  }
  controls();
}
function restartHint() {
  return $('running').dataset.on==='false' ? '' : ' '+t('restart');
}
function added({added:a,duplicates:d,invalid:i}) {
  return t('added',{a,d,i})+(a?restartHint():'');
}
async function change(mode) {
  if (!state.ready) return;
  const domain=rawToHostname($('domain').value);
  if (!domain) return notice(t('invalid'));
  cancelLookup();
  const {port,token,target:profile}=state;
  const remove=mode==='remove';
  const res=remove
    ? await bridgeRequest(port,'/api/domain'+qs({domain,profile}),{method:'DELETE',token})
    : await bridgeRequest(port,'/api/domain',{method:'POST',token,body:{mode,domain,profile}});
  if (!res.ok) return fail(res.error);
  const d=res.data;
  const msg=remove ? (d.removed_from?.length?t('removed')+restartHint():t('nothing')) :
    added({added:d.added?.length||0,duplicates:d.duplicates?.length||0,invalid:d.invalid?.length||0});
  notice(msg,'ok');
  await refresh();
}
function selection() {
  const total=$('domains').children.length;
  const n=$('domains').querySelectorAll(':checked').length;
  $('all').checked=n===total && !!n;
  $('all').indeterminate=!!n && n<total;
  $('selected').textContent=t('selected',{n,total});
  controls();
}
function closeReview() {
  $('review').hidden=true;
  $('editor').hidden=false;
  $('domains').replaceChildren();
}
async function review() {
  if (!state.ready || state.tabId===null) return;
  cancelLookup();
  const result=await chrome.runtime.sendMessage({type:'inspectTab',tabId:state.tabId});
  if (!result?.ok) return notice(t(result?.error || 'request'));
  const fragment=document.createDocumentFragment();
  for (const host of result.domains) {
    const row=document.createElement('label');
    row.className='choice';
    const input=document.createElement('input');
    input.type='checkbox'; input.value=host; input.checked=true;
    row.append(input,host); fragment.append(row);
  }
  $('domains').replaceChildren(fragment);
  $('editor').hidden=true;
  $('review').hidden=false;
  if (result.limited) notice(t('cap'),'info');
  selection();
}
async function submit() {
  const domains=[...$('domains').querySelectorAll(':checked')].map(i=>i.value);
  if (!domains.length || !state.ready) return;
  const mode=$('mode').value;
  await saveState({captureMode:mode});
  const result=await chrome.runtime.sendMessage({type:'submit',mode,domains,profile:state.target});
  closeReview();
  if (!result?.ok) {
    const n=result?.report?.processed;
    const prefix=n?t('partial',{n,total:domains.length})+' '+added(result.report)+' ':'';
    return fail(result?.error||'request',prefix);
  }
  notice(added(result.report),'ok');
  await refresh();
}

async function init() {
  document.documentElement.lang=lang;
  $('version').textContent='v'+chrome.runtime.getManifest().version;
  document.querySelectorAll('[data-text]').forEach(el=>el.textContent=t(el.dataset.text));
  $('refresh').title=t('refresh');
  $('refresh').setAttribute('aria-label',t('refresh'));
  $('pair').onsubmit=e=>{e.preventDefault();run(pair);};
  $('code').oninput=()=>{ $('code').value=$('code').value.replace(/\D/g,'').slice(0,6); };
  $('check').onclick=()=>run(async()=>{if (await checkBridge()) notice(t('connected'),'ok');});
  $('disconnect').onclick=()=>run(forget);
  $('refresh').onclick=()=>run(async()=>{closeReview(); await detectTab(); await refresh();});
  $('profile').onchange=()=>run(async()=>{
    cancelLookup();
    const profile=$('profile').value;
    resetStatus();
    await saveState({profile}); state.profile=profile;
    await refresh();
  });
  $('domain').oninput=()=>{
    cancelLookup(); notice(); controls();
    if (state.ready) timer=setTimeout(lookup,250);
  };
  $('domain').onkeydown=e=>{if (e.key==='Enter' && !$('add').disabled) $('add').click();};
  $('add').onclick=()=>run(()=>change('bypass'));
  $('exclude').onclick=()=>run(()=>change('exclude'));
  $('remove').onclick=()=>run(()=>change('remove'));
  $('capture').onclick=()=>run(review);
  $('cancel').onclick=()=>run(async()=>{ closeReview(); await lookup(); });
  $('domains').onchange=selection;
  $('all').onchange=()=>{
    for (const box of $('domains').querySelectorAll('input')) box.checked=$('all').checked;
    selection();
  };
  $('apply').onclick=()=>run(submit);
  const saved=await loadState();
  state.token=saved.token;
  state.port=validPort(saved.port)?Number(saved.port):DEFAULT_PORT;
  state.profile=saved.profile || '';
  $('mode').value=saved.captureMode==='exclude'?'exclude':'bypass';
  await detectTab();
  showPanel(!!state.token);
  if (state.token) await refresh();
}
export const ready=run(init);
