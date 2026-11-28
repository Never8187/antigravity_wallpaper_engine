/**
 * Wallpaper Engine Sidecar Web UI 逻辑（零 Agent Token 开销）。
 *
 * 运行于 Antigravity Aux Pane / Sidebar (`plugin://wallpaper-engine--daemon-<port>/picker`)
 * 或本地浏览器直连访问，负责壁纸库管理、上传、参数微调、液态玻璃预设与状态联动。
 */
(function () {
  'use strict';

  var tokenMeta = document.querySelector('meta[name="ag-we-token"]');
  var SESSION_TOKEN = tokenMeta ? tokenMeta.getAttribute('content') || '' : '';
  var BOOT = window.__AG_WE_SIDECAR__ || {};
  var BASE = BOOT.base || '/wallpaper-engine';

  var state = {
    boot: null,
    agConfig: {},
    settings: {},
    inventory: null,
    presets: [],
    cdp: null,
    showHidden: false,
    previewOpen: false,
    diagPollTimer: 0,
  };

  function showToast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el.__t);
    el.__t = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  async function api(method, path, body, extraHeaders) {
    var headers = Object.assign({}, extraHeaders || {});
    if (SESSION_TOKEN) headers['X-AG-WE-Token'] = SESSION_TOKEN;
    var init = { method: method, headers: headers };
    if (body !== undefined && body !== null) {
      if (body instanceof ArrayBuffer || body instanceof Uint8Array || body instanceof File || body instanceof Blob) {
        init.body = body;
      } else {
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/json; charset=utf-8';
        init.body = JSON.stringify(body);
      }
    }
    var resp = await fetch(path, init);
    var ct = resp.headers.get('content-type') || '';
    var data = ct.includes('json') ? await resp.json() : await resp.text();
    if (!resp.ok) {
      var errText = (data && data.error) || ('HTTP ' + resp.status);
      throw new Error(errText);
    }
    return data;
  }

  function mediaUrl(path) {
    if (!path) return '';
    return path;
  }

  function tokenFromItem(item) {
    if (!item) return '';
    if (item.sceneLiveSrc) return item.sceneLiveSrc;
    if (item.webLiveSrc) return item.webLiveSrc;
    var candidates = [item.propsUrl, item.media, item.preview, item.frameUrl];
    for (var i = 0; i < candidates.length; i++) {
      if (!candidates[i]) continue;
      var seg = String(candidates[i]).split('?')[0].split('/').pop();
      if (seg) return decodeURIComponent(seg);
    }
    return '';
  }

  async function saveSettingsPatch(patch) {
    Object.assign(state.settings, patch);
    try {
      await api('PUT', BASE + '/settings', patch);
    } catch (e) {
      showToast('保存设置失败：' + e.message);
    }
  }

  async function saveAgPatch(patch) {
    Object.assign(state.agConfig, patch);
    try {
      var res = await api('PUT', BASE + '/ag-config', patch);
      if (res && res.agConfig) state.agConfig = res.agConfig;
      renderQuickToggles();
    } catch (e) {
      showToast('保存扩展开关失败：' + e.message);
    }
  }

  function renderQuickToggles() {
    var ag = state.agConfig || {};
    var bAll = document.getElementById('btn-ag-enabled');
    var bWp = document.getElementById('btn-wp-enabled');
    var bGlass = document.getElementById('btn-glass-enabled');
    if (bAll) bAll.setAttribute('aria-pressed', ag.enabled !== false ? 'true' : 'false');
    if (bWp) bWp.setAttribute('aria-pressed', ag.wallpaperEnabled !== false ? 'true' : 'false');
    if (bGlass) bGlass.setAttribute('aria-pressed', ag.glassEnabled !== false ? 'true' : 'false');
  }

  function renderCdpBadge() {
    var badge = document.getElementById('cdp-badge');
    var text = document.getElementById('cdp-badge-text');
    if (!badge || !text) return;
    var cdp = state.cdp || {};
    if (cdp.attachedCount > 0) {
      badge.className = 'badge ok';
      text.textContent = '已联动主窗 (' + cdp.attachedCount + ')';
    } else {
      badge.className = 'badge warn';
      text.textContent = cdp.cdpPort ? '点击附着主窗' : '独立预览模式';
    }
  }

  function currentWallpaperItem() {
    var list = (state.inventory && state.inventory.wallpapers) || [];
    return list.find(function (w) { return w.id === state.settings.id; }) || list[0] || null;
  }

  function renderStandalonePreview() {
    var card = document.getElementById('preview-card');
    var stage = document.getElementById('standalone-preview');
    if (!card || !stage) return;
    if (!state.previewOpen) {
      card.style.display = 'none';
      stage.innerHTML = '';
      return;
    }
    card.style.display = 'flex';
    var item = currentWallpaperItem();
    stage.innerHTML = '';
    if (!item) {
      stage.innerHTML = '<div class="muted" style="padding:20px;">暂无壁纸可预览</div>';
      return;
    }
    if (state.settings.sceneLive !== false && ((item.sceneLive && item.sceneLiveSrc) || (item.webLive && item.webLiveSrc))) {
      var iframe = document.createElement('iframe');
      var type = item.type === 'web' ? 'web' : 'scene';
      var rawSrc = type === 'web' ? item.webLiveSrc : item.sceneLiveSrc;
      var httpBase = /^https?:/i.test(window.location.origin) ? window.location.origin : (BOOT.baseUrl || window.location.origin);
      var resolvedSrc = type === 'web' ? (httpBase + rawSrc) : rawSrc;
      var mediaBase = type === 'web' ? httpBase : (httpBase + BASE + '/scene-files');
      var qsObj = {
        type: type,
        src: resolvedSrc,
        mediaBase: mediaBase,
        fit: state.settings.objectFit || 'cover',
        sceneFps: String(state.settings.sceneLiveFps || 30),
        muted: '1',
      };
      if (type === 'web') qsObj.webSandbox = 'strict';
      var qs = new URLSearchParams(qsObj);
      iframe.src = httpBase + BASE + '/scene-live/index.html?' + qs.toString();
      stage.appendChild(iframe);
      return;
    }
    if (item.type === 'video' || item.sceneVideo) {
      var video = document.createElement('video');
      video.autoplay = true;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      video.src = mediaUrl(item.sceneVideo || item.media);
      stage.appendChild(video);
      return;
    }
    var img = document.createElement('img');
    img.src = mediaUrl(item.media || item.frameUrl || item.preview);
    stage.appendChild(img);
  }

  function renderLibrary() {
    var grid = document.getElementById('wp-grid');
    var countEl = document.getElementById('lib-count');
    if (!grid) return;

    var q = (document.getElementById('search-input')?.value || '').trim().toLowerCase();
    var typeFilter = document.getElementById('type-filter')?.value || 'all';
    var hidden = new Set(Array.isArray(state.settings.hiddenIds) ? state.settings.hiddenIds : []);
    var all = (state.inventory && Array.isArray(state.inventory.wallpapers)) ? state.inventory.wallpapers : [];

    var filtered = all.filter(function (w) {
      var isHidden = hidden.has(w.id);
      if (!state.showHidden && isHidden) return false;
      if (typeFilter !== 'all') {
        var wt = w.type === 'picture' ? 'image' : w.type;
        if (wt !== typeFilter && w.type !== typeFilter) return false;
      }
      if (q) {
        var hay = (String(w.title || '') + ' ' + String(w.id || '')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (countEl) countEl.textContent = filtered.length + ' / ' + all.length + ' 项';
    grid.innerHTML = '';

    filtered.forEach(function (w) {
      var card = document.createElement('div');
      var isActive = w.id === state.settings.id;
      var isHidden = hidden.has(w.id);
      card.className = 'wp-card' + (isActive ? ' active' : '') + (isHidden ? ' hidden-item' : '');

      var wrap = document.createElement('div');
      wrap.className = 'wp-thumb-wrap';
      var img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = w.title || w.id;
      img.src = mediaUrl(w.preview || w.frameUrl || w.media || '');
      wrap.appendChild(img);

      var tag = document.createElement('span');
      tag.className = 'wp-type-tag';
      tag.textContent = String(w.type || 'wp').toUpperCase();
      wrap.appendChild(tag);

      var actions = document.createElement('div');
      actions.className = 'wp-actions';

      var hideBtn = document.createElement('button');
      hideBtn.className = 'wp-act-btn';
      hideBtn.title = isHidden ? '取消隐藏' : '隐藏此壁纸';
      hideBtn.textContent = isHidden ? '显' : '隐';
      hideBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var nextHidden = new Set(Array.isArray(state.settings.hiddenIds) ? state.settings.hiddenIds : []);
        if (nextHidden.has(w.id)) nextHidden.delete(w.id);
        else nextHidden.add(w.id);
        saveSettingsPatch({ hiddenIds: Array.from(nextHidden) }).then(renderLibrary);
      });
      actions.appendChild(hideBtn);

      if (String(w.id).startsWith('up-')) {
        var delBtn = document.createElement('button');
        delBtn.className = 'wp-act-btn';
        delBtn.title = '删除自定义壁纸';
        delBtn.textContent = '删';
        delBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          api('POST', BASE + '/remove', { id: w.id }).then(function () {
            showToast('已删除自定义壁纸');
            return refreshInventory();
          }).catch(function (err) {
            showToast('删除失败：' + err.message);
          });
        });
        actions.appendChild(delBtn);
      }
      wrap.appendChild(actions);

      var title = document.createElement('div');
      title.className = 'wp-title';
      title.textContent = w.title || w.id;
      title.title = w.title || w.id;

      card.appendChild(wrap);
      card.appendChild(title);
      card.addEventListener('click', function () {
        saveSettingsPatch({ id: w.id }).then(function () {
          renderLibrary();
          renderCurrentItemSummary();
          loadCurrentUserProps();
          if (state.previewOpen) renderStandalonePreview();
        });
      });

      grid.appendChild(card);
    });
  }

  function renderCurrentItemSummary() {
    var item = currentWallpaperItem();
    var titleEl = document.getElementById('cur-wp-title');
    var typeEl = document.getElementById('cur-wp-type');
    if (titleEl) titleEl.textContent = item ? (item.title || item.id) : '当前未选择壁纸';
    if (typeEl) typeEl.textContent = item ? (String(item.type).toUpperCase() + ' · ' + item.id) : '-';
  }

  async function loadCurrentUserProps() {
    var container = document.getElementById('user-props-container');
    if (!container) return;
    var item = currentWallpaperItem();
    var token = tokenFromItem(item);
    if (!item || !token || !item.propsUrl) {
      container.innerHTML = '<div class="muted">当前壁纸未声明自定义用户属性</div>';
      return;
    }
    try {
      var res = await api('GET', BASE + '/props/' + encodeURIComponent(token));
      var props = (res && Array.isArray(res.props)) ? res.props : [];
      if (!props.length) {
        container.innerHTML = '<div class="muted">当前壁纸无 project.json 可调属性</div>';
        return;
      }
      container.innerHTML = '';
      var userPropsMap = Object.assign({}, state.settings.userProps || {});
      var currentMap = Object.assign({}, userPropsMap[token] || {});

      props.forEach(function (def) {
        var row = document.createElement('div');
        row.className = 'switch-row';
        var label = document.createElement('span');
        label.textContent = def.text || def.key;
        row.appendChild(label);

        var curVal = def.key in currentMap ? currentMap[def.key] : def.value;
        var updateProp = function (nextVal) {
          currentMap[def.key] = nextVal;
          userPropsMap[token] = currentMap;
          saveSettingsPatch({ userProps: userPropsMap });
        };

        if (def.ptype === 'bool') {
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(curVal);
          cb.addEventListener('change', function () { updateProp(cb.checked); });
          row.appendChild(cb);
        } else if (def.ptype === 'slider') {
          var wrap = document.createElement('div');
          wrap.className = 'row';
          var rng = document.createElement('input');
          rng.type = 'range';
          rng.min = String(def.min ?? 0);
          rng.max = String(def.max ?? 100);
          rng.step = String(def.step ?? 1);
          rng.value = String(curVal ?? def.min ?? 0);
          var span = document.createElement('span');
          span.className = 'val-tag';
          span.textContent = String(rng.value);
          rng.addEventListener('input', function () { span.textContent = rng.value; });
          rng.addEventListener('change', function () { updateProp(Number(rng.value)); });
          wrap.appendChild(rng);
          wrap.appendChild(span);
          row.appendChild(wrap);
        } else if (def.ptype === 'color') {
          var clr = document.createElement('input');
          clr.type = 'color';
          clr.value = typeof curVal === 'string' && curVal.startsWith('#') ? curVal : '#ffffff';
          clr.addEventListener('change', function () { updateProp(clr.value); });
          row.appendChild(clr);
        } else if (def.ptype === 'combo' && Array.isArray(def.options)) {
          var sel = document.createElement('select');
          def.options.forEach(function (opt) {
            var o = document.createElement('option');
            o.value = String(opt.value);
            o.textContent = String(opt.label || opt.value);
            if (String(curVal) === o.value) o.selected = true;
            sel.appendChild(o);
          });
          sel.addEventListener('change', function () { updateProp(sel.value); });
          row.appendChild(sel);
        } else {
          var txt = document.createElement('input');
          txt.type = 'text';
          txt.value = curVal != null ? String(curVal) : '';
          txt.addEventListener('change', function () { updateProp(txt.value); });
          row.appendChild(txt);
        }
        container.appendChild(row);
      });
    } catch {
      container.innerHTML = '<div class="muted">无法读取当前壁纸属性</div>';
    }
  }

  function renderPresets() {
    var box = document.getElementById('preset-chips');
    if (!box) return;
    box.innerHTML = '';
    (state.presets || []).forEach(function (p) {
      var chip = document.createElement('div');
      chip.className = 'preset-chip';
      var nameSpan = document.createElement('span');
      nameSpan.textContent = p.name || p.id;
      chip.appendChild(nameSpan);

      chip.addEventListener('click', function () {
        api('GET', BASE + '/glass-presets/' + encodeURIComponent(p.id)).then(function (res) {
          if (res && res.preset && res.preset.values) {
            return saveSettingsPatch(res.preset.values).then(function () {
              syncControlsFromState();
              showToast('已套用预设：' + (p.name || p.id));
            });
          }
        }).catch(function (err) {
          showToast('套用预设失败：' + err.message);
        });
      });

      if (p.origin !== 'builtin') {
        var del = document.createElement('span');
        del.className = 'preset-del';
        del.textContent = '×';
        del.title = '删除自定义预设';
        del.addEventListener('click', function (ev) {
          ev.stopPropagation();
          api('DELETE', BASE + '/glass-presets/' + encodeURIComponent(p.id)).then(function () {
            showToast('已删除预设');
            return reloadBootstrap();
          }).catch(function (err) { showToast('删除失败：' + err.message); });
        });
        chip.appendChild(del);
      }

      box.appendChild(chip);
    });
  }

  function syncControlsFromState() {
    var s = state.settings || {};
    var ag = state.agConfig || {};
    renderQuickToggles();
    renderCdpBadge();
    renderCurrentItemSummary();
    renderPresets();

    var setVal = function (id, val) { var el = document.getElementById(id); if (el) el.value = String(val); };
    var setChk = function (id, val) { var el = document.getElementById(id); if (el) el.checked = Boolean(val); };
    var setTxt = function (id, val) { var el = document.getElementById(id); if (el) el.textContent = String(val); };

    setVal('sel-object-fit', s.objectFit || 'cover');
    setChk('chk-flip', s.flip);
    setVal('sel-scene-fps', s.sceneLiveFps || 30);
    setVal('sel-fps-cap', s.fpsCap || 0);
    setChk('chk-scene-live', s.sceneLive !== false);
    setChk('chk-pause-hidden', s.pauseOnHidden !== false);
    setChk('chk-pause-blur', Boolean(s.pauseOnBlur));

    var scrimPct = Math.round(Number(s.scrim ?? 0.25) * 100);
    setVal('rng-scrim', scrimPct);
    setTxt('val-scrim', scrimPct + '%');

    var wpOpacity = Number(s.wallpaperOpacity ?? 0);
    setVal('rng-wp-opacity', wpOpacity);
    setTxt('val-wp-opacity', wpOpacity + '%');

    var wpBlur = Number(s.wallpaperBlur ?? 0);
    setVal('rng-wp-blur', wpBlur);
    setTxt('val-wp-blur', wpBlur + 'px');

    var bri = Number(s.backgroundBrightness ?? 100);
    var sat = Number(s.backgroundSaturate ?? 100);
    setVal('rng-brightness', bri);
    setVal('rng-saturate', sat);
    setTxt('val-brightness', bri + '% / ' + sat + '%');

    var vol = Number(s.videoVolume ?? 0);
    setVal('rng-volume', vol);
    setTxt('val-volume', vol + '%');

    setChk('chk-g-sidebar', ag.glassTargetSidebar !== false);
    setChk('chk-g-aux', ag.glassTargetAux !== false);
    setChk('chk-g-chat', ag.glassTargetChat !== false);
    setChk('chk-g-composer', ag.glassTargetComposer !== false);
    setChk('chk-g-dialogs', ag.glassTargetDialogs !== false);
    setChk('chk-hole-pause', ag.pauseOnBrowserHole !== false);

    setVal('rng-glass-alpha', Number(s.glassAlpha ?? 20));
    setTxt('val-glass-alpha', Number(s.glassAlpha ?? 20) + '%');
    setVal('rng-blur', Number(s.blur ?? 16));
    setTxt('val-blur', Number(s.blur ?? 16) + 'px');
    var borderPct = Math.round(Number(s.border ?? 0.35) * 100);
    setVal('rng-border', borderPct);
    setTxt('val-border', borderPct + '%');
    setVal('rng-sheen', Number(s.glassSheenStrength ?? 100));
    setTxt('val-sheen', Number(s.glassSheenStrength ?? 100) + '%');
    setVal('rng-fidelity', Number(s.glassFidelity ?? 100));
    setTxt('val-fidelity', Number(s.glassFidelity ?? 100) + '%');

    var gc = s.glassColor && typeof s.glassColor === 'object'
      ? s.glassColor
      : { light: String(s.glassColor || '#ffffff'), dark: String(s.glassColor || '#ffffff') };
    setVal('clr-glass-light', gc.light || '#ffffff');
    setVal('clr-glass-dark', gc.dark || '#ffffff');

    setChk('chk-rotation-enabled', Boolean(s.rotationEnabled));
    setVal('num-rotation-sec', Number(s.rotationInterval ?? 30));
    setVal('num-slide-sec', Number(s.pictureSlideSeconds ?? 0));
    setVal('sel-transition', s.switchTransition || 'fade');
  }

  function initSpectrumBars() {
    var box = document.getElementById('spectrum-bars');
    if (!box) return;
    box.innerHTML = '';
    for (var i = 0; i < 32; i++) {
      var bar = document.createElement('div');
      bar.className = 'spectrum-bar';
      bar.style.height = '2px';
      box.appendChild(bar);
    }
  }

  async function pollLiveMediaMeters() {
    if (document.hidden) return;
    var activeTab = document.querySelector('.tab-btn.active')?.getAttribute('data-tab');
    if (activeTab !== 'props') return;
    try {
      var [spec, np, st] = await Promise.all([
        api('GET', BASE + '/audio-spectrum').catch(function () { return null; }),
        api('GET', BASE + '/now-playing').catch(function () { return null; }),
        api('GET', BASE + '/media-status').catch(function () { return null; }),
      ]);
      var bars = document.querySelectorAll('#spectrum-bars .spectrum-bar');
      if (spec && Array.isArray(spec.bands) && bars.length) {
        for (var i = 0; i < bars.length; i++) {
          var v = Number(spec.bands[i * 2] || 0);
          bars[i].style.height = Math.max(2, Math.round((v / 255) * 24)) + 'px';
        }
      }
      var npEl = document.getElementById('np-track');
      if (npEl) {
        if (np && np.track && np.track.title) {
          npEl.textContent = np.track.title + (np.track.artist ? ' — ' + np.track.artist : '');
        } else {
          npEl.textContent = '暂无系统媒体播放';
        }
      }
      var stEl = document.getElementById('media-status-label');
      if (stEl && st) {
        stEl.textContent = st.ready ? '后端就绪' : (st.status || '等待启用');
      }
    } catch {}
  }

  async function refreshDiag() {
    var box = document.getElementById('diag-info');
    if (!box) return;
    try {
      var cdpRes = await api('GET', BASE + '/cdp-status');
      state.cdp = cdpRes.cdp;
      renderCdpBadge();
      var inv = state.inventory || {};
      box.textContent = [
        '数据目录: ' + (state.boot?.dataDir || '-'),
        'WE 安装目录: ' + (inv.installDir || '未检测到'),
        '自定义上传目录: ' + (inv.uploadDir || '-'),
        '转码/帧缓存目录: ' + (inv.cacheDir || '-'),
        '壁纸总计: ' + (inv.total || 0),
        'CDP 调试端口: ' + (state.cdp?.cdpPort || '未连接'),
        '已注入 Antigravity 窗口数: ' + (state.cdp?.attachedCount || 0),
        '状态说明: ' + (state.cdp?.lastError || '运行正常（不修改 obsidian-prism 本体，零 Agent Token 开销）'),
      ].join('\n');
    } catch (e) {
      box.textContent = '读取诊断失败：' + e.message;
    }
  }

  async function refreshInventory() {
    state.inventory = await api('GET', BASE + '/inventory');
    renderLibrary();
    renderCurrentItemSummary();
    await loadCurrentUserProps();
    if (state.previewOpen) renderStandalonePreview();
  }

  async function reloadBootstrap() {
    var data = await api('GET', BASE + '/session-info');
    state.boot = data;
    state.agConfig = data.agConfig || {};
    state.settings = data.settings || {};
    state.presets = data.presets || [];
    state.cdp = data.cdp || null;
    syncControlsFromState();
  }

  function bindEvents() {
    // 顶部 Tab 切换
    document.getElementById('nav-tabs')?.addEventListener('click', function (ev) {
      var btn = ev.target.closest('.tab-btn');
      if (!btn) return;
      var tab = btn.getAttribute('data-tab');
      document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
      document.querySelectorAll('.panel-section').forEach(function (p) { p.classList.remove('active'); });
      btn.classList.add('active');
      document.getElementById('tab-' + tab)?.classList.add('active');
      if (tab === 'diag') refreshDiag();
    });

    document.getElementById('cdp-badge')?.addEventListener('click', function () {
      api('POST', BASE + '/cdp-rescan').then(function (res) {
        state.cdp = res.cdp;
        renderCdpBadge();
        showToast(res.cdp?.attachedCount > 0 ? '主窗口已联动' : '未检测到调试窗口，保持独立预览');
      }).catch(function () {});
    });

    document.getElementById('btn-ag-enabled')?.addEventListener('click', function () {
      saveAgPatch({ enabled: state.agConfig.enabled === false });
    });
    document.getElementById('btn-wp-enabled')?.addEventListener('click', function () {
      saveAgPatch({ wallpaperEnabled: state.agConfig.wallpaperEnabled === false });
    });
    document.getElementById('btn-glass-enabled')?.addEventListener('click', function () {
      saveAgPatch({ glassEnabled: state.agConfig.glassEnabled === false });
    });

    document.getElementById('search-input')?.addEventListener('input', renderLibrary);
    document.getElementById('type-filter')?.addEventListener('change', renderLibrary);
    document.getElementById('chk-show-hidden')?.addEventListener('change', function (ev) {
      state.showHidden = ev.target.checked;
      renderLibrary();
    });
    document.getElementById('btn-refresh-lib')?.addEventListener('click', function () {
      refreshInventory().then(function () { showToast('已刷新壁纸库'); });
    });

    document.getElementById('btn-pick-file')?.addEventListener('click', function () {
      api('POST', BASE + '/pick-file').then(function (res) {
        if (res.canceled) return;
        if (!res.ok) { showToast(res.error || '导入失败'); return; }
        showToast('导入成功');
        return refreshInventory();
      }).catch(function (err) { showToast('导入失败：' + err.message); });
    });

    document.getElementById('file-upload-input')?.addEventListener('change', function (ev) {
      var file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      var title = file.name.replace(/\.[^.]+$/, '').slice(0, 80);
      api('POST', BASE + '/upload?title=' + encodeURIComponent(title), file, {
        'Content-Type': file.type || 'application/octet-stream',
      }).then(function () {
        showToast('上传成功：' + title);
        return refreshInventory();
      }).catch(function (err) { showToast('上传失败：' + err.message); });
    });

    document.getElementById('btn-bing-daily')?.addEventListener('click', function () {
      api('POST', BASE + '/url-import', { action: 'add', kind: 'bing' }).then(function () {
        showToast('已导入 Bing 每日一图');
        return refreshInventory();
      }).catch(function (err) { showToast('导入 Bing 失败：' + err.message); });
    });

    document.getElementById('btn-url-import')?.addEventListener('click', function () {
      var inp = document.getElementById('url-import-input');
      var url = (inp?.value || '').trim();
      if (!url) return;
      api('POST', BASE + '/url-import', { action: 'add', kind: 'url', url: url }).then(function () {
        inp.value = '';
        showToast('URL 壁纸导入成功');
        return refreshInventory();
      }).catch(function (err) { showToast('导入失败：' + err.message); });
    });

    document.getElementById('btn-open-preview')?.addEventListener('click', function () {
      state.previewOpen = true;
      renderStandalonePreview();
      document.querySelector('.tab-btn[data-tab="library"]')?.click();
    });
    document.getElementById('btn-toggle-preview')?.addEventListener('click', function () {
      state.previewOpen = false;
      renderStandalonePreview();
    });
    document.getElementById('btn-pause-toggle')?.addEventListener('click', function () {
      saveSettingsPatch({ startPaused: !state.settings.startPaused }).then(syncControlsFromState);
    });

    // 属性与播放设置监听
    var bindRange = function (id, labelId, suffix, onCommit) {
      var rng = document.getElementById(id);
      var lbl = document.getElementById(labelId);
      if (!rng) return;
      rng.addEventListener('input', function () {
        if (lbl) lbl.textContent = rng.value + suffix;
      });
      rng.addEventListener('change', function () {
        onCommit(Number(rng.value));
      });
    };
    bindRange('rng-scrim', 'val-scrim', '%', function (v) { saveSettingsPatch({ scrim: v / 100 }); });
    bindRange('rng-wp-opacity', 'val-wp-opacity', '%', function (v) { saveSettingsPatch({ wallpaperOpacity: v }); });
    bindRange('rng-wp-blur', 'val-wp-blur', 'px', function (v) { saveSettingsPatch({ wallpaperBlur: v }); });
    bindRange('rng-volume', 'val-volume', '%', function (v) {
      saveSettingsPatch({ videoVolume: v, videoAudioEnabled: v > 0 });
    });

    var briRng = document.getElementById('rng-brightness');
    var satRng = document.getElementById('rng-saturate');
    var syncFilterLbl = function () {
      var lbl = document.getElementById('val-brightness');
      if (lbl && briRng && satRng) lbl.textContent = briRng.value + '% / ' + satRng.value + '%';
    };
    briRng?.addEventListener('input', syncFilterLbl);
    satRng?.addEventListener('input', syncFilterLbl);
    briRng?.addEventListener('change', function () { saveSettingsPatch({ backgroundBrightness: Number(briRng.value) }); });
    satRng?.addEventListener('change', function () { saveSettingsPatch({ backgroundSaturate: Number(satRng.value) }); });

    document.getElementById('sel-object-fit')?.addEventListener('change', function (e) { saveSettingsPatch({ objectFit: e.target.value }); });
    document.getElementById('chk-flip')?.addEventListener('change', function (e) { saveSettingsPatch({ flip: e.target.checked }); });
    document.getElementById('sel-scene-fps')?.addEventListener('change', function (e) { saveSettingsPatch({ sceneLiveFps: Number(e.target.value) }); });
    document.getElementById('sel-fps-cap')?.addEventListener('change', function (e) { saveSettingsPatch({ fpsCap: Number(e.target.value) }); });
    document.getElementById('chk-scene-live')?.addEventListener('change', function (e) { saveSettingsPatch({ sceneLive: e.target.checked }); });
    document.getElementById('chk-pause-hidden')?.addEventListener('change', function (e) { saveSettingsPatch({ pauseOnHidden: e.target.checked }); });
    document.getElementById('chk-pause-blur')?.addEventListener('change', function (e) { saveSettingsPatch({ pauseOnBlur: e.target.checked }); });

    document.getElementById('btn-reset-props')?.addEventListener('click', function () {
      var item = currentWallpaperItem();
      var token = tokenFromItem(item);
      if (!token) return;
      var nextProps = Object.assign({}, state.settings.userProps || {});
      delete nextProps[token];
      saveSettingsPatch({ userProps: nextProps }).then(loadCurrentUserProps);
    });

    document.querySelectorAll('[data-media-cmd]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var cmd = btn.getAttribute('data-media-cmd');
        api('POST', BASE + '/media-control', { command: cmd }).catch(function (err) {
          showToast('媒体控制不可用：' + err.message);
        });
      });
    });

    // 液态玻璃独立目标控制
    document.getElementById('chk-g-sidebar')?.addEventListener('change', function (e) { saveAgPatch({ glassTargetSidebar: e.target.checked }); });
    document.getElementById('chk-g-aux')?.addEventListener('change', function (e) { saveAgPatch({ glassTargetAux: e.target.checked }); });
    document.getElementById('chk-g-chat')?.addEventListener('change', function (e) { saveAgPatch({ glassTargetChat: e.target.checked }); });
    document.getElementById('chk-g-composer')?.addEventListener('change', function (e) { saveAgPatch({ glassTargetComposer: e.target.checked }); });
    document.getElementById('chk-g-dialogs')?.addEventListener('change', function (e) { saveAgPatch({ glassTargetDialogs: e.target.checked }); });
    document.getElementById('chk-hole-pause')?.addEventListener('change', function (e) { saveAgPatch({ pauseOnBrowserHole: e.target.checked }); });

    bindRange('rng-glass-alpha', 'val-glass-alpha', '%', function (v) { saveSettingsPatch({ glassAlpha: v }); });
    bindRange('rng-blur', 'val-blur', 'px', function (v) { saveSettingsPatch({ blur: v }); });
    bindRange('rng-border', 'val-border', '%', function (v) { saveSettingsPatch({ border: v / 100 }); });
    bindRange('rng-sheen', 'val-sheen', '%', function (v) { saveSettingsPatch({ glassSheenStrength: v }); });
    bindRange('rng-fidelity', 'val-fidelity', '%', function (v) { saveSettingsPatch({ glassFidelity: v, chatGlassFidelity: v }); });

    var saveColors = function () {
      var light = document.getElementById('clr-glass-light')?.value || '#ffffff';
      var dark = document.getElementById('clr-glass-dark')?.value || '#ffffff';
      saveSettingsPatch({ glassColor: { light: light, dark: dark }, glassDarkSeparate: light !== dark });
    };
    document.getElementById('clr-glass-light')?.addEventListener('change', saveColors);
    document.getElementById('clr-glass-dark')?.addEventListener('change', saveColors);

    document.getElementById('btn-save-preset')?.addEventListener('click', function () {
      var inp = document.getElementById('new-preset-name');
      var name = (inp?.value || '').trim();
      if (!name) return;
      api('POST', BASE + '/glass-presets', { name: name, values: state.settings }).then(function () {
        inp.value = '';
        showToast('预设已保存');
        return reloadBootstrap();
      }).catch(function (err) { showToast('保存预设失败：' + err.message); });
    });

    document.getElementById('btn-export-preset')?.addEventListener('click', function () {
      api('GET', BASE + '/glass-presets').then(function (data) {
        var blob = new Blob([JSON.stringify({ values: state.settings, exportedAt: Date.now(), presets: data.presets || [] }, null, 2)], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'ag-wallpaper-engine-preset.json';
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
      });
    });

    document.getElementById('import-preset-input')?.addEventListener('change', function (ev) {
      var file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      file.text().then(function (txt) {
        var obj = JSON.parse(txt);
        var vals = obj.values || (obj.preset && obj.preset.values) || obj;
        return saveSettingsPatch(vals).then(function () {
          syncControlsFromState();
          showToast('已导入预设配置');
        });
      }).catch(function () { showToast('预设 JSON 格式无效'); });
    });

    document.getElementById('chk-rotation-enabled')?.addEventListener('change', function (e) { saveSettingsPatch({ rotationEnabled: e.target.checked }); });
    document.getElementById('num-rotation-sec')?.addEventListener('change', function (e) { saveSettingsPatch({ rotationInterval: Math.max(5, Number(e.target.value || 30)) }); });
    document.getElementById('num-slide-sec')?.addEventListener('change', function (e) { saveSettingsPatch({ pictureSlideSeconds: Math.max(0, Number(e.target.value || 0)) }); });
    document.getElementById('sel-transition')?.addEventListener('change', function (e) { saveSettingsPatch({ switchTransition: e.target.value }); });
    document.getElementById('btn-refresh-diag')?.addEventListener('click', refreshDiag);
  }

  async function init() {
    initSpectrumBars();
    bindEvents();
    try {
      await reloadBootstrap();
      await refreshInventory();
      setInterval(pollLiveMediaMeters, 150);
    } catch (err) {
      showToast('初始化失败：' + err.message);
    }
  }

  init();
})();
