/**
 * HostBridge：把上游 MIT 版 `dsh-wallpaper-engine` 核心（壁纸扫描、媒体流、ffmpeg 转码、
 * WebWallGL 场景引擎、上传/Bing URL 导入、预设、设置、系统音频/NowPlaying 桥）完整接入
 * Antigravity Sidecar 守护进程，并提供 Antigravity 混合双模扩展配置与状态广播。
 *
 * 注意：必须最先导入 `./paths.mjs` 以确保 `DSH_WE_DATA_DIR` 在上游模块加载前就绪。
 */
import './paths.mjs';
import { AG_CONFIG_PATH, DATA_DIR } from './paths.mjs';
import { WE_BASE, createCordisShim } from './web-server-shim.mjs';

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 动态或静态 import 上游模块（`./paths.mjs` 已在顶部最先求值）
import {
  BASE as UPSTREAM_BASE,
  PLUGIN_NAME,
  cacheKeyFor,
  componentProbe as bootComponentProbe,
  handOffTeardown,
  hostKernel,
  repoSlugFromPkg,
  runComponent,
  tolerantWebServer,
} from '../vendor/dsh-we/lib/host-boot.js';
import { CONTROL_JSON_MAX_BYTES, bodyReader } from '../vendor/dsh-we/lib/http-body.js';
import { sendJson } from '../vendor/dsh-we/lib/json-response.js';
import { createLog } from '../vendor/dsh-we/lib/log.js';
import { extOf } from '../vendor/dsh-we/lib/fs-paths.js';
import { payloadProgress } from '../vendor/dsh-we/lib/serve.js';
import { DEFAULTS as UPSTREAM_DEFAULTS, sanitizeFromSchema } from '../vendor/dsh-we/lib/settings-schema.js';
import { createHostSession } from '../vendor/dsh-we/lib/kernel/host-session.js';
import { pluginDataDir } from '../vendor/dsh-we/lib/kernel/data-dir.js';
import { provideSubpackageHost, subpackageKeys, httpView } from '../vendor/dsh-we/lib/subpackage-boot.js';
import { registerDiagRoutes } from '../vendor/dsh-we/lib/routes/diag.js';
import { registerGlassPresetsRoutes } from '../vendor/dsh-we/lib/routes/presets.js';
import { registerSettingsRoutes } from '../vendor/dsh-we/lib/routes/settings.js';
import { registerCacheDirRoutes } from '../vendor/dsh-we/lib/routes/cache-dir.js';
import { applyImpl as applyMediaBridgeImpl } from '../vendor/dsh-we/packages/media-bridge/lib/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const UI_DIR = join(__dirname, '..', 'ui');
const CLIENT_DIR = join(__dirname, '..', 'client');

/** Antigravity 混合双模专属开关与体验设置默认值 */
export const AG_CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  wallpaperEnabled: true,
  glassEnabled: true,
  glassTargetSidebar: true,
  glassTargetAux: true,
  glassTargetChat: true,
  glassTargetComposer: true,
  glassTargetDialogs: true,
  pauseOnBrowserHole: true,
  rotationSeed: 1,
});

/** 过滤并标准化 Antigravity 专属设置 */
export function sanitizeAgConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...AG_CONFIG_DEFAULTS };
  for (const key of Object.keys(AG_CONFIG_DEFAULTS)) {
    if (typeof AG_CONFIG_DEFAULTS[key] === 'boolean' && key in src) {
      out[key] = Boolean(src[key]);
    } else if (typeof AG_CONFIG_DEFAULTS[key] === 'number' && key in src) {
      const n = Number(src[key]);
      if (Number.isFinite(n)) out[key] = n;
    }
  }
  return out;
}

/** 从磁盘读取 `ag-config.json`（缺失则返回默认值） */
export function readAgConfig() {
  try {
    if (!existsSync(AG_CONFIG_PATH)) return { ...AG_CONFIG_DEFAULTS };
    const parsed = JSON.parse(readFileSync(AG_CONFIG_PATH, 'utf8'));
    return sanitizeAgConfig(parsed);
  } catch {
    return { ...AG_CONFIG_DEFAULTS };
  }
}

