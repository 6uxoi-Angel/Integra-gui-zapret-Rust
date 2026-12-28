// Integra bridge v2. Keep the 2.0 storage keys for in-place upgrades.
export const DEFAULT_PORT = 8765;
export const MAX_BULK_DOMAINS = 2000;
const KEYS = ['token','port','profile','captureMode','apiVersion'];
export const loadState = () => chrome.storage.local.get(KEYS);
export const saveState = patch => chrome.storage.local.set(patch);
export const clearState = () => chrome.storage.local.remove(KEYS);
export const validPort = p => /^\d{4,5}$/.test(String(p)) && +p >= 1024 && +p <= 65535;
export const isPairCode = code => /^\d{6}$/.test(String(code).trim());
export function qs(params) {
  const values = new URLSearchParams();
  for (const [k,v] of Object.entries(params)) if (v !== '' && v != null) values.set(k,v);
  return values.size ? '?' + values : '';
}
// Use normal extension CORS. Privileged GET requests may omit Origin.
const readAliases = new Map([
  ['/health','/health'], ['/api/profiles','/api/profiles'],
  ['/api/status','/api/status'], ['/api/domain','/api/domain/lookup']
]);
const postReads = new Set();
export async function bridgeRequest(port, path, options = {}) {
  const idx=path.indexOf('?');
  const route=idx<0 ? path : path.slice(0,idx);
  const alias=readAliases.get(route);
  if (!alias || (options.method ?? 'GET') !== 'GET' || options.body !== undefined) {
    return request(port,path,options);
  }
  const lookup = () => request(port,alias+(idx<0?'':path.slice(idx)),{...options,method:'POST'});
  if (postReads.has(port)) return lookup();
  const result=await request(port,path,options);
  if (options.signal?.aborted || (result.status!==403 && result.error!=='offline')) return result;
  // A missing CORS response header may surface as a fetch error. Only read
  // endpoints can be retried. Never repeat pairing or a list mutation.
  const second=await lookup();
  if (second.ok) postReads.add(port);
  if (second.status===404 || second.status===405) return result;
  return second;
}
async function request(port, path, { method = 'GET', body, token, signal } = {}) {
  if (!validPort(port) || !/^\/(health|pair|api\/(profiles|status|domains?|domain\/lookup))(\?|$)/.test(path)) {
    return {ok:false, status:0, error:'protocol'};
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, path === '/health' ? 3000 : 8000);
  signal?.addEventListener('abort',cancel,{once:true});
  try {
    if (signal?.aborted) cancel();
    const headers = {Accept:'application/json'};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token && path.startsWith('/api/')) headers.Authorization = 'Bearer ' + token;
    const response = await fetch('http://127.0.0.1:' + Number(port) + path, {
      method, headers, signal:controller.signal, cache:'no-store', credentials:'omit',
      mode:'cors', redirect:'error', referrerPolicy:'strict-origin-when-cross-origin', body:JSON.stringify(body)
    });
    const data = await response.json().catch(()=>null);
    if (!response.ok || data?.ok !== true) {
      const error = ({401:'auth',403:'origin',429:'limited'})[response.status] || (response.ok ? 'protocol' : 'request');
      return {ok:false,status:response.status,error,data};
    }
    return {ok:true,status:response.status,data};
  } catch {
    return {ok:false,status:0,error:'offline'};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',cancel);
  }
}
export async function probe(port) {
  const result = await bridgeRequest(port,'/health');
  if (!result.ok) return result;
  return result.data.service === 'integra-bridge' && result.data.api_version === 2
    ? result : {ok:false,error:'protocol'};
}
export function rawToHostname(raw) {
  const value = String(raw ?? '').trim();
  if (!value || /[\s\\]/.test(value)) return '';
  try {
    const url = new URL(/^\w+:\/\//i.test(value) ? value : 'https://' + value.replace(/^\/\//,''));
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) return '';
    const host = url.hostname.toLowerCase().replace(/\.+$/,'');
    if (!host.includes('.') || host.length>253 || host.endsWith('.localhost') || /^127\./.test(host) || host==='0.0.0.0') return '';
    if (host.split('.').some(s=>!/^([a-z0-9]|[a-z0-9][a-z0-9-]{0,61}[a-z0-9])$/.test(s))) return '';
    return host;
  } catch { return ''; }
}
export function normalizeDomains(items) {
  const hosts = new Set();
  for (const item of items) {
    const host = rawToHostname(item);
    if (host) hosts.add(host);
    if (hosts.size === MAX_BULK_DOMAINS) break;
  }
  return [...hosts];
}
// Measure the serialized UTF-8 body, including JSON punctuation and the profile ID.
export function batches(domains,mode,profile) {
  const base = {mode,profile,domains:[]};
  const fixed = new TextEncoder().encode(JSON.stringify(base)).length;
  const result = [];
  let size = fixed, chunk = [];
  for (const domain of domains) {
    const width = domain.length+3; // normalized domains are ASCII
    if (width+fixed>65536) throw new RangeError('Invalid profile');
    if (size+width>65536 || chunk.length===MAX_BULK_DOMAINS) {
      result.push({...base,domains:chunk});
      size=fixed; chunk=[];
    }
    size+=width; chunk.push(domain);
  }
  if (chunk.length) result.push({...base,domains:chunk});
  return result;
}
