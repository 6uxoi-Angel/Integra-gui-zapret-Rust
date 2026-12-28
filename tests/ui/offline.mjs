// Node 22+. Exercise actual front-end state transitions without a browser or OS changes.
// Intentionally no computed layout here. The real DOM suite is in run.mjs.
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import vm from 'node:vm';
const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
const ui = '../../crates/app/ui/';
const source = read(ui+'js/app.js');
const launch = read(ui+'js/launch.js');
const html = read(ui+'index.html');
class NodeStub {
  constructor() {
    this.dataset = {}; this.children = []; this.attributes = {}; this.hidden = false;
    this.classList = new Set();
    this.classList.remove = (...list) => list.forEach(x => this.classList.delete(x));
    this.classList.toggle = (name,b) => b ? this.classList.add(name) : this.classList.delete(name);
    this.classList.contains = name => this.classList.has(name);
    this.style = {removeProperty(){},setProperty(){}};
  }
  set innerHTML(val) { this.html = val; this.children = [...val.matchAll(/<i>/g)].map(()=>new NodeStub()); }
  get innerHTML(){return this.html||'';}
  setAttribute(n,v){this.attributes[n]=v;}
  getAttribute(n){return this.attributes[n];}
  removeAttribute(n){delete this.attributes[n];}
  addEventListener(){}
  focus(){this.focused=true;}
  appendChild(n){this.children.push(n);}
  querySelectorAll(){return [];}
  querySelector(sel){return sel==='.progress-fill' ? (this.fill ||= new NodeStub()) : null;}
}
async function harness({override={},before='',version}={}) {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new NodeStub()]));
  const el=id=>elements.get(id);
  const document={
    documentElement:new NodeStub(),body:new NodeStub(),getElementById:el,
    createElement:()=>new NodeStub(),addEventListener(){},
    querySelector:sel=>sel.includes('tgproxy.venv') ? new NodeStub() : null,
    querySelectorAll:sel=>sel.startsWith('#tab-buttons ') ? el('tab-buttons').children : [],
  };
  const ctx=vm.createContext({document,console:{info(){},error(){}},structuredClone,addEventListener(){},
    requestAnimationFrame(){},matchMedia:()=>({matches:true}),setTimeout(){},clearTimeout(){},
    setInterval(){return 1;},clearInterval(){},localStorage:{setItem(){}}});
  ctx.window=ctx;
  const run=code=>vm.runInContext(code,ctx);
  run(read('fixture.js'));
  run(read(ui+'js/i18n-data.js'));
  run(launch);
  run(before);
  const invoke=ctx.__TAURI__.core.invoke;
  ctx.__TAURI__.core.invoke = async (name,args) => {
    if(name in override) return override[name](args);
    const value=await invoke(name,args);
    if(version && name==='app_info') value.version=version;
    return value;
  };
  await run(source);
  return {el,ctx,run,calls:ctx.qa.calls,doc:document};
}
test('real boot controller calls system_check even after first run, never installs on launch',async()=>{
  const {el,ctx,calls,doc}=await harness({version:'9.7.42-test'});
  assert.equal(ctx.qaReady,true);
  assert.equal(calls.filter(([cmd])=>cmd==='system_check').length,1);
  assert(!calls.some(([cmd])=>/install_component|start_profile|dns_apply|tgproxy_start/.test(cmd)));
  assert.match(el('launch-version').textContent,/9\.7\.42-test/);
  assert.equal(el('launch-percent').textContent,'100%');
  assert.equal(el('launch-meter').children.length,8);
  assert.equal(el('launch').hidden,true);
  assert.equal(el('btn-elevate').hidden,false);
  assert.match(el('launch-log').innerHTML,/winws2\.exe/);
  assert(doc.documentElement.classList.has('theme-noir'));
  assert.equal(el('tab-buttons').children.length,10);
});
test('failed essential request never reports 100%, retry remains accessible',async()=>{
  const {el,ctx}=await harness({override:{get_config:()=>{throw Error('offline');}}});
  assert(!ctx.qaReady);
  assert.equal(el('launch').dataset.error,'true');
  assert.equal(el('launch-retry').hidden,false);
  assert.match(el('launch-action').textContent,/offline/);
  assert.notEqual(el('launch-percent').textContent,'100%');
});
test('optional status failure does not prevent boot',async()=>{
  const {ctx,el}=await harness({override:{system_check:()=>{throw Error('missing');},bridge_status:()=>{throw Error('offline');}}});
  assert(ctx.qaReady);assert.equal(el('launch').dataset.warn,'true');
  assert.match(el('launch-log').innerHTML,/Нет данных/);
});
test('empty configuration, English, admin, previous palette',async()=>{
  const {el,doc}=await harness({before:"qa.profiles=[];qa.config.active_profile=null;qa.config.language='en';qa.config.theme='light';",
    override:{app_info:()=>({is_admin:true,version:'3',os:'Windows'})}});
  assert.equal(el('btn-elevate').hidden,true);
  assert.match(el('launch-profile').textContent,/No active profile/);
  assert.equal(el('profiles-total').textContent,0);
  assert(doc.documentElement.classList.has('theme-light'));
});
test('no auto-repair or assumption of quarantine with missing v1/v2', async()=>{
  const {el,calls}=await harness({before:"qa.profiles[0].health.state='NoWinws';"});
  assert.match(el('profiles-grid').innerHTML,/журнал защиты/);
  assert(!calls.some(([cmd])=>cmd==='install_component'));
});
test('failed integrity verification unlocks the UI, second install succeeds',async()=>{
  const {run,el,calls}=await harness();
  await run("qa.installError='SHA-256 mismatch';performInstall('telegram')");
  assert(el('install-notice').classList.has('failed'));
  assert(!run('state.maintBusy'));
  await run("qa.installError=null;performInstall('zapret')");
  assert.match(el('install-text').textContent,/2\.0\.0/);
  const args=calls.filter(([cmd])=>cmd==='install_component').at(-1)[1];
  assert.equal(args.profileId,null);assert.equal(args.component,'zapret');assert(!('url' in args));
});
test('concurrent installation makes one backend request',async()=>{
  const {run,calls}=await harness();
  await run("Promise.all([performInstall('zapret'),performInstall('zapret')])");
  assert.equal(calls.filter(([cmd])=>cmd==='install_component').length,1);
});
test('portable TG install and legacy Python UI are distinct',async()=>{
  const {run,el}=await harness({override:{tgproxy_status:()=>({native:true,exists:true,port:1443,version:'1.12.0'})}});
  await run("performInstall('telegram')");
  assert(!el('install-notice').classList.has('failed'));
  assert.equal(el('btn-tg-setup').hidden,true);
  assert.equal(el('tg-version').textContent,'1.12.0');
  run('state.tg.native=false;renderTg()');
  assert.equal(el('btn-tg-setup').hidden,false);
});
test('stopped profile saves selection, running profile requires confirmation',async()=>{
  const {run,calls}=await harness();
  const change="onProfileChange({target:{dataset:{act:'strategy',id:'aa000001'},value:'general (ALT).bat'}})";
  await run(change);
  assert(calls.some(([cmd])=>cmd==='update_profile'));
  await run("state.profiles[0].status='running'; confirmModal=(_,yes)=>{window.confirmed=yes};"+change);
  assert(!calls.some(([cmd])=>cmd==='start_profile'));
  await run('confirmed()');
  assert.equal(calls.find(([cmd])=>cmd==='start_profile')[1].strategy,'general (ALT).bat');
});
test('DNS status requests are coalesced and read only',async()=>{
  const {run,calls}=await harness();
  await run('Promise.all([refreshDnsStatus(),refreshDnsStatus()])');
  assert.equal(calls.filter(([cmd])=>cmd==='dns_status').length,1);
  assert(!calls.some(([cmd])=>['dns_apply','dns_reset'].includes(cmd)));
});
test('all literal IPC command names are registered',()=>{
  const backend=read('../../crates/app/src/lib.rs');
  const handlers=backend.split('tauri::generate_handler![')[1].split(']')[0].split(',').map(s=>s.trim());
  for(const [,cmd] of (launch+source).matchAll(/(?:\bapi|T\.invoke)\(\s*['"]([a-z0-9_]+)['"]/g)) assert(handlers.includes(cmd),cmd);
});
test('both generations of BAT match the patterns used in Rust',()=>{
  const rs=read('../../crates/zapret/src/runtime_bat.rs');
  const expressions=[...rs.matchAll(/r#"\(\?i\)(.*)\$"#/g)].map(m=>new RegExp(m[1].replaceAll('(?P<','(?<')+'$','i'));
  assert.equal(expressions.length,2);
  for(const file of ['winws.exe','winws2.exe','WINWS2.EXE']) {
    for(const text of ['start "zapret: %~n0" /min "%BIN%'+file+'" --test ^','start /min bin\\'+file+' --x','start "z" /min '+file]){
      assert(expressions.some(r=>r.test(text)),text);
    }
  }
  assert(!expressions.some(r=>r.test('start /min winws2.exe.old')));
});
test('a pending bridge request cannot complete the last two progress steps',async()=>{
  let release,entered;
  const barrier = new Promise(ok=>entered=ok);
  const gate = new Promise(ok=>release=ok);
  const result = harness({override:{bridge_status:()=>{entered(); return gate;}}});
  let finished=false;
  result.then(()=>{finished=true});
  await barrier;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(finished,false);
  release({running:true,port:5178});
  const {el}=await result;
  assert.match(el('launch-log').innerHTML,/127\.0\.0\.1:5178/);
  assert.equal(el('launch-percent').textContent,'100%');
});
test('repeating a confirmed update uses the chosen profile and version',async()=>{
  const {run,calls}=await harness();
  await run("performInstall('zapret','aa000002','2.0.0')");
  const args=calls.find(([name])=>name==='install_component')[1];
  assert.equal(args.profileId,'aa000002');
  assert.equal(args.version,'2.0.0');
});
test('startup text escapes profile metadata and distinguishes two legacy engines',async()=>{
  const {el}=await harness({before:`Object.assign(qa.profiles[0],{engine:'winws.exe',installed_version:'1.9.9 <img src=x>'})`});
  assert.match(el('launch-log').innerHTML,/1\.9\.9 &lt;img src=x&gt; · winws\.exe/);
  assert(!el('launch-log').innerHTML.includes('<img'));
});
test('all static translation keys, launch assets and IDs are available',async()=>{
  const {ctx}=await harness();
  for(const [,key] of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) {
    assert(ctx.__I18N_DATA__[key]?.every(s=>s.length>0),key);
  }
  const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(ids.length,new Set(ids).size);
  assert(!html.includes('ARCHIVE_ID'));
  for(const [,path] of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert(read(ui+path).length>0,path);
});
test('a v2 profile with missing Lua reports the file and keeps its strategy visible',async()=>{
  const {el}=await harness({before:`Object.assign(qa.profiles[0],{strategy_ok:false,missing_lua:['lua/zapret-lib.lua']})`});
  assert.match(el('profiles-grid').innerHTML,/lua\/zapret-lib\.lua/);
  assert.match(el('profiles-grid').innerHTML,/general\.bat/);
  assert.match(el('launch-log').innerHTML,/Проверить · winws2\.exe/);
});

async function openComparison(opts) {
  const ui = await harness(opts);
  await ui.run("state.page='diagnostics'; refreshDiag().then(renderBenchStrategies)");
  return ui;
}
test('comparison button shows full winner, score, success and latency, with the winner first',async()=>{
  const {el,calls}=await openComparison();
  assert(el('bench-summary').hidden);
  assert(!el('btn-bench-start').disabled);
  await el('btn-bench-start').onclick();
  assert.equal(calls.filter(([cmd])=>cmd==='benchmark_start').length,1);
  assert(!el('bench-summary').hidden && !el('bench-metrics').hidden);
  assert.equal(el('bench-label').textContent,'Лучшая стратегия');
  assert.equal(el('bench-winner').textContent,'general (ALT).bat');
  assert.equal(el('bench-context').textContent,'Основной');
  assert.equal(el('bench-points').textContent,'99 / 100');
  assert.equal(el('bench-ratio').textContent,'100%');
  assert.equal(el('bench-latency').textContent,'74 мс');
  const list=el('bench-results').innerHTML;
  assert(list.indexOf('★ general (ALT).bat') < list.indexOf('general.bat'));
  assert(!el('btn-bench-start').disabled);
});
test('results are attached to the tested profile when switching or returning to diagnostics',async()=>{
  const {el,run}=await openComparison();
  await el('btn-bench-start').onclick();
  el('bench-profile').value='aa000002'; await el('bench-profile').onchange();
  assert(el('bench-summary').hidden);
  assert.equal(el('bench-results').innerHTML,'');
  el('bench-profile').value='aa000001'; await el('bench-profile').onchange();
  await run('refreshDiag()');
  assert.equal(el('bench-winner').textContent,'general (ALT).bat');
  el('bench-profile').value='aa000002'; await el('bench-profile').onchange();
  await el('btn-bench-start').onclick();
  assert.equal(el('bench-winner').textContent,'general.bat');
  assert.equal(el('bench-context').textContent,'Тестовый');
});
test('ordinary site checks explain how to compare and never switch strategies',async()=>{
  const {el,calls}=await openComparison();
  el('k-tcp').checked=true;
  await el('btn-diag-run').onclick();
  assert.match(el('diag-results').innerHTML,/TCP/);
  assert(!el('diag-site-result-note').hidden);
  assert(el('bench-summary').hidden);
  assert(!calls.some(([cmd])=>cmd==='benchmark_start' || cmd==='start_profile'));
});
test('cancelled or unsuccessful comparisons never declare a winner or retain a previous star',async()=>{
  const {el,run}=await openComparison();
  await el('btn-bench-start').onclick();
  for(const [result,reason] of [
    [{cancelled:true,best:'a.bat',entries:[{strategy:'a.bat',success_ratio:100,score:100}]},/остановлен/],
    [{entries:[{strategy:'bad',score:0,success_ratio:0,error:'<error>'}]},/не запустилась/],
    [{entries:[{strategy:'bad',score:0,success_ratio:0}]},/подключение/],
    [{entries:[]},/Нет результатов/]
  ]) {
    await run('qa.benchmark.result='+JSON.stringify(result)+'; refreshBench()');
    assert(!el('bench-summary').hidden && el('bench-metrics').hidden);
    assert.equal(el('bench-winner').textContent,'');
    assert.match(el('bench-context').textContent,reason);
    assert(!/★|<error>/.test(el('bench-results').innerHTML));
  }
});
test('a restore warning stays separate from a valid English result, including zero latency',async()=>{
  const {el,run}=await openComparison({before:"qa.config.language='en'"});
  await run(`qa.benchmark.result={entries:[{strategy:'a&b.bat',score:100,success_ratio:100,avg_latency_ms:0}],best:'a&b.bat',restore_error:'failed to restore'};refreshBench()`);
  assert.equal(el('bench-label').textContent,'Best strategy');
  assert.equal(el('bench-winner').textContent,'a&b.bat');
  assert.equal(el('bench-latency').textContent,'0 ms');
  assert.match(el('bench-results').innerHTML,/a&amp;b\.bat/);
  assert.match(el('bench-restore-error').textContent,/failed to restore/);
  assert(!el('bench-restore-error').hidden);
});
test('out-of-order status requests cannot erase a finished result',async()=>{
  const {el,run,ctx}=await openComparison();
  await el('btn-bench-start').onclick();
  const original=ctx.__TAURI__.core.invoke;
  let resolve;
  ctx.__TAURI__.core.invoke=()=>new Promise(done=>{resolve=done;});
  const old=run('refreshBench()');
  ctx.__TAURI__.core.invoke=original;
  await run('refreshBench()');
  resolve({running:true,progress:{index:1,total:2,strategy:'old'}}); await old;
  assert(!el('bench-summary').hidden);
  assert.equal(el('bench-winner').textContent,'general (ALT).bat');
});
test('lost status response can be retried without starting another comparison',async()=>{
  const {el,run,ctx,calls}=await openComparison();
  await el('btn-bench-start').onclick();
  const original=ctx.__TAURI__.core.invoke;
  ctx.__TAURI__.core.invoke=async()=>{throw Error('offline')};
  await run('refreshBench()');
  assert(!el('btn-bench-refresh').hidden);
  ctx.__TAURI__.core.invoke=original;
  await el('btn-bench-refresh').onclick();
  assert(el('btn-bench-refresh').hidden);
  assert.equal(el('bench-winner').textContent,'general (ALT).bat');
  assert.equal(calls.filter(([cmd])=>cmd==='benchmark_start').length,1);
});
test('a running test hides the old result and blocks a duplicate launch until completion',async()=>{
  const {el,run,calls}=await openComparison();
  await el('btn-bench-start').onclick();
  await run("qa.benchmark.running=true;qa.benchmark.progress.phase='checking';refreshBench()");
  assert(el('bench-summary').hidden && el('bench-profile').disabled && el('btn-bench-start').disabled);
  await el('btn-bench-start').onclick();
  assert.equal(calls.filter(([cmd])=>cmd==='benchmark_start').length,1);
  await run("qa.benchmark.running=false;qa.benchmark.progress.phase='done';refreshBench()");
  assert(!el('bench-summary').hidden && !el('bench-profile').disabled && !el('btn-bench-start').disabled);
});

test('extension folder command, current pairing code and timer cleanup',async()=>{
  let opened=false, code='012345';
  const {run,el}=await harness({override:{
    bridge_status:()=>({running:true,port:8765,extension_version:'2.1.1'}),
    bridge_pairing:()=>({code,expires_in:500}),
    bridge_regenerate_code:()=>({code:'764001',expires_in:900}),
    open_extension_folder:()=>{opened=true;}
  }});
  await run("show('extension')");
  assert.match(el('btn-extension-folder').textContent,/2\.1\.1/);
  assert.equal(el('pairing-code').textContent,code);
  await el('btn-extension-folder').onclick();
  assert(opened);
  await el('btn-pair-regen').onclick();
  assert.equal(el('pairing-code').textContent,'764001');
  code='040000';
  await run("window.navigator={clipboard:{writeText:async text=>{window.copied=text}}};document.getElementById('btn-pair-copy').onclick()");
  assert.equal(run('window.copied'),code);
  await run("show('dashboard')");
  assert.equal(run('state.pairing'),null);
  assert.equal(run('state.pairingTimer'),null);
});
