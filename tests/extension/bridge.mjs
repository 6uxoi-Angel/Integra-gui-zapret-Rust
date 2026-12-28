import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {rawToHostname,validPort,probe,isPairCode,qs,bridgeRequest,normalizeDomains,batches} from '../../browser-extension/api.js';

const read = f=>readFileSync(new URL('../../browser-extension/'+f,import.meta.url),'utf8');
let listener;
const storage={token:'dummy',port:9944,profile:'p1'};
globalThis.chrome={
  storage:{local:{get:async()=>storage}},
  tabs:{query:async()=>[{id:17,url:'https://test.example/'}]},
  runtime:{id:'local',getURL:s=>'chrome-extension://local/'+s,onMessage:{addListener:cb=>listener=cb}},
  scripting:{executeScript:async()=>[{result:['test.example','www.example.org']}]}
};
const {submit,inspectTab}=await import('../../browser-extension/background.js');
const reply=(data,status=200)=>new Response(JSON.stringify(data),{status});

test('manifest, icons, interface IDs, localization and embedded resources',()=>{
  const manifest=JSON.parse(read('manifest.json'));
  assert.equal(manifest.version,'2.1.1');
  assert.deepEqual(manifest.permissions,['storage','activeTab','scripting']);
  assert.equal(manifest.host_permissions,undefined);
  assert(manifest.content_security_policy.extension_pages.includes('connect-src http://127.0.0.1:*'));
  const html=read('popup.html'), js=read('popup.js');
  const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(ids.length,new Set(ids).size);
  for (const [,id] of js.matchAll(/\$\('([^']+)'\)/g)) assert(ids.includes(id),id);
  for (const [,key] of html.matchAll(/data-text="([^"]+)"/g)) assert(read('strings.js').includes(key+':['),key);
  const pkg=readFileSync(new URL('../../crates/app/src/extension.rs',import.meta.url),'utf8');
  for(const name of ['api.js','strings.js','manifest.json','popup.css','popup.js',manifest.action.default_popup,manifest.background.service_worker,...Object.values(manifest.icons),'_locales/ru/messages.json','_locales/en/messages.json']){
    assert(read(name).length>0); assert(pkg.includes('"'+name+'"'),name);
  }
});
test('normalizes IDN, URL, port, path, case and trailing dots',()=>{
  assert.equal(rawToHostname('Пример.РФ:443/путь'),'xn--e1afmkfd.xn--p1ai');
  assert.equal(rawToHostname('HTTPS://A.Example.:8080/page?q=1#h'),'a.example');
  assert.equal(rawToHostname('example.org/a@b.test'),'example.org');
  assert.deepEqual(normalizeDomains(['https://a.org','A.Org','b.io/x','127.0.0.1']),['a.org','b.io']);
});
test('rejects invalid labels, local pages, unsupported protocols and URL credentials',()=>{
  for (const s of ['chrome://extensions','about:blank','file:///x.org','ftp://a.example','mailto:user@example.com','https://user:pass@e.org','localhost','a.localhost','127.2.3.4','-e.org','a..b.org','a'.repeat(64)+'.org','0.0.0.0']) assert.equal(rawToHostname(s),'',s);
});
test('port validation, code with leading zero, scoped queries',()=>{
  for(const port of [0,1023,65536,'8765/x','8765.5',null]) assert(!validPort(port));
  assert(validPort('1024'));assert(validPort(65535));
  assert(isPairCode('012345'));assert(!isPairCode('12345'));assert(!isPairCode('1234567'));
  assert.equal(qs({profile:'abc d&b',domain:'',mode:null}),'?profile=abc+d%26b');
});
test('wrong service and unsupported version cannot be paired',async()=>{
  for (const data of [{ok:true},{ok:true,service:'other',api_version:2},{ok:true,service:'integra-bridge',api_version:1}]) {
    globalThis.fetch=async()=>reply(data); assert.equal((await probe(8765)).error,'protocol');
  }
  globalThis.fetch=async()=>reply({ok:true,service:'integra-bridge',api_version:2});
  assert((await probe(1234)).ok);
});
test('transport confines credentials to authenticated loopback calls',async()=>{
  const calls=[];
  globalThis.fetch=async(url,params)=>{calls.push({url,...params});return reply({ok:true});};
  for (const path of ['/health','/pair','/api/status?profile=p1','https://example.com','//example.org']) await bridgeRequest(8765,path,{token:'dummy'});
  assert.equal(calls.length,3);
  assert.deepEqual(calls.map(c=>c.headers.Authorization),[undefined,undefined,'Bearer dummy']);
  for (const c of calls) { assert.equal(c.redirect,'error');assert.equal(c.credentials,'omit');assert.equal(new URL(c.url).origin,'http://127.0.0.1:8765'); }
});
test('HTTP errors, invalid JSON and unavailable bridge are distinguished',async()=>{
  for(const [status,expected] of [[401,'auth'],[403,'origin'],[429,'limited'],[400,'request'],[200,'protocol']]){
    globalThis.fetch=async()=>new Response('invalid',{status});
    assert.equal((await bridgeRequest(8765,'/pair')).error,expected);
  }
  globalThis.fetch=async()=>{throw Error('offline')};
  assert.equal((await probe(8765)).error,'offline');
});
const many=Array.from({length:2000},(_,i)=>'longsubdomain'+i+'.some-long-organization.example.com');
test('2000-domain cap and 64 KiB UTF-8 request limit',()=>{
  const domains=normalizeDomains([...many,'overflow.example']);
  assert.equal(domains.length,2000);
  const parts=batches(domains,'exclude','Кириллица');
  assert(parts.length>1);
  assert(parts.every(p=>Buffer.byteLength(JSON.stringify(p))<=65536));
  assert.deepEqual(parts.flatMap(p=>p.domains),domains);
});
test('review does not post data and rejects a different tab or an untrusted sender',async()=>{
  let requests=0;
  globalThis.fetch=async()=>{requests++;return reply({ok:true})};
  assert.equal((await inspectTab(16)).error,'noTab');
  assert.deepEqual((await inspectTab(17)).domains,['test.example','www.example.org']);
  assert.equal(listener({type:'submit'}, {id:'other',url:'https://example.com'},()=>{}),false);
  assert.equal(requests,0);
});
test('confirmed batches preserve reviewed profile and report duplicate counts',async()=>{
  globalThis.fetch=async(url,options)=>{
    assert.equal(url,'http://127.0.0.1:9944/api/domains');
    const req=JSON.parse(options.body);
    assert.equal(req.mode,'exclude');assert.equal(req.profile,'second');
    return reply({ok:true,added:req.domains.slice(1),duplicates:req.domains.slice(0,1),invalid:[]});
  };
  const result=await submit({mode:'exclude',profile:'second',domains:many});
  assert(result.ok); assert.equal(result.report.processed,2000);assert(result.report.duplicates>1);
  assert.equal(result.report.added+result.report.duplicates,2000);
});
test('interrupted batches return the completed count and never retry silently',async()=>{
  let requests=0;
  globalThis.fetch=async(_,options)=>{
    requests++;
    if (requests>1) return reply({ok:false},401);
    return reply({ok:true,added:JSON.parse(options.body).domains});
  };
  const res=await submit({mode:'bypass',profile:'id',domains:many});
  assert.equal(res.error,'auth'); assert.equal(requests,2);
  assert(res.report.processed>0 && res.report.processed<2000);
  assert.equal(res.report.added,res.report.processed);
});

test('alpha.5: normal CORS GET checks the service before submitting a code',async()=>{
  const log=[];
  globalThis.fetch=async (url,options)=>{
    log.push([new URL(url).pathname,options.method,options.mode]);
    if (url.endsWith('/health')) return reply({ok:true,service:'integra-bridge',api_version:2});
    return reply({ok:true,token:'dummy'});
  };
  assert((await probe(8765)).ok);
  assert((await bridgeRequest(8765,'/pair',{method:'POST',body:{code:'000001'}})).ok);
  assert.deepEqual(log,[['/health','GET','cors'],['/pair','POST','cors']]);
});
test('403 on GET: alpha.6 POST read aliases preserve profile, domain, and auth',async()=>{
  const calls=[];
  globalThis.fetch=async (url,options)=>{
    const u=new URL(url);
    calls.push([options.method,u.pathname+u.search]);
    if (options.method==='GET') return reply({ok:false},403);
    if(u.pathname==='/health') return reply({ok:true,service:'integra-bridge',api_version:2});
    assert.equal(options.headers.Authorization,'Bearer dummy');
    return reply({ok:true});
  };
  assert((await probe(9810)).ok);
  for (const path of ['/api/profiles','/api/status?profile=p2','/api/domain?domain=test.example&profile=p2']) {
    assert((await bridgeRequest(9810,path,{token:'dummy'})).ok);
  }
  assert.deepEqual(calls,[['GET','/health'],['POST','/health'],['POST','/api/profiles'],
    ['POST','/api/status?profile=p2'],['POST','/api/domain/lookup?domain=test.example&profile=p2']]);
});
test('403 cannot cause a retry of pairing or a list mutation',async()=>{
  let n=0;
  globalThis.fetch=async()=>{n++;return reply({ok:false},403);};
  for(const [path,method] of [['/pair','POST'],['/api/domain','POST'],['/api/domains','POST'],['/api/domain?domain=test.example','DELETE']]){
    assert.equal((await bridgeRequest(9820,path,{method})).status,403);
  }
  assert.equal(n,4);
});
test('an old bridge refusing GET and missing the alias still reports 403',async()=>{
  globalThis.fetch=async(_,options)=>reply({ok:false},options.method==='GET'?403:404);
  assert.equal((await probe(9830)).error,'origin');
});
test('a blocked CORS response can use a read alias, but a 401 never retries',async()=>{
  let n=0;
  globalThis.fetch=async(_,options)=>{
    n++;
    if (options.method==='GET') throw new TypeError('CORS');
    return reply({ok:true,service:'integra-bridge',api_version:2});
  };
  assert((await probe(9840)).ok);
  assert.equal(n,2);
  globalThis.fetch=async()=>{n++;return reply({ok:false},401);};
  assert.equal((await bridgeRequest(9841,'/api/profiles',{token:'expired'})).status,401);
  assert.equal(n,3);
});