/** 原子写入并合并 `ag-config.json` */
export function writeAgConfig(patch) {
  const merged = sanitizeAgConfig({ ...readAgConfig(), ...(patch && typeof patch === 'object' ? patch : {}) });
  mkdirSync(dirname(AG_CONFIG_PATH), { recursive: true });
  const tmp = `${AG_CONFIG_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
  renameSync(tmp, AG_CONFIG_PATH);
  return merged;
}

/**
 * 构建并启动完整的 Wallpaper Engine HostBridge 实例。
 *
 * @param {object} [options]
 * @param {boolean} [options.requireSessionToken] 是否强制要求 HTTP 写请求带会话令牌（默认 true）
 * @param {(tag: string, level: string, args: unknown[]) => void} [options.onLog]
 */
export async function createHostBridge(options = {}) {
  const base = UPSTREAM_BASE || WE_BASE;
  const sessionToken = options.requireSessionToken === false ? '' : randomBytes(24).toString('hex');
  const shim = createCordisShim({ sessionToken, onLog: options.onLog });
  const { ctx } = shim;

  const listeners = new Set();
  const emitChange = (reason, detail = {}) => {
    for (const fn of listeners) {
      try { fn({ reason, detail, ts: Date.now() }); } catch { /* ignore */ }
    }
  };

  let session = null;
  let applyView = null;

  // 先挂载跨包宿主服务（`apply` 走惰性 getter，符合上游顺序契约）
  provideSubpackageHost(ctx, { applyView: () => applyView });

  // 启动内核主会话（扫盘索引、token 表、流发送、转码与清理生命周期）
  session = createHostSession(hostKernel, { base, ctx });
  ctx.effect(() => {
    try { session.dispose(); } catch { /* ignore */ }
  });

  const mediaOriginApi = session.mediaOriginApi;
  const componentsProbe = () => bootComponentProbe(['media-bridge'], ['media-bridge']);

  const mediaOriginInfo = typeof mediaOriginApi?.info === 'function'
    ? () => mediaOriginApi.info()
    : () => ({
      origin: mediaOriginApi?.getOrigin?.() || '',
      kind: 'same-origin',
    });

  applyView = Object.freeze({
    buildInventory: session.buildInventory,
    componentsProbe,
    mediaOriginApi,
    tokenFor: session.tokenFor,
    serveFile: session.serveFile,
    serveLayout: session.serveLayout,
    mediaMap: session.mediaMap,
    pinnedFaststartVariant: session.pinnedFaststartVariant,
    faststartVariant: session.faststartVariant,
    transcodeCached: (abs, fps) => {
      const p = hostKernel.transcodeCachePathFor(abs, fps);
      return Boolean(p && existsSync(p));
    },
    trackStream: session.trackStream,
    handleSceneFiles: session.handleSceneFiles,
    mediaOriginInfo,
    payloadProgress,
    SCENE_VIDEO_INFLIGHT: session.SCENE_VIDEO_INFLIGHT,
  });

  const {
    appendDiagLine,
    readSettings,
    readFontSetId,
    fontSetsDir,
    glassPresetsDir,
    GLASS_PRESET_BUILTIN_DIR,
    mascotDir,
    mascotPath,
    avatarDir,
    avatarPath,
    AVATAR_SIDES,
    atomicWriteFileP,
    ensureDirOnce,
    armBodyIdleTimeout,
    lingerClose,
    isBetterSidebarLoaded,
    withLegacyFontValues,
    mergeSettings,
    normalizeUserDir,
    cacheBaseDir,
    setCacheDir,
  } = hostKernel;

  const logger = ctx.logger(PLUGIN_NAME);
  const log = createLog(logger, PLUGIN_NAME);
  const webServer = tolerantWebServer(ctx.webServer);

  // 1. 注册诊断路由（`/diag`, `/diag-log`, `/client-diag`）
  registerDiagRoutes(webServer, {
    disposers: session.disposers,
    appendDiagLine,
    base,
    log,
    notice: session.notice,
    onHandleDiag: mediaOriginApi?.setDiagHandler,
    componentsProbe,
  });

  // 2. 注册玻璃预设路由（`/glass-presets`）
  registerGlassPresetsRoutes(webServer, {
    disposers: session.disposers,
    base,
    glassPresetsDir,
    glassPresetsBuiltinDir: GLASS_PRESET_BUILTIN_DIR,
    readSettings,
    readFontSetId,
    fontSetsDir,
    mascotDir,
    mascotPath,
    avatarDir,
    avatarPath,
    AVATAR_SIDES,
    atomicWriteFileP,
    ensureDirOnce,
    armBodyIdleTimeout,
    lingerClose,
    log,
  });

  // 3. 注册设置路由（`/settings`）—— 包装写入通知以触发 CDP 实时广播
  registerSettingsRoutes(webServer, {
    disposers: session.disposers,
    base,
    ctx,
    mediaOriginApi,
    readSettings,
    isBetterSidebarLoaded,
    sanitizeSettings: (raw) => sanitizeFromSchema(raw, 'host'),
    withLegacyFontValues,
    mergeSettings,
    armBodyIdleTimeout,
    lingerClose,
  });

  // 4. 注册缓存位置迁移路由（`/cache-dir`）
  registerCacheDirRoutes(webServer, {
    disposers: session.disposers,
    base,
    CONTROL_JSON_MAX_BYTES,
    normalizeUserDir,
    cacheBaseDir,
    setCacheDir,
    armBodyIdleTimeout,
  });

  // 5. 注册核心壁纸/媒体/扫描/场景/上传/Bing/媒体桥组件（31 条路由）
  const mbDeps = Object.freeze({ ...subpackageKeys('media-bridge', ctx), http: httpView });
  const mbDispose = runComponent('media-bridge', ctx, {}, mbDeps, applyMediaBridgeImpl);
  if (typeof mbDispose === 'function') {
    ctx.effect(mbDispose);
  }

  // 6. 注册 Antigravity 混合双模专属路由（`/ag-config`, `/ag-scene-bridge.js`, `/picker`）
  registerAntigravityRoutes({
    webServer,
    disposers: session.disposers,
    base,
    bodyReader,
    sendJson,
    CONTROL_JSON_MAX_BYTES,
    emitChange,
  });

  // 封装对设置变更与预设变更的通知判定
  let baseUrl = '';
  const setBaseUrl = (url) => {
    baseUrl = String(url || '').replace(/\/+$/, '');
  };
  const getBaseUrl = () => baseUrl;

  /** 读取并合并完整客户端初始化载荷 */
  async function getBootstrapState() {
    const [settingsRes, agConfig, presetsRes] = await Promise.all([
      shim.invokeLocal('GET', `${base}/settings`),
      Promise.resolve(readAgConfig()),
      shim.invokeLocal('GET', `${base}/glass-presets`),
    ]);

    const rawSettings = (settingsRes.json && settingsRes.json.settings) || readSettings() || {};
    const effectiveSettings = { ...UPSTREAM_DEFAULTS, ...sanitizeFromSchema(rawSettings, 'host') };
    const presets = (presetsRes.json && Array.isArray(presetsRes.json.presets)) ? presetsRes.json.presets : [];

    return {
      ok: true,
      base,
      baseUrl,
      dataDir: DATA_DIR,
      pluginDataDir: pluginDataDir(),
      agConfig,
      settings: effectiveSettings,
      presets,
      routeStats: shim.routeStats(),
    };
  }

  /** 保存上游设置或专属设置并向主窗口广播变更 */
  async function saveSettings(patch) {
    const res = await shim.invokeLocal('PUT', `${base}/settings`, patch || {});
    if (res.statusCode >= 200 && res.statusCode < 300) {
      emitChange('settings', { patch });
    }
    return res.json || { ok: res.statusCode < 300, statusCode: res.statusCode };
  }

  /** 保存 `ag-config.json` 并广播变更 */
  function saveAgConfig(patch) {
    const updated = writeAgConfig(patch);
    emitChange('ag-config', { agConfig: updated });
    return { ok: true, agConfig: updated };
  }

  /** 弹出 Windows 原生文件选择器，允许选择图片或视频壁纸文件并直接导入上传库 */
  async function pickAndImportLocalFile() {
    if (process.platform !== 'win32') {
      return { ok: false, error: '当前仅支持 Windows 原生文件选择器，请直接拖拽或点击浏览文件。' };
    }
    const chosen = await openWindowsFileDialog();
    if (!chosen) return { ok: false, canceled: true };
    const lower = chosen.toLowerCase();
    const mime = lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.webp')
        ? 'image/webp'
        : lower.endsWith('.mp4') || lower.endsWith('.m4v') || lower.endsWith('.mov')
          ? 'video/mp4'
          : (lower.endsWith('.jpg') || lower.endsWith('.jpeg'))
            ? 'image/jpeg'
            : '';
    if (!mime) {
      return { ok: false, error: '不支持的文件格式，仅支持 JPG / PNG / WebP / MP4。' };
    }
    const rawName = chosen.split(/[\\/]/).pop() || 'custom';
    const title = rawName.replace(/\.[^.]+$/, '').slice(0, 80);
    const bytes = readFileSync(chosen);
    const res = await shim.invokeLocal(
      'POST',
      `${base}/upload?title=${encodeURIComponent(title)}`,
      bytes,
      { 'content-type': mime },
    );
    const payload = res.json || {};
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    if (ok) {
      emitChange('upload', { item: payload.item || payload });
    }
    return { ok, statusCode: res.statusCode, ...payload };
  }

  function onChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  return {
    base,
    sessionToken,
    shim,
    hostKernel,
    extOf,
    cacheKeyFor,
    repoSlugFromPkg,
    setBaseUrl,
    getBaseUrl,
    getBootstrapState,
    saveSettings,
    readAgConfig,
    saveAgConfig,
    pickAndImportLocalFile,
    invokeRoute: (method, urlPath, body, headers) => shim.invokeLocal(method, urlPath, body, headers),
    matchRoute: shim.matchRoute,
    authorizeHttpRequest: shim.authorizeHttpRequest,
    applyCorsHeaders: shim.applyCorsHeaders,
    onChange,
    emitChange,
    dispose: () => {
      listeners.clear();
      shim.dispose();
    },
  };
}

/** 注册 Antigravity 混合双模专属端点与 `/picker` 视图资源 */
function registerAntigravityRoutes({ webServer, disposers, base, bodyReader, sendJson, CONTROL_JSON_MAX_BYTES, emitChange }) {
  // GET / PUT `/wallpaper-engine/ag-config`
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${base}/ag-config`,
    handler: (req, res) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, agConfig: readAgConfig() });
        return;
      }
      if (method !== 'PUT' && method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
        return;
      }
      let done = false;
      const fail = (code, err) => {
        if (done) return;
        done = true;
        sendJson(res, code, { ok: false, error: err });
      };
      const reader = bodyReader(req, {
        maxBytes: CONTROL_JSON_MAX_BYTES,
        shouldStop: () => done,
        onOverflow: () => fail(413, 'payload-too-large'),
      });
      req.on('data', reader.onData);
      req.on('end', () => {
        if (done) return;
        done = true;
        try {
          const patch = JSON.parse(reader.text() || '{}');
          const agConfig = writeAgConfig(patch);
          emitChange('ag-config', { agConfig });
          sendJson(res, 200, { ok: true, agConfig });
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid-json' });
        }
      });
      req.on('error', () => fail(400, 'read-error'));
    },
  }));

  // GET `/wallpaper-engine/ag-scene-bridge.js` — 注入到跨域 `/scene-live` iframe 中的控制/状态/音频桥
  disposers.push(webServer.register({
    kind: 'exact',
    path: `${base}/ag-scene-bridge.js`,
    handler: (req, res) => {
      if ((req.method || 'GET').toUpperCase() !== 'GET') {
        res.statusCode = 405;
        res.end('method not allowed');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(SCENE_IFRAME_BRIDGE_SOURCE);
    },
  }));

  // 静态提供 Sidecar UI (`/picker`, `/picker.js`) 及运行时辅助脚本
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/picker',
    handler: (req, res) => serveStaticText(res, join(UI_DIR, 'picker.html'), 'text/html; charset=utf-8'),
  }));
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/picker.js',
    handler: (req, res) => serveStaticText(res, join(UI_DIR, 'picker.js'), 'application/javascript; charset=utf-8'),
  }));
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/client/we-glass.css.js',
    handler: (req, res) => serveStaticText(res, join(CLIENT_DIR, 'we-glass.css.js'), 'application/javascript; charset=utf-8'),
  }));
  disposers.push(webServer.register({
    kind: 'exact',
    path: '/client/we-runtime.js',
    handler: (req, res) => serveStaticText(res, join(CLIENT_DIR, 'we-runtime.js'), 'application/javascript; charset=utf-8'),
  }));
}

