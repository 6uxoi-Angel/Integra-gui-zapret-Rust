'use strict';
// Each row represents a completed observation. There is no progress timer.
const Launch = (() => {
  const keys = ['config','access','webview2','vcredist','zapret','telegram','bridge','ui'];
  const labels = ['launch.config','launch.access','setup.check_webview2','setup.check_vcredist',
    'setup.check_zapret','setup.check_telegram','launch.bridge','launch.ui'];
  const el = key => document.getElementById('launch-' + key);
  const screen = () => document.getElementById('launch');
  const results = new Map();
  function draw() {
    const n = results.size;
    const percent = Math.floor(n * 100 / keys.length);
    const warn = [...results.values()].some(entry => entry.warn);
    const current = keys.findIndex(key => !results.has(key));
    el('log').innerHTML = keys.map((key,i) => {
      const row = results.get(key);
      const label = row?.value ?? (current === i ? t('launch.wait') : '·');
      return '<li class="' + (row?.warn ? 'warn' : current === i ? 'pending' : '') + '"><span>' +
        esc(t(labels[i])) + '</span><b title="' + esc(label) + '">' + esc(label) + '</b></li>';
    }).join('');
    for (const [i,key] of keys.entries()) {
      const segment = el('meter').children[i];
      segment.classList.toggle('on', results.has(key));
      segment.classList.toggle('warn', !!results.get(key)?.warn);
    }
    el('meter').setAttribute('aria-valuenow', String(percent));
    el('percent').textContent = percent + '%';
    el('action').textContent = current < 0 ? t(warn ? 'launch.review' : 'launch.finished') : t(labels[current]);
    el('state').textContent = t(current < 0 ? (warn ? 'launch.note' : 'launch.done') : 'launch.check');
    screen().dataset.warn = String(warn);
  }
  function mark(key, value, warn = false) {
    if (!keys.includes(key)) throw new Error('Unknown startup step ' + key);
    results.set(key, { value, warn });
    draw();
  }
  function begin() {
    el('meter').innerHTML = keys.map(() => '<i></i>').join('');
    el('retry').onclick = () => location.reload();
    draw();
  }
  function system(checks) {
    const get = id => checks.find(c => c.id === id);
    const webview = !!get('webview2')?.ok || !!window.chrome?.webview;
    mark('webview2', webview ? 'OK' : t('launch.unknown'), !webview);
    mark('vcredist', get('vcredist')?.ok ? 'OK' : t('launch.warn'), !get('vcredist')?.ok);
    const tg = get('telegram');
    mark('telegram', tg ? (tg.ok ? t('launch.ready') : t('launch.noTG')) : t('launch.unknown'), !tg || !!tg.detail && !tg.ok);
    summary(checks);
    return checks;
  }
  function profile(checks) {
    const active = state.profiles.find(p => p.id === state.config.active_profile) || state.profiles.find(p => p.enabled);
    el('profile').textContent = active ? active.name + '  /  ' + active.selected_strategy : t('launch.noProfile');
    el('profile').title = el('profile').textContent;
    const ok = active?.health?.state === 'Ready' && active.strategy_ok !== false && !!checks.find(c => c.id === 'zapret')?.ok;
    const engine = [active?.installed_version,active?.engine].filter(Boolean).join(' · ');
    mark('zapret', !active ? t('launch.noProfile') : ok ? engine || 'OK' : t('launch.warn') + (active.engine ? ' · ' + active.engine : ''), !ok);
  }
  function summary(checks) {
    const relevant = checks.filter(c => c.id !== 'telegram' || c.ok || c.detail);
    const n = relevant.filter(c => c.ok).length;
    const btn = document.getElementById('btn-system-report');
    btn.textContent = relevant.length ? t('launch.report', {n,total:relevant.length}) : t('setup.title');
    btn.classList.toggle('review', !relevant.length || n !== relevant.length);
    document.getElementById('btn-elevate').hidden = !!state.appInfo.is_admin;
  }
  async function finish() {
    const node = screen();
    node.setAttribute('aria-busy','false');
    // Keep already-computed results readable. This pause never changes a value.
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await new Promise(resolve => setTimeout(resolve, node.dataset.warn === 'true' ? 1850 : 1250));
      node.classList.add('leaving');
      await new Promise(resolve => setTimeout(resolve, 370));
    }
    node.hidden = true;
    document.getElementById('app').inert = false;
  }
  function fail(err) {
    screen().dataset.error = 'true';
    screen().setAttribute('aria-busy','false');
    el('state').textContent = t('launch.error');
    el('action').textContent += ' · ' + String(err?.message || err);
    el('retry').textContent = t('launch.retry');
    el('retry').hidden = false;
    el('retry').focus();
  }
  return {begin, mark, system, profile, summary, finish, fail, el};
})();

async function componentChecks() {
  const checks = await T.invoke('system_check');
  for (const item of checks) {
    if (item.id === 'webview2' && window.chrome?.webview) item.ok = true;
  }
  return checks;
}

function requestInstall(component, profileId = null, version = null) {
  if (state.maintBusy) return toast(t('install.busy'), 'info');
  const profile = state.profiles.find(p => p.id === profileId);
  const key = component === 'telegram' ? 'install.proxy' : profile ? 'install.update' : 'install.new';
  confirmModal(t(key, {name:profile?.name, version}), () => performInstall(component,profileId,version), false);
}

function installProgress({phase,percent}) {
  if (!state.maintBusy) return;
  const meter = document.getElementById('install-meter');
  if (phase === 'download') meter.value = percent;
  else meter.removeAttribute('value');
  document.getElementById('install-text').textContent = t('install.' + phase, {percent});
}

async function performInstall(component, profileId = null, version = null) {
  if (state.maintBusy) return;
  state.maintBusy = true;
  const notice = document.getElementById('install-notice');
  const dismiss = document.getElementById('install-dismiss');
  const meter = document.getElementById('install-meter');
  const message = document.getElementById('install-text');
  notice.classList.remove('failed');
  notice.hidden = false;
  dismiss.hidden = true;
  meter.hidden = false;
  dismiss.onclick = () => { notice.hidden = true; };
  document.getElementById('install-name').textContent = component === 'zapret' ? 'Zapret' : 'TG WS Proxy';
  document.querySelectorAll('[data-install], #btn-maint-install').forEach(b => b.disabled = true);
  installProgress({phase:'lookup'});
  try {
    const info = await T.invoke('install_component', {component, profileId, version});
    message.textContent = t('install.done', {version:info.version}) + ' ' + info.path;
    if (component === 'telegram') {
      for (const field of ['tg-port','tg-path']) delete document.getElementById(field).dataset.userEdited;
      if (state.page === 'tgproxy') await refreshTg();
      else await show('tgproxy');
    } else {
      await refreshProfiles();
      if (state.page === 'settings') await refreshMaintVersion();
      else if (state.page !== 'dashboard') await show('dashboard');
    }
    await componentChecks().then(Launch.summary).catch(() => {});
  } catch (e) {
    notice.classList.add('failed');
    message.textContent = e?.key === 'profile.duplicate_path' ? t('install.existing') : String(e?.message || e);
  } finally {
    meter.hidden = true;
    dismiss.hidden = false;
    state.maintBusy = false;
    document.querySelectorAll('[data-install], #btn-maint-install').forEach(b => b.disabled = false);
  }
}
