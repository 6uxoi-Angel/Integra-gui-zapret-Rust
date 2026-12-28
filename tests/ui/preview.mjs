// Self-contained visual preview of the production UI. No system or network access.
import { readFileSync, writeFileSync } from 'node:fs';
const ui = new URL('../../crates/app/ui/',import.meta.url);
const read = name=>readFileSync(new URL(name,ui),'utf8');
const embedded = (path,type)=>'data:'+type+';base64,'+readFileSync(new URL(path,ui)).toString('base64');
const script = text=>'<script>\n'+text.replace(/<\/script/gi,'<\\/script')+'\n</script>';
const fixture = readFileSync(new URL('fixture.js',import.meta.url),'utf8');
let html=read('index.html').replace('<title>Integra</title>', `<title>Integra · Демо</title>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"/>
  <link rel="icon" href="data:,"/>`);
html=html.replace(/<link rel="stylesheet" href="([^"]+)" \/>/g,(_,name)=>{
  const css = read(name).replace(/url\('\.\.\/(fonts\/[^']+)'\)/g,(_,path)=>"url('"+embedded(path,'font/ttf')+"')");
  return '<style>\n'+css+'\n</style>';
}).replaceAll('src="icon.png"', 'data-demo-icon');
const footer=`
<style>
  #app { height:calc(100vh - 42px) }
  #launch { bottom:42px }
  #demo-tray { display:flex; gap:14px; align-items:center; justify-content:center; height:42px; padding:0 12px;
    position:fixed; z-index:200; bottom:0; left:0; right:0; background:#0c0c0c; border-top:1px solid #333;
    font:12px IntegraRound,system-ui,sans-serif; color:#bfbfbf }
  #demo-tray b {font-weight:700; letter-spacing:.12em; color:#fff}
  #demo-tray button {font:inherit; border:1px solid #555; color:#eee; border-radius:6px; background:#161616; cursor:pointer; padding:4px 10px}
  #demo-tray button:hover {background:#fff; color:#111}
  #demo-tray button:disabled {opacity:.55}
  @media(max-width:620px){#demo-tray {gap:6px} #demo-tray span{display:none}}
</style>
<aside id="demo-tray"><b>ДЕМО</b><span>Тестовые результаты · без доступа к Windows</span>
<button id="demo-report" disabled>Экран запуска</button><button id="demo-reset">Повторить запуск</button></aside>`;
html=html.replace('<span id="bench-context"></span>', '<span id="bench-context"></span><small class="muted">Демонстрационные данные</small>');
const bootstrap=`
  const demoImage=${JSON.stringify(embedded('icon.png','image/png'))};
  document.querySelectorAll('[data-demo-icon]').forEach(i=>i.src=demoImage);
  const demoInvoke=window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke=async (cmd,args={})=>{
    if(cmd==='set_theme'){qa.config.theme=args.theme;return;}
    if(cmd==='update_settings'){ if(args.patch?.taskbar)qa.config.taskbar=args.patch.taskbar;return structuredClone(qa.config); }
    if(['install_component','start_profile','stop_profile','dns_apply','relaunch_as_admin','open_url'].includes(cmd))
      throw new Error('В демо системные действия и загрузки отключены.');
    try {return await demoInvoke(cmd,args);}
    catch {throw new Error('Это действие доступно в приложении для Windows.');}
    finally {if(qa.calls.length>100)qa.calls.splice(0,50);}
  };
  window.__TAURI__.dialog={open:async()=>null,save:async()=>null};
  document.getElementById('demo-reset').onclick=()=>location.reload();
  const reportBtn=document.getElementById('demo-report'), startupPane=document.getElementById('launch');
  const readyWatch=new MutationObserver(()=>{
    if (startupPane.hidden) {
      reportBtn.disabled=false;
      readyWatch.disconnect();
      // Show a sample report only in the standalone demonstration.
      window.__TAURI__.core.invoke('benchmark_start', {
        profileId: qa.config.active_profile, strategyFiles:['general.bat', 'general (ALT).bat']
      }).then(()=>show('diagnostics'));
    }
  });
  readyWatch.observe(startupPane,{attributes:true,attributeFilter:['hidden']});
  reportBtn.onclick=()=>{
    startupPane.classList.remove('leaving');
    startupPane.hidden=!startupPane.hidden;
    document.getElementById('app').inert=!startupPane.hidden;
    reportBtn.textContent=startupPane.hidden?'Экран запуска':'К приложению';
  };
`;
html=html.replace('<script src="js/i18n-data.js"></script>',()=>footer+script(fixture)+script(bootstrap)+script(read('js/i18n-data.js')));
html=html.replace(/<script src="([^"]+)"><\/script>/g,(_,name)=>{
  let code=read(name).replace("await fetch('analysis-content.html')",()=>`new Response(${JSON.stringify(read('analysis-content.html'))})`);
  if(name==='js/app.js') code=code.replace("localStorage.setItem('integra.theme', base)", "void 0");
  return script(code);
});
html=html.replace('</body>',()=>'<!-- '+read('fonts/OFL.txt').replaceAll('--','—')+' -->\n</body>');
writeFileSync(process.argv[2] || 'Integra-preview.html',html);
