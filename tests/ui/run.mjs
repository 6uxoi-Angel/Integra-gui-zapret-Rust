// Изолированная проверка WebView-интерфейса: node tests/ui/run.mjs (Node 22+, Edge/Chrome).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ui = new URL('../../crates/app/ui/', import.meta.url);
const browser = [process.env.INTEGRA_BROWSER, ...['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'].flatMap(k =>
  ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map(p => join(process.env[k] || '', p))),
  '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => p && existsSync(p));
if (!browser) throw new Error('Укажите путь к Edge или Chrome в INTEGRA_BROWSER');
const profile = await mkdtemp(join(tmpdir(), 'integra-ui-'));
const assets = new Set(['index.html', 'analysis-content.html', 'css/app.css', 'css/workspace.css', 'js/app.js', 'js/launch.js', 'fonts/Nunito_400Regular.ttf', 'fonts/Nunito_700Bold.ttf', 'js/i18n-data.js', 'icon.png']);
const types = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', png: 'image/png', ttf: 'font/ttf' };
const server = createServer(async (req, res) => {
  const name = (req.url || '/').split('?')[0].slice(1) || 'index.html';
  if (!assets.has(name)) { res.writeHead(404).end(); return; }
  try {
    res.setHeader('Content-Type', types[name.split('.').pop()]);
    res.end(await readFile(new URL(name, ui)));
  } catch { res.writeHead(500).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const chrome = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions',
  '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const closed = new Promise(resolve => chrome.once('exit', resolve));
let ws;
const until = async fn => {
  for (let i = 0; i < 120; i++) { const v = await fn(); if (v) return v; await delay(100); }
  throw new Error('Таймаут запуска интерфейса');
};
try {
  const port = await until(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8').then(s => s.split(/\r?\n/)[0]).catch(() => false));
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page'));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  const pending = new Map(); let seq = 0;
  ws.onmessage = event => {
    const m = JSON.parse(event.data); const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id); clearTimeout(p.timer); m.error ? p.no(new Error(m.error.message)) : p.ok(m.result);
  };
  const send = (method, params = {}) => new Promise((ok, no) => {
    const id = ++seq;
    pending.set(id, { ok, no, timer: setTimeout(() => { pending.delete(id); no(new Error(method + ': timeout')); }, 15000) });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send('Page.enable');
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  const fixture = await readFile(new URL('fixture.js', import.meta.url), 'utf8');
  const tests = await readFile(new URL('checks.js', import.meta.url), 'utf8');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: fixture });
  const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  let navigation = 0;
  const open = async () => {
    const url = `http://127.0.0.1:${server.address().port}/index.html?run=${++navigation}`;
    await send('Page.navigate', { url });
    await until(() => evaluate(`location.href === ${JSON.stringify(url)} && Boolean(window.qaReady)`).catch(()=>false)).catch(async e => {
      const context = await evaluate(`({url: location.href, doc: document.readyState, errors: window.qa?.errors, commands:window.qa?.calls.map(c=>c[0]), text: document.body?.innerText.slice(-500)})`);
      throw new Error(e.message + ': ' + JSON.stringify(context));
    });
    await evaluate('document.fonts.ready.then(() => true)');
    await evaluate(tests);
  };
  await viewport(1180, 760); await open();
  const all = await evaluate('Object.keys(window.checks)');
  const names = process.argv.slice(2); const run = names.length ? names : all;
  for (const name of run) {
    if (!all.includes(name)) throw new Error('Неизвестная проверка: ' + name);
    await open();
    try { await evaluate(`window.checks[${JSON.stringify(name)}]()`); console.log('PASS', name); }
    catch (e) { console.error('FAIL', name, e.message); process.exitCode = 1; }
  }
  if (!names.length) {
    await viewport(940,600);
    for (const name of ['startupReport', 'navigationLayout', 'pageSmoke', 'strategyWinner']) {
      await open();
      try { await evaluate(`window.checks[${JSON.stringify(name)}]()`); console.log('PASS 940x600', name); }
      catch (e) { console.error('FAIL 940x600', name, e.message); process.exitCode = 1; }
    }
  }
  if (process.env.INTEGRA_UI_SCREENSHOTS) {
    const dir = process.env.INTEGRA_UI_SCREENSHOTS; await mkdir(dir, { recursive: true });
    await viewport(940,600); await open();
    await evaluate("document.getElementById('launch').hidden=false");
    const launch = await send('Page.captureScreenshot', { format:'png' });
    await writeFile(join(dir,'launch.png'),Buffer.from(launch.data,'base64'));
    for (const [w,h] of [[940,600],[1180,760]]) {
      await viewport(w,h); await open();
      await evaluate(`(async()=>{await show('diagnostics'); await document.getElementById('btn-bench-start').onclick();})()`);
      await delay(250);
      const {data} = await send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(dir, `winner-${w}x${h}.png`),Buffer.from(data,'base64'));
    }
    for (const [name, width, height, theme] of [['noir',1180,760,'noir'],['noir-small',940,600,'noir'],['dashboard',1180,760,'dark_accent'],['light',940,600,'light'],['empty',1180,760,'dark']]) {
      await viewport(width,height); await open();
      await evaluate(`(async()=>{qa.config.theme=${JSON.stringify(theme)}; if (${JSON.stringify(name)}==='empty') { qa.profiles=[];qa.config.active_profile=null; } state.config=await T.invoke('get_config'); await applyTheme(); await show('dashboard');})()`);
      await delay(350);
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(dir, name + '.png'), Buffer.from(data, 'base64'));
    }
  }
} finally {
  ws?.close(); if (chrome.exitCode === null) chrome.kill(); await closed;
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
