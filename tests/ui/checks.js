(() => {
  const $ = s => document.querySelector(s);
  const assert = (value, msg) => { if (!value) throw new Error(msg); };
  const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const press = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  window.checks = {
    async startupReport() {
      assert(qa.calls.filter(c=>c[0]==='system_check').length===1, 'Нужна проверка при повторном запуске');
      assert(!qa.calls.some(c=>['install_component','dns_apply','tgproxy_start'].includes(c[0])), 'Лишняя команда при загрузке');
      assert($('#launch').hidden && !$('#app').inert && $('#launch-percent').textContent==='100%', 'Запуск не завершился');
      assert($('#launch-version').textContent.includes(state.appInfo.version) && $('#launch-log').textContent.includes('winws2.exe'), 'Неверные данные загрузки');
      assert(!$('#btn-elevate').hidden && $('.theme-noir'), 'Нет кнопки повышения прав или темы');
      $('#launch').hidden=false; await frame();
      const bounds = $('.dossier').getBoundingClientRect();
      assert(bounds.top>=0 && bounds.bottom<=innerHeight+1 && bounds.left>=0 && bounds.right<=innerWidth+1, 'Карточка не помещается');
      for (const row of document.querySelectorAll('#launch-log li b')) {
        assert(row.scrollWidth<=row.clientWidth+1, 'Обрезан результат ' + row.textContent);
      }
      $('#launch').hidden=true;
    },
    async installation() {
      const btn = document.querySelector('[data-install="zapret"]');
      btn.click(); await frame();
      assert(!$('#modal-backdrop').hidden && !qa.calls.some(c=>c[0]==='install_component'), 'Скачивание до подтверждения');
      $('#modal-actions button').click(); await frame();
      assert(qa.calls.filter(c=>c[0]==='install_component').length===1 && $('#install-text').textContent.includes('2.0.0'), 'Нет результата установки');
      qa.installError='SHA-256 mismatch'; await performInstall('telegram');
      assert($('#install-notice').classList.contains('failed') && !btn.disabled && !state.maintBusy, 'Не обработан отказ установки');
    },
    async changeWhileRunning() {
      qa.profiles[0].status = 'running'; await refreshProfiles();
      const select = $('[data-act="strategy"]'); select.selectedIndex = 1;
      select.dispatchEvent(new Event('change',{bubbles:true})); await frame();
      assert(!$('#modal-backdrop').hidden && !qa.calls.some(c=>c[0]==='start_profile'), 'Нет подтверждения переключения');
      $('#modal-actions button').click(); await frame();
      assert(qa.calls.some(([cmd,a])=>cmd==='start_profile' && a.strategy==='general (ALT).bat'), 'Стратегия не передана');
    },
    async strategyWinner() {
      await show('diagnostics'); await frame();
      const summary = $('#bench-summary');
      assert(summary.hidden && !$('#btn-bench-start').disabled, 'Ошибка до запуска сравнения');
      $('#btn-bench-start').click(); await frame();
      assert(!summary.hidden && $('#bench-winner').textContent==='general (ALT).bat', 'Не показан победитель');
      assert($('#bench-label').textContent==='Лучшая стратегия' && $('#bench-ratio').textContent==='100%', 'Нет метрик');
      assert($('#bench-results').firstElementChild.classList.contains('best'), 'Победитель не первый');
      const area = summary.getBoundingClientRect();
      assert(area.top>=0 && area.bottom<=innerHeight+1 && summary.scrollWidth<=summary.clientWidth+1, 'Карточка за краем окна');
      const select = $('#bench-profile');
      select.value = 'aa000002'; select.dispatchEvent(new Event('change')); await frame();
      assert(summary.hidden, 'Показан победитель другого профиля');
      select.value = 'aa000001'; select.dispatchEvent(new Event('change')); await frame();
      assert(!summary.hidden, 'Потерян итог предыдущего сравнения');
      $('#bench-selection').open=true;
      const boxes = $('#bench-strategies').querySelectorAll('input');
      boxes[1].click(); $('#btn-bench-start').click(); await frame();
      assert($('#bench-winner').textContent==='general.bat', 'Не обновился результат после изменения выбора');
      assert(!qa.errors.length,'Ошибка сравнения ' + qa.errors.join(' '));
    },
    async dnsReadOnly() {
      await show('dns'); await frame();
      assert(qa.calls.some(c=>c[0]==='dns_status') && !qa.calls.some(c=>['dns_apply','dns_reset'].includes(c[0])), 'Открытие DNS не должно менять настройки');
    },
    async missingEngine() {
      qa.profiles[0].health={state:'NoWinws'}; await refreshProfiles();
      assert($('.profile-problem')?.textContent.includes('журнал защиты'), 'Нет диагностики отсутствующего ядра');
    },
    async nestedDraft() {
      await show('lists'); const opener = $('#btn-lists-replace'); opener.focus(); opener.click(); await frame();
      $('#replace-area').value = 'draft.example'; $('#modal-actions button').focus(); $('#modal-actions button').click(); await frame();
      press(document.activeElement, 'Escape'); await frame();
      assert(!$('#modal-backdrop').hidden && $('#replace-area')?.value === 'draft.example', 'Отмена подтверждения потеряла черновик');
      $('#modal-actions button').click(); await frame(); $('#modal-actions button').click(); await frame();
      assert($('#modal-backdrop').hidden && qa.lists['list-general'][0] === 'draft.example', 'Подтверждённая замена не закрыла редактор или не сохранилась');
      assert(document.activeElement === opener, 'Фокус не вернулся на кнопку редактирования');
    },
    async activeProfile() {
      const id = qa.profiles[1].id;
      document.querySelector(`[data-act="activate"][data-id="${id}"]`).click(); await frame();
      assert($('#bench-profile').value === id && document.querySelector(`[data-act="edit"][data-id="${id}"]`).closest('.profile-card').querySelector('.profile-head .pill'), 'После переключения выбранным остался прежний профиль');
      await show('lists'); assert(qa.calls.filter(([cmd]) => cmd === 'list_read').at(-1)[1].profileId === id, 'Открыты списки другого профиля');
    },
    async emptyLists() {
      await show('lists'); assert($('#lists-table').textContent.includes('one.example'), 'Не загрузились тестовые данные');
      qa.profiles = []; qa.config.active_profile = null; await show('dashboard'); await show('lists');
      assert(!$('#lists-table').textContent.includes('one.example') && $('#btn-lists-replace').disabled && $('#btn-lists-add').disabled, 'После удаления профилей остались записи или активные команды записи');
      assert($('#lists-source-label').textContent === t('lists.no_active_profile'), 'Нет подсказки как выбрать профиль');
    },
    async verticalTabs() {
      state.config.taskbar = { position: 'left', style: 'icons', show_labels: false }; applyTaskbar();
      const current = $('#tab-dashboard'); current.focus(); press(current, 'ArrowDown'); await frame();
      assert($('#tab-apps').getAttribute('aria-selected') === 'true' && document.activeElement.id === 'tab-apps', 'Стрелка вниз не переключила вертикальную вкладку');
      await show('lists'); const label = $('#lists-tabs button span:not(.ico)'); assert(label.getBoundingClientRect().width > 0, 'Режим иконок скрыл названия локальных списков');
      assert($('#tab-lists').getAttribute('aria-label') === t('nav.lists'), 'Вкладка без доступного имени');
    },
    async dashboardOverview() {
      qa.profiles[1].status = 'service'; await show('dashboard');
      assert($('#profiles-total')?.textContent === '2' && $('#profiles-running')?.textContent === '1', 'Сводка профилей не соответствует данным');
      assert($('#profile-current')?.textContent === qa.profiles[0].name, 'Сводка не показывает выбранный профиль');
      qa.profiles = []; qa.config.active_profile = null; await show('dashboard');
      assert($('#profiles-total').textContent === '0' && $('#profiles-running').textContent === '0' && !$('#profiles-grid .profile-card'), 'Пустое состояние показывает старые данные');
    },
    async primaryContrast() {
      function lum(s) { const v = s.match(/[\d.]+/g).slice(0,3).map(c => Number(c)/255).map(c=>c<=.04045 ? c/12.92 : ((c+.055)/1.055)**2.4); return v[0]*.2126+v[1]*.7152+v[2]*.0722; }
      for (const theme of ['noir','dark_accent','dark','light','preset:test']) {
        state.config.theme_presets = [{id:'test', base:'light', colors:{accent:'#163186'}}]; state.config.theme = theme; await applyTheme();
        const s = getComputedStyle($('#btn-add-profile')); const a=lum(s.color), b=lum(s.backgroundColor); const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
        assert(ratio>=4.5, `${theme}: контраст ${ratio.toFixed(2)}:1 меньше 4.5:1`);
      }
    },
    async navigationLayout() {
      for (const pos of ['top','bottom','left','right']) {
        for (const style of ['full','compact','icons']) {
          state.config.taskbar = {position: pos, style, show_labels: true}; applyTaskbar(); await frame();
          const bar = $('#tab-buttons'); const last = bar.lastElementChild; last.focus(); await frame();
          const b = last.getBoundingClientRect(), c = bar.getBoundingClientRect();
          assert(b.right<=c.right+1 && b.bottom<=c.bottom+1 && b.left>=c.left-1 && b.top>=c.top-1, `${pos}/${style}: последняя вкладка недоступна`);
          if (style === 'full' && pos === 'top') for (const l of bar.querySelectorAll('.tab-label')) assert(l.scrollWidth<=l.clientWidth+1, 'Обрезана вкладка ' + l.textContent);
        }
      }
    },
    async pageSmoke() {
      for (const button of document.querySelectorAll('#tab-buttons [role="tab"]')) {
        await show(button.dataset.page); await frame();
        assert(document.querySelectorAll('.page:not([hidden])').length === 1 && !document.getElementById(button.getAttribute('aria-controls')).hidden, 'Неверная активная страница');
        assert($('#content').scrollWidth <= $('#content').clientWidth+1, 'Горизонтальное переполнение: ' + button.dataset.page);
      }
      assert(!qa.errors.length && !document.querySelector('.toast.err'), 'Ошибки при переходах: ' + [...qa.errors, ...Array.from(document.querySelectorAll('.toast.err'),e=>e.textContent)].join('; '));
    },
    async modalFocus() {
      const opener = $('#btn-add-profile'); opener.focus(); opener.click(); await frame();
      assert(document.activeElement.id === 'add-name', 'Нет начального фокуса в диалоге');
      press(document.activeElement, 'Escape'); await frame();
      assert(document.activeElement === opener, 'Escape не вернул фокус на «Добавить профиль»');
    },
  };
})();