function serveStaticText(res, absPath, contentType) {
  try {
    const content = readFileSync(absPath, 'utf8');
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.end(content);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('not found');
  }
}

/** 在 Windows 上调起单文件选择对话框（无盘上临时脚本文件） */
function openWindowsFileDialog() {
  return new Promise((resolve) => {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
      '$dlg.Title = "选择壁纸文件 (JPG / PNG / WebP / MP4)"',
      '$dlg.Filter = "Wallpaper Media|*.jpg;*.jpeg;*.png;*.webp;*.mp4;*.m4v;*.mov|All Files|*.*"',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.FileName) }',
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.on('error', () => resolve(''));
    child.on('close', (code) => {
      if (code !== 0) { resolve(''); return; }
      const p = Buffer.concat(chunks).toString('utf8').trim();
      resolve(p || '');
    });
  });
}

/**
 * 注入 `/wallpaper-engine/scene-live/index.html` 的轻薄跨域控制桥源码：
 * 让运行在 `https://127.0.0.1` 的 Antigravity 主页和运行在 `http://127.0.0.1` 的 WebWallGL/Web iframe
 * 可以通过严格校验 `e.source === window.parent` 的 `postMessage` 实现：
 *   - 暂停/恢复 (`pause` / `resume`)
 *   - 音量/FPS/填充模式/滤镜/用户属性 (`setVolume`, `setSceneFps`, `setFit`, `setFilter`, `updateWebProps`)
 *   - 鼠标视差与点击 (`pushPointer`, `pointerLeave`, `pushWheel`)
 *   - 音频频谱喂给场景 (`audioData`) 与 Now Playing (`setMedia`)
 *   - 首帧就绪与回退状态上报 (`__agWeLiveState`)
 */
