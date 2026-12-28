// Только тестовые данные: команды не доходят до Rust, DNS или служб Windows.
(() => {
  const profile = (id, name, path) => ({ id, name, path, selected_strategy: 'general.bat', health: { state: 'Ready' },
    strategy_ok:true, engine: id.endsWith("1") ? "winws2.exe" : "winws.exe", installed_version: id.endsWith("1") ? "2.0.0" : "1.9.9", strategies_count: 2, status: 'stopped', enabled: true, autostart: false, use_shared_lists: false });
  const q = window.qa = {
    profiles: [profile('aa000001', 'Основной', 'C:\\Zapret\\main'), profile('aa000002', 'Тестовый', 'C:\\Zapret\\test')],
    config: { active_profile: 'aa000001', language: 'ru', theme: 'noir', theme_presets: [], first_run_done: true,
      taskbar: { position: 'top', style: 'full', show_labels: true }, netmon: { poll_interval_ms: 1200 }, bridge: { port: 0 } },
    benchmark: { running:false, progress:null, result:null },
    sites: [{id:'default1', name:'Demo', host:'test.example', port:443}],
    calls: [], errors: [], lists: { 'list-general': ['one.example'], 'list-exclude': ['two.example'] },
  };
  const api = {
    i18n_bundle: () => ({}), get_config: () => structuredClone(q.config), list_profiles: () => structuredClone(q.profiles),
    app_info: () => ({ version: '3.0.0-alpha.6', os: 'Windows', arch:'x86_64', config_path: 'config.json', is_admin: false }),
    system_check: () => ['admin','webview2','vcredist','zapret','telegram'].map(id =>
      ({id,ok:id==='zapret' ? !!q.profiles.length : ['vcredist','webview2'].includes(id)})),
    complete_first_run: () => {q.config.first_run_done = true;},
    update_profile: ({profile}) => Object.assign(q.profiles.find(p=>p.id === profile.id),profile),
    install_component: ({component}) => {
      if (q.installError) throw new Error(q.installError);
      return {version:component === 'telegram' ? '1.12.0' : '2.0.0', path: 'test-directory'};
    },
    start_profile: ({profileId,strategy}) => Object.assign(q.profiles.find(p=>p.id===profileId),{status:'running',selected_strategy:strategy}),
    stop_profile: ({profileId}) => {q.profiles.find(p=>p.id===profileId).status='stopped';},
    list_strategies: () => ['general.bat','general (ALT).bat'].map(file => ({ name: file, file })),
    set_active_profile: ({profileId}) => { q.config.active_profile = profileId; },
    remove_profile: ({profileId}) => { q.profiles = q.profiles.filter(p => p.id !== profileId); if (q.config.active_profile === profileId) q.config.active_profile = q.profiles[0]?.id ?? null; },
    add_profile: ({ name, path }) => { const p = profile('aa000003', name, path); q.profiles.push(p); q.config.active_profile ??= p.id; return p; },
    list_meta: () => ({ use_shared: false, counts: {} }), list_read: ({listId}) => ({ entries: q.lists[listId] || [] }),
    list_replace: ({listId, lines}) => { q.lists[listId] = lines; return { added: lines, duplicates: [], invalid: [] }; }, set_language: ({language}) => { q.config.language = language; },
    netmon_entries: () => [], netmon_summary: () => [], netmon_status: () => ({ running: false }), 
    diag_sites: () => structuredClone(q.sites),
    diag_run: ({kinds}) => q.sites.map(site => ({
      site, outcomes:kinds.map(kind=>({kind,ok:true, latency:{avg_ms:32,min_ms:28,max_ms:36}}))
    })),
    // Sample measurements only. The Windows application never loads this file.
    benchmark_start: ({profileId, strategyFiles}) => {
      const entries = strategyFiles.map(strategy => {
        const alt = strategy === 'general (ALT).bat';
        const stronger = profileId === 'aa000001' ? alt : !alt;
        return {strategy,score:stronger?99:85,success_ratio:stronger?100:83,avg_latency_ms:stronger?74:134,error:null};
      });
      const best = entries.slice().sort((a,b)=>b.score-a.score)[0]?.strategy ?? null;
      q.benchmark = { running:false,
        progress:{profile_id:profileId,phase:'done',index:entries.length,total:entries.length,strategy:entries.at(-1)?.strategy || ''},
        result:{entries,best,cancelled:false,restore_error:null} };
    },
    benchmark_status: () => structuredClone(q.benchmark),
    benchmark_cancel: () => {
      q.benchmark.running=false;
      q.benchmark.result={cancelled:true,best:null,entries:[]};
    },
    logs_snapshot: () => [], bridge_status: () => ({ running: false, port:8765, extension_version:'2.1.1' }), zapret_installed_version: () => null,
    dns_apply: () => {}, dns_status: () => ({ adapters: [], doh: [], admin: false }), roblox_hosts_state: () => false, tgproxy_status: () => ({ running: false, port: 1443 }), tgproxy_logs: () => [],
  };
  window.__TAURI__ = { core: { invoke: async (cmd, args) => {
    q.calls.push([cmd, args]); if (!Object.hasOwn(api, cmd)) throw new Error('Unexpected fixture command: ' + cmd);
    return api[cmd](args);
  } }, dialog: {}, event: { listen: async () => () => {} } };
  addEventListener('error', e => q.errors.push(e.message));
  addEventListener('unhandledrejection', e => q.errors.push(String(e.reason)));
  const info = console.info.bind(console);
  console.info = (...args) => { if (args.includes('[integra] UI ready')) window.qaReady = true; info(...args); };
})();
