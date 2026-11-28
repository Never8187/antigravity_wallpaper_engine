/**
 * Antigravity Wallpaper Engine — 主界面壁纸渲染与交互运行时（CDP 注入端）。
 *
 * 能力矩阵：
 *   1. 全壁纸类型渲染（WebWallGL 实时场景 / 严格沙箱 Web / 高性能 Video + FPS 上限转码 / Picture + 幻灯片轮播）；
 *   2. 5 级平滑降级链（WebWallGL/Web Live -> 内嵌动画 MP4 -> GPU 抓取帧 / 自定义画面 -> 预览图 -> 纯色主题兜底）；
 *   3. 鼠标视差与交互透传（capture 阶段采样并 postMessage 给跨域 scene-live / web iframe）；
 *   4. 独立音频轨 (`sceneAudio`) + 系统音频频谱 64 段与 Now Playing 桥接；
 *   5. 节电休眠与避让（窗口隐藏 / 失焦 / Browser-Hole 自动暂停并让位）；
 *   6. 自动轮播定时切换 + 切换过场；
 *   7. 完整无残留卸载 `window.__AG_WE_DESTROY__()`。
 */
(function () {
  'use strict';
  if (window.__AG_WE_RUNTIME_INSTALLED__) return;
  window.__AG_WE_RUNTIME_INSTALLED__ = true;

  var LAYER_ID = 'ag-we-wallpaper-layer';
  var NO_TR_ATTRS = {
    translate: 'no',
    'data-no-translate': 'true',
    'data-ag-localization-skip': 'true',
    'data-agy-no-translate': 'true',
    'data-antigravity-zh-skip': '1',
    'data-ag-no-i18n': '',
    'data-ag-owned': '1',
  };

  var rpcSeq = 1;
  var rpcPending = new Map();
  window.__AG_WE_RESOLVE__ = function (id, payload) {
    var entry = rpcPending.get(id);
    if (!entry) return;
    rpcPending.delete(id);
    clearTimeout(entry.timer);
    if (payload && payload.ok) entry.resolve(payload.data);
    else entry.reject(new Error((payload && payload.error) || 'RPC error'));
  };

  function rpcCall(method, params) {
    if (typeof window.__agWeCall !== 'function') {
      return Promise.reject(new Error('CDP binding __agWeCall unavailable'));
    }
    var id = rpcSeq++;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        rpcPending.delete(id);
        reject(new Error('RPC timeout: ' + method));
      }, 15000);
      rpcPending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        window.__agWeCall(JSON.stringify({ id: id, method: method, params: params || {} }));
      } catch (err) {
        clearTimeout(timer);
        rpcPending.delete(id);
        reject(err);
      }
    });
  }

  var state = {
    bootstrap: null,
    inventory: null,
    currentItem: null,
    renderKey: '',
    liveFrame: null,
    videoEl: null,
    audioEl: null,
    activeSlot: null,
    slideTimer: 0,
    rotationTimer: 0,
    liveWatchTimer: 0,
    audioTimer: 0,
    npTimer: 0,
    pausedByPower: false,
    destroyed: false,
  };

  var pointerPending = null;
  var pointerRaf = 0;
  var pointerDownAt = 0;
  var bodyObserver = null;
  var themeObserver = null;

  function markNoTranslate(el) {
    if (!el || !el.setAttribute) return;
    for (var k in NO_TR_ATTRS) el.setAttribute(k, NO_TR_ATTRS[k]);
  }

  function joinBaseUrl(pathOrUrl) {
    if (!pathOrUrl) return '';
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
    var baseUrl = (state.bootstrap && state.bootstrap.baseUrl) || '';
    if (!baseUrl) return pathOrUrl;
    return baseUrl.replace(/\/+$/, '') + (pathOrUrl.startsWith('/') ? pathOrUrl : '/' + pathOrUrl);
  }

  function tokenFromItem(item) {
    if (!item) return '';
    if (item.sceneLiveSrc) return item.sceneLiveSrc;
    if (item.webLiveSrc) return item.webLiveSrc;
    var candidates = [item.media, item.preview, item.frameUrl, item.propsUrl];
    for (var i = 0; i < candidates.length; i++) {
      var u = candidates[i];
      if (!u) continue;
      var seg = String(u).split('?')[0].split('/').pop();
      if (seg) return decodeURIComponent(seg);
    }
    return '';
  }

  function postToLiveFrame(msg) {
    var f = state.liveFrame;
    if (!f || !f.isConnected || !f.contentWindow) return;
    try {
      f.contentWindow.postMessage(Object.assign({ __agWeLive: 1 }, msg), '*');
    } catch {}
  }

  function isPowerSleepNeeded() {
    var s = (state.bootstrap && state.bootstrap.settings) || {};
    var ag = (state.bootstrap && state.bootstrap.agConfig) || {};
    if (ag.enabled === false || ag.wallpaperEnabled === false) return true;
    var hasHole = document.body?.getAttribute('data-has-browser-hole') === 'true'
      || document.body?.getAttribute('data-has-drawer-browser-hole') === 'true';
    if (ag.pauseOnBrowserHole !== false && hasHole) return true;
    if (s.startPaused) return true;
    if (s.pauseOnHidden !== false && document.hidden) return true;
    if (s.pauseOnBlur && !document.hasFocus()) return true;
    return false;
  }

  function syncPowerState() {
    if (state.destroyed) return;
    var shouldPause = isPowerSleepNeeded();
    state.pausedByPower = shouldPause;
    if (state.bootstrap && window.__AG_WE_GLASS__) {
      window.__AG_WE_GLASS__.apply(state.bootstrap);
    }
    if (state.videoEl) {
      if (shouldPause) { try { state.videoEl.pause(); } catch {} }
      else { try { state.videoEl.play().catch(function () {}); } catch {} }
    }
    if (state.audioEl) {
      if (shouldPause) { try { state.audioEl.pause(); } catch {} }
      else { try { state.audioEl.play().catch(function () {}); } catch {} }
    }
    if (state.liveFrame) {
      postToLiveFrame({ op: shouldPause ? 'pause' : 'resume' });
    }
  }

  function ensureLayerRoot() {
    var root = document.getElementById(LAYER_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = LAYER_ID;
      root.className = 'ag-we-layer';
      markNoTranslate(root);
      var scrim = document.createElement('div');
      scrim.className = 'ag-we-scrim';
      markNoTranslate(scrim);
      root.appendChild(scrim);
      if (document.body) {
        document.body.insertBefore(root, document.body.firstChild);
      }
    }
    return root;
  }

  function clearSlotResources(slot) {
    if (!slot) return;
    var videos = slot.querySelectorAll('video');
    for (var i = 0; i < videos.length; i++) {
      try { videos[i].pause(); videos[i].removeAttribute('src'); videos[i].load(); } catch {}
    }
    var frames = slot.querySelectorAll('iframe');
    for (var j = 0; j < frames.length; j++) {
      try { frames[j].src = 'about:blank'; } catch {}
    }
  }

  function mountSlot(newSlot, transitionType) {
    var layer = ensureLayerRoot();
    var oldSlot = state.activeSlot;
    var scrim = layer.querySelector('.ag-we-scrim');
    if (scrim) layer.insertBefore(newSlot, scrim);
    else layer.appendChild(newSlot);
    state.activeSlot = newSlot;

    if (!oldSlot || transitionType !== 'fade') {
      if (oldSlot) {
        clearSlotResources(oldSlot);
        oldSlot.remove();
      }
      return;
    }

    oldSlot.classList.add('is-leaving');
    newSlot.style.opacity = '0';
    requestAnimationFrame(function () {
      newSlot.style.opacity = '1';
      oldSlot.style.opacity = '0';
    });
    setTimeout(function () {
      clearSlotResources(oldSlot);
      if (oldSlot.isConnected) oldSlot.remove();
    }, 480);
  }

  function stopMediaTimers() {
    if (state.slideTimer) { clearInterval(state.slideTimer); state.slideTimer = 0; }
    if (state.liveWatchTimer) { clearTimeout(state.liveWatchTimer); state.liveWatchTimer = 0; }
    if (state.audioEl) {
      try { state.audioEl.pause(); state.audioEl.removeAttribute('src'); state.audioEl.remove(); } catch {}
      state.audioEl = null;
    }
    state.liveFrame = null;
    state.videoEl = null;
  }

  /** 将用户可调节参数（音量 / FPS / 适应模式 / 用户属性）同步到正运行的渲染实例 */
  function syncRuntimeControls() {
    var s = (state.bootstrap && state.bootstrap.settings) || {};
    var vol = s.videoAudioEnabled === false ? 0 : Math.max(0, Math.min(1, Number(s.videoVolume || 0) / 100));
    if (state.videoEl) {
      state.videoEl.volume = vol;
      state.videoEl.muted = vol === 0;
      state.videoEl.playbackRate = Math.max(0.25, Math.min(2, Number(s.playbackRate || 1)));
    }
    if (state.audioEl) {
      state.audioEl.volume = vol;
      state.audioEl.muted = vol === 0;
    }
    if (state.liveFrame) {
      postToLiveFrame({ op: 'setVolume', volume: vol });
      postToLiveFrame({ op: 'setFit', fit: s.objectFit || 'cover' });
      postToLiveFrame({ op: 'setSceneFps', fps: Number(s.sceneLiveFps || 30) });
      var token = tokenFromItem(state.currentItem);
      var itemProps = token && s.userProps && s.userProps[token];
      if (itemProps) postToLiveFrame({ op: 'updateWebProps', props: itemProps });
    }
  }

  function renderStaticOrVideoFallback(slot, item, settings) {
    if (item.sceneVideo) {
      return renderVideoLayer(slot, joinBaseUrl(item.sceneVideo), item, settings);
    }
    var posterUrl = item.frameUrl || item.preview;
    if (posterUrl) {
      var img = document.createElement('img');
      img.className = 'ag-we-media';
      img.alt = '';
      img.src = joinBaseUrl(posterUrl);
      markNoTranslate(img);
      slot.appendChild(img);
    }
    return null;
  }

  function renderVideoLayer(slot, srcUrl, item, settings) {
    var video = document.createElement('video');
    video.className = 'ag-we-media';
    video.autoplay = !state.pausedByPower;
    video.loop = true;
    video.playsInline = true;
    var vol = settings.videoAudioEnabled === false ? 0 : Math.max(0, Math.min(1, Number(settings.videoVolume || 0) / 100));
    video.muted = vol === 0;
    video.volume = vol;
    video.playbackRate = Math.max(0.25, Math.min(2, Number(settings.playbackRate || 1)));
    if (item.preview) video.poster = joinBaseUrl(item.preview);
    video.src = srcUrl;
    markNoTranslate(video);
    slot.appendChild(video);
    state.videoEl = video;

    var token = tokenFromItem(item);
    var fpsCap = Number(settings.fpsCap || 0);
    if (fpsCap > 0 && token && srcUrl.indexOf('/transcoded/') === -1) {
      rpcCall('getMediaInfo', { token: token, fps: fpsCap }).then(function (res) {
        if (state.destroyed || state.videoEl !== video) return;
        if (res && res.transcode && res.transcode.cached) {
          var tUrl = joinBaseUrl('/wallpaper-engine/transcoded/' + encodeURIComponent(token) + '?fps=' + fpsCap);
          if (video.src !== tUrl) video.src = tUrl;
        }
      }).catch(function () {});
    }

    if (!state.pausedByPower) {
      video.play().catch(function () {
        video.muted = true;
        video.play().catch(function () {});
      });
    }
    return video;
  }

  function renderPictureLayer(slot, item, settings) {
    var img = document.createElement('img');
    img.className = 'ag-we-media';
    img.alt = '';
    img.src = joinBaseUrl(item.media || item.preview || '');
    markNoTranslate(img);
    slot.appendChild(img);

    var token = tokenFromItem(item);
    var slideSec = Number(settings.pictureSlideSeconds || 0);
    if (item.slidesUrl && token && slideSec > 0) {
      rpcCall('getSlides', { token: token }).then(function (res) {
        if (state.destroyed || !img.isConnected) return;
        var list = (res && Array.isArray(res.images)) ? res.images : [];
        if (list.length <= 1) return;
        var idx = 0;
        state.slideTimer = setInterval(function () {
          if (state.pausedByPower || !img.isConnected) return;
          idx = (idx + 1) % list.length;
          img.src = joinBaseUrl(list[idx].url);
        }, Math.max(3, slideSec) * 1000);
      }).catch(function () {});
    }
  }

  function renderLiveLayer(slot, item, settings) {
    var baseUrl = (state.bootstrap && state.bootstrap.baseUrl) || '';
    var type = item.type === 'web' ? 'web' : 'scene';
    var src = type === 'web' ? item.webLiveSrc : item.sceneLiveSrc;
    var token = tokenFromItem(item);

    // 1. 立即铺设垫底海报层，避免首帧出来前的纯黑/空白闪烁
    var poster = document.createElement('div');
    poster.className = 'ag-we-poster';
    markNoTranslate(poster);
    var fallbackPoster = item.frameUrl || item.preview;
    if (fallbackPoster) {
      poster.style.backgroundImage = 'url("' + joinBaseUrl(fallbackPoster).replace(/"/g, '%22') + '")';
    }
    slot.appendChild(poster);

    // 2. 构建 Live 渲染 iframe（type=web 时通过 webSandbox=strict 在引擎内部对第三方壁纸套严格沙箱；
    //    外层引擎页本身需要允许 caches / IndexedDB / WebGL2 运行，且因 http 与 Antigravity https 跨协议天然隔离）
    var iframe = document.createElement('iframe');
    iframe.className = 'ag-we-media ag-we-live-iframe';
    iframe.setAttribute('allow', 'autoplay');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    markNoTranslate(iframe);

    var vol = settings.videoAudioEnabled === false ? 0 : Math.max(0, Math.min(1, Number(settings.videoVolume || 0) / 100));
    var mediaBase = type === 'web' ? baseUrl : joinBaseUrl('/wallpaper-engine/scene-files');
    var resolvedSrc = type === 'web' ? joinBaseUrl(src) : String(src || '');
    var qsObj = {
      type: type,
      src: resolvedSrc,
      mediaBase: mediaBase,
      fit: settings.objectFit || 'cover',
      sceneFps: String(settings.sceneLiveFps || 30),
      muted: vol === 0 ? '1' : '0',
      autoq: settings.sceneAutoQuality === false ? '0' : '1',
    };
    if (type === 'web') qsObj.webSandbox = 'strict';
    var qs = new URLSearchParams(qsObj);
    iframe.src = joinBaseUrl('/wallpaper-engine/scene-live/index.html?' + qs.toString());
    slot.appendChild(iframe);
    state.liveFrame = iframe;

    // 3. 场景独立音轨 `<audio>`（若有）
    if (item.sceneAudio) {
      var audio = document.createElement('audio');
      audio.loop = true;
      audio.volume = vol;
      audio.muted = vol === 0;
      audio.src = joinBaseUrl(item.sceneAudio);
      markNoTranslate(audio);
      document.body.appendChild(audio);
      state.audioEl = audio;
      if (!state.pausedByPower && vol > 0) {
        audio.play().catch(function () {});
      }
    }

    // 4. 实时看门狗：若 10 秒内 Live 报错或未加载就绪，自动按降级链回退 MP4 或帧图
    var settled = false;
    var degradeNow = function () {
      if (settled || state.destroyed || state.liveFrame !== iframe) return;
      settled = true;
      try { iframe.src = 'about:blank'; iframe.remove(); } catch {}
      state.liveFrame = null;
      renderStaticOrVideoFallback(slot, item, settings);
      poster.classList.add('is-hidden');
    };

    iframe.__agMarkReady = function () {
      if (settled || state.destroyed || state.liveFrame !== iframe) return;
      settled = true;
      if (state.liveWatchTimer) { clearTimeout(state.liveWatchTimer); state.liveWatchTimer = 0; }
      iframe.classList.add('is-ready');
      poster.classList.add('is-hidden');
      syncPowerState();
      syncRuntimeControls();
    };
    iframe.__agMarkError = degradeNow;

    state.liveWatchTimer = setTimeout(function () {
      if (!settled && iframe.isConnected && !iframe.classList.contains('is-ready')) {
        // 如果连 fallback 都只是图片，仍允许 Live 继续，但只要有 sceneVideo 则主动降级保证流畅画面
        if (item.sceneVideo) degradeNow();
        else {
          iframe.classList.add('is-ready');
          poster.classList.add('is-hidden');
        }
      }
    }, (Number(settings.liveBootDelay || 3) + 8) * 1000);

    // 启动首拍查询用户属性
    if (token) {
      setTimeout(function () { syncRuntimeControls(); }, 600);
    }
  }

  /** 根据选中壁纸和设置渲染/切换主界面背景层 */
  function renderWallpaper(bootstrap, inventory) {
    if (state.destroyed) return;
    var ag = (bootstrap && bootstrap.agConfig) || {};
    var settings = (bootstrap && bootstrap.settings) || {};

    if (ag.enabled === false || ag.wallpaperEnabled === false) {
      stopMediaTimers();
      state.renderKey = '';
      state.currentItem = null;
      if (state.activeSlot) {
        clearSlotResources(state.activeSlot);
        state.activeSlot.remove();
        state.activeSlot = null;
      }
      var existingLayer = document.getElementById(LAYER_ID);
      if (existingLayer) existingLayer.style.display = 'none';
      return;
    }

    var layerEl = ensureLayerRoot();
    layerEl.style.display = '';

    var list = (inventory && Array.isArray(inventory.wallpapers)) ? inventory.wallpapers : [];
    var hidden = new Set(Array.isArray(settings.hiddenIds) ? settings.hiddenIds : []);
    var item = list.find(function (w) { return w.id === settings.id; })
      || list.find(function (w) { return !hidden.has(w.id); })
      || list[0]
      || null;

    if (!item) {
      stopMediaTimers();
      state.renderKey = 'empty';
      state.currentItem = null;
      return;
    }

    state.currentItem = item;
    document.documentElement.style.setProperty('--we-scheme-color', item.schemeColor || 'transparent');

    var wantLive = settings.sceneLive !== false && Boolean((item.sceneLive && item.sceneLiveSrc) || (item.webLive && item.webLiveSrc));
    var newKey = [
      item.id,
      item.type,
      wantLive ? 'live' : 'fallback',
      settings.fpsCap || 0,
      settings.sceneLiveFps || 30,
      item.media || item.sceneLiveSrc || item.webLiveSrc || '',
    ].join('|');

    if (newKey === state.renderKey && state.activeSlot && state.activeSlot.isConnected) {
      syncRuntimeControls();
      syncPowerState();
      return;
    }

    stopMediaTimers();
    state.renderKey = newKey;

    var slot = document.createElement('div');
    slot.className = 'ag-we-layer-slot';
    markNoTranslate(slot);

    if (wantLive) {
      renderLiveLayer(slot, item, settings);
    } else if (item.type === 'video' || (item.media && /\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(item.media))) {
      renderVideoLayer(slot, joinBaseUrl(item.media), item, settings);
    } else if (item.type === 'image' || item.type === 'picture' || item.media) {
      renderPictureLayer(slot, item, settings);
    } else {
      renderStaticOrVideoFallback(slot, item, settings);
    }

    mountSlot(slot, settings.switchTransition || 'fade');
    syncPowerState();
  }

  /** 重新配置自动轮播定时器 */
  function syncRotationTimer() {
    if (state.rotationTimer) { clearInterval(state.rotationTimer); state.rotationTimer = 0; }
    var s = (state.bootstrap && state.bootstrap.settings) || {};
    var ag = (state.bootstrap && state.bootstrap.agConfig) || {};
    if (state.destroyed || ag.enabled === false || ag.wallpaperEnabled === false || !s.rotationEnabled) return;

    var intervalSec = Math.max(5, Number(s.rotationInterval || 30));
    state.rotationTimer = setInterval(function () {
      if (state.destroyed || state.pausedByPower || !state.inventory) return;
      var list = Array.isArray(state.inventory.wallpapers) ? state.inventory.wallpapers : [];
      var hidden = new Set(Array.isArray(s.hiddenIds) ? s.hiddenIds : []);
      var types = new Set(Array.isArray(s.typeFilter) && s.typeFilter.length ? s.typeFilter : ['video', 'web', 'image', 'scene']);
      var candidates = list.filter(function (w) {
        if (hidden.has(w.id)) return false;
        var wt = w.type === 'picture' ? 'image' : w.type;
        return types.has(wt) || types.has(w.type);
      });
      if (candidates.length <= 1) return;
      var curIdx = candidates.findIndex(function (w) { return w.id === state.currentItem?.id; });
      var nextItem = candidates[(curIdx + 1) % candidates.length];
      if (!nextItem) return;
      rpcCall('saveSettings', { id: nextItem.id }).catch(function () {});
    }, intervalSec * 1000);
  }

  /** 启动系统音频频谱 & Now Playing 定时拉取桥 */
  function startMediaBridgeLoops() {
    if (!state.audioTimer) {
      state.audioTimer = setInterval(function () {
        if (state.destroyed || state.pausedByPower || !state.liveFrame) return;
        var s = (state.bootstrap && state.bootstrap.settings) || {};
        if (s.audioSource === 'off') return;
        rpcCall('getAudioSpectrum').then(function (res) {
          if (res && Array.isArray(res.bands)) {
            postToLiveFrame({ op: 'audioData', bands: res.bands });
          }
        }).catch(function () {});
      }, 55);
    }
    if (!state.npTimer) {
      state.npTimer = setInterval(function () {
        if (state.destroyed || state.pausedByPower || !state.liveFrame) return;
        var s = (state.bootstrap && state.bootstrap.settings) || {};
        if (s.mediaIntegration === false) return;
        rpcCall('getNowPlaying').then(function (res) {
          if (res && res.track) {
            postToLiveFrame({ op: 'setMedia', media: res.track });
          }
        }).catch(function () {});
      }, 1500);
    }
  }

  /** 监听来自 `scene-live` iframe 的跨源回执 + 全局鼠标指针视差注入 */
  function flushPointer() {
    pointerRaf = 0;
    if (!pointerPending || !state.liveFrame || state.pausedByPower || state.destroyed) return;
    postToLiveFrame({
      op: 'pushPointer',
      u: pointerPending.u,
      v: pointerPending.v,
      buttons: pointerPending.buttons,
    });
  }

  function samplePointer(e, buttons) {
    if (!state.liveFrame || state.pausedByPower || state.destroyed) return;
    var iw = window.innerWidth || 1;
    var ih = window.innerHeight || 1;
    pointerPending = {
      u: Math.max(0, Math.min(1, e.clientX / iw)),
      v: Math.max(0, Math.min(1, e.clientY / ih)),
      buttons: buttons,
    };
    if (!pointerRaf) pointerRaf = requestAnimationFrame(flushPointer);
  }

  function onMouseMove(e) { samplePointer(e, e.buttons & 1); }
  function onMouseDown(e) { pointerDownAt = Date.now(); samplePointer(e, 1); }
  function onMouseUp(e) {
    if (Date.now() - pointerDownAt < 16) setTimeout(function () { samplePointer(e, 0); }, 20);
    else samplePointer(e, 0);
  }
  function onWheel(e) {
    if (!state.liveFrame || state.pausedByPower || state.destroyed) return;
    postToLiveFrame({ op: 'pushWheel', dx: e.deltaX || 0, dy: e.deltaY || 0, mode: e.deltaMode || 0 });
  }
  function onWindowBlur() {
    postToLiveFrame({ op: 'pointerLeave' });
    syncPowerState();
  }
  function onWindowFocus() {
    syncPowerState();
  }
  function onIframeMessage(e) {
    if (!e || !e.data || e.data.__agWeLive !== 1) return;
    var f = state.liveFrame;
    if (!f || e.source !== f.contentWindow) return;
    if (e.data.op === 'state' && e.data.state) {
      var st = e.data.state;
      var stats = e.data.stats;
      if (st.webError) {
        if (typeof f.__agMarkError === 'function') f.__agMarkError();
      } else if (st.iframeLoaded || (st.type === 'scene' && stats && stats.running)) {
        if (typeof f.__agMarkReady === 'function') f.__agMarkReady();
      }
    }
  }

  function attachGlobalListeners() {
    window.addEventListener('mousemove', onMouseMove, { capture: true, passive: true });
    window.addEventListener('mousedown', onMouseDown, { capture: true, passive: true });
    window.addEventListener('mouseup', onMouseUp, { capture: true, passive: true });
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('blur', onWindowBlur, true);
    window.addEventListener('focus', onWindowFocus, true);
    window.addEventListener('message', onIframeMessage);
    document.addEventListener('visibilitychange', syncPowerState);

    if (document.body && !bodyObserver) {
      bodyObserver = new MutationObserver(function () { syncPowerState(); });
      bodyObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-has-browser-hole', 'data-has-drawer-browser-hole', 'class'],
      });
    }
    if (document.documentElement && !themeObserver) {
      themeObserver = new MutationObserver(function () {
        if (state.bootstrap && window.__AG_WE_GLASS__) {
          window.__AG_WE_GLASS__.apply(state.bootstrap);
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-ag-cs-theme', 'data-ag-cs-palette', 'class'],
      });
    }
  }

  attachGlobalListeners();
  startMediaBridgeLoops();

  /** 接收 Sidecar 主动推送或初始化写入的新状态并实时渲染 */
  window.__AG_WE_APPLY_STATE__ = async function (nextBootstrap) {
    if (state.destroyed || !nextBootstrap) return;
    state.bootstrap = nextBootstrap;
    if (window.__AG_WE_GLASS__) window.__AG_WE_GLASS__.apply(nextBootstrap);
    syncRotationTimer();

    var ag = nextBootstrap.agConfig || {};
    if (ag.enabled === false || ag.wallpaperEnabled === false) {
      renderWallpaper(nextBootstrap, state.inventory);
      return;
    }

    try {
      if (!state.inventory || !Array.isArray(state.inventory.wallpapers)) {
        state.inventory = await rpcCall('getInventory');
      } else {
        // 检查新壁纸 id 是否不在现有清单里（如用户刚上传新文件/导入Bing），不在则刷新清单
        var curId = nextBootstrap.settings?.id;
        if (curId && !state.inventory.wallpapers.some(function (w) { return w.id === curId; })) {
          state.inventory = await rpcCall('getInventory');
        }
      }
      renderWallpaper(nextBootstrap, state.inventory);
    } catch {
      renderWallpaper(nextBootstrap, state.inventory);
    }
  };

  /** 无残留彻底撤除所有 DOM、样式和事件 */
  window.__AG_WE_DESTROY__ = function () {
    if (state.destroyed) return;
    state.destroyed = true;
    stopMediaTimers();
    if (state.rotationTimer) { clearInterval(state.rotationTimer); state.rotationTimer = 0; }
    if (state.audioTimer) { clearInterval(state.audioTimer); state.audioTimer = 0; }
    if (state.npTimer) { clearInterval(state.npTimer); state.npTimer = 0; }
    if (pointerRaf) { cancelAnimationFrame(pointerRaf); pointerRaf = 0; }

    window.removeEventListener('mousemove', onMouseMove, { capture: true });
    window.removeEventListener('mousedown', onMouseDown, { capture: true });
    window.removeEventListener('mouseup', onMouseUp, { capture: true });
    window.removeEventListener('wheel', onWheel, { capture: true });
    window.removeEventListener('blur', onWindowBlur, true);
    window.removeEventListener('focus', onWindowFocus, true);
    window.removeEventListener('message', onIframeMessage);
    document.removeEventListener('visibilitychange', syncPowerState);

    if (bodyObserver) { try { bodyObserver.disconnect(); } catch {} bodyObserver = null; }
    if (themeObserver) { try { themeObserver.disconnect(); } catch {} themeObserver = null; }

    var layer = document.getElementById(LAYER_ID);
    if (layer) {
      clearSlotResources(layer);
      layer.remove();
    }
    if (window.__AG_WE_GLASS__) window.__AG_WE_GLASS__.destroy();
    window.__AG_WE_RUNTIME_INSTALLED__ = false;
  };
})();