export const SCENE_IFRAME_BRIDGE_SOURCE = `(function () {
  if (window.__agWeSceneBridge) return;
  window.__agWeSceneBridge = true;
  var latestBands = null;
  var audioAttached = false;
  var lastPostedState = '';

  function attachAudioIfReady() {
    var wp = window.__wp;
    if (!wp || audioAttached || typeof wp.setAudioBridge !== 'function') return;
    audioAttached = true;
    wp.setAudioBridge(function () { return latestBands; });
  }

  function postState() {
    try {
      var wp = window.__wp;
      var st = wp && typeof wp.getState === 'function' ? wp.getState() : null;
      var stats = window.__wpStats && typeof window.__wpStats.frame === 'function' ? window.__wpStats.frame() : null;
      var payload = JSON.stringify({ st: st, running: Boolean(stats && stats.running) });
      if (payload === lastPostedState && st && (st.iframeLoaded || (stats && stats.running))) return;
      lastPostedState = payload;
      window.parent.postMessage({ __agWeLive: 1, op: 'state', state: st, stats: stats }, '*');
    } catch {}
  }

  window.addEventListener('message', function (e) {
    try {
      if (!e || e.source !== window.parent || !e.data || e.data.__agWeLive !== 1) return;
      var wp = window.__wp;
      if (!wp) return;
      var op = e.data.op;
      if (op === 'pause' && typeof wp.pause === 'function') wp.pause();
      else if (op === 'resume' && typeof wp.resume === 'function') wp.resume();
      else if (op === 'setVolume' && typeof wp.setVolume === 'function') wp.setVolume(e.data.volume);
      else if (op === 'setSceneFps' && typeof wp.setSceneFps === 'function') wp.setSceneFps(e.data.fps);
      else if (op === 'setFit' && typeof wp.setFit === 'function') wp.setFit(e.data.fit);
      else if (op === 'setFilter' && typeof wp.setFilter === 'function') wp.setFilter(e.data.filter);
      else if (op === 'setQuality' && typeof wp.setQuality === 'function') wp.setQuality(e.data.patch);
      else if (op === 'updateWebProps' && typeof wp.updateWebProps === 'function') wp.updateWebProps(e.data.props);
      else if (op === 'setMedia' && typeof wp.setMedia === 'function') wp.setMedia(e.data.media);
      else if (op === 'pushPointer' && typeof wp.pushPointer === 'function') wp.pushPointer(e.data.u, e.data.v, e.data.buttons || 0, e.data.mods);
      else if (op === 'pointerLeave' && typeof wp.pointerLeave === 'function') wp.pointerLeave();
      else if (op === 'pushWheel' && typeof wp.pushWheel === 'function') wp.pushWheel(e.data.dx || 0, e.data.dy || 0, e.data.mode || 0, e.data.mods);
      else if (op === 'audioData') {
        latestBands = Array.isArray(e.data.bands) ? e.data.bands : null;
        attachAudioIfReady();
      } else if (op === 'getState') {
        lastPostedState = '';
        postState();
      }
    } catch {}
  });

  setInterval(function () {
    attachAudioIfReady();
    postState();
  }, 350);
  setTimeout(postState, 120);
})();`;
