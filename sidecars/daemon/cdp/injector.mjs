/**
 * CDP 混合双模注入器：自动发现 Antigravity 桌面主窗口并注入壁纸与 iOS 液态玻璃运行时，
 * 通过 `Runtime.addBinding('__agWeCall')` 建立安全受限的双向本地 RPC 通道。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const CLIENT_DIR = join(__dirname, '..', 'client');

/** 返回当前平台可能的 Antigravity `DevToolsActivePort` 候选路径 */
export function devToolsPortCandidates(env = process.env) {
  const explicit = (env.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  const list = [];
  if (explicit) list.push(explicit);
  if (process.platform === 'win32') {
    const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    list.push(join(appData, 'Antigravity', 'DevToolsActivePort'));
    const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    list.push(join(localAppData, 'Antigravity', 'DevToolsActivePort'));
  } else if (process.platform === 'darwin') {
    list.push(join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
  } else {
    const xdg = env.XDG_CONFIG_HOME || join(homedir(), '.config');
    list.push(join(xdg, 'Antigravity', 'DevToolsActivePort'));
  }
  return list;
}

/** 读取并解析当前活跃的 Antigravity CDP 端口 */
export function readCdpPort(env = process.env) {
  const direct = Number.parseInt(String(env.ANTIGRAVITY_CDP_PORT || ''), 10);
  if (Number.isInteger(direct) && direct > 0 && direct <= 65535) {
    return { port: direct, source: 'env' };
  }
  for (const file of devToolsPortCandidates(env)) {
    try {
      if (!existsSync(file)) continue;
      const raw = readFileSync(file, 'utf8');
      const firstLine = raw.split(/\r?\n/)[0]?.trim() || '';
      const port = Number.parseInt(firstLine, 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, source: file };
      }
    } catch { /* ignore unreadable candidate */ }
  }
  return null;
}

/** 判断一个 CDP Target 是否应注入壁纸与玻璃主题的主工作区页面 */
export function isTargetEligible(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  const url = String(target.url || '');
  const title = String(target.title || '');
  if (
    url.startsWith('devtools://')
    || url.startsWith('plugin://')
    || url.startsWith('chrome-extension://')
    || url.startsWith('about:')
    || url.startsWith('data:')
    || url.startsWith('blob:')
  ) {
    return false;
  }
  if (/launchpad/i.test(url) || /launchpad/i.test(title)) {
    return false;
  }
  return /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(url)
    || /workbench\.html/i.test(url);
}

/** 从客户端脚本目录读取并组装注入负载 */
function buildInjectionBundle() {
  const glassCssSrc = readFileSync(join(CLIENT_DIR, 'we-glass.css.js'), 'utf8');
  const runtimeSrc = readFileSync(join(CLIENT_DIR, 'we-runtime.js'), 'utf8');
  return `${glassCssSrc}\n;\n${runtimeSrc}`;
}

/**
 * 极简原生 WebSocket CDP 会话客户端（基于 Node 22+ 内建全局 WebSocket）。
 */
class CdpSession {
  constructor(target, onRpcCall, onClose) {
    this.target = target;
    this.id = target.id;
    this.url = target.url;
    this.title = target.title || '';
    this.wsUrl = target.webSocketDebuggerUrl;
    this.onRpcCall = onRpcCall;
    this.onClose = onClose;
    this.ws = null;
    this.nextMsgId = 1;
    this.pending = new Map();
    this.docScriptIds = [];
    this.closed = false;
  }

  async connect(timeoutMs = 5000) {
    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('CDP websocket connect timeout'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });

      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data || '')); } catch { return; }
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agWeCall') {
          this.handleBindingCall(msg.params.payload);
        }
      });

      ws.addEventListener('close', () => {
        clearTimeout(timer);
        this.cleanupPending();
        if (!this.closed) {
          this.closed = true;
          this.onClose(this);
        }
      });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        if (!this.closed && ws.readyState !== WebSocket.OPEN) {
          reject(new Error('CDP websocket connection failed'));
        }
      });
    });
  }

  cleanupPending() {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP session closed'));
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = 8000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP websocket not open'));
    }
    const id = this.nextMsgId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    return await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: false,
      returnByValue: true,
    });
  }

  async handleBindingCall(rawPayload) {
    let call;
    try { call = JSON.parse(String(rawPayload || '{}')); } catch { return; }
    const callId = call.id;
    let payload;
    try {
      const data = await this.onRpcCall(call.method, call.params || {});
      payload = { ok: true, data };
    } catch (err) {
      payload = { ok: false, error: String(err && err.message ? err.message : err) };
    }
    if (callId !== undefined && !this.closed) {
      const encoded = JSON.stringify(payload);
      await this.evaluate(
        `window.__AG_WE_RESOLVE__ && window.__AG_WE_RESOLVE__(${JSON.stringify(callId)}, ${encoded})`,
      ).catch(() => {});
    }
  }

  async install(bundleSource, bootstrapState) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Runtime.addBinding', { name: '__agWeCall' });

    const bootstrapLiteral = JSON.stringify(bootstrapState);
    const fullSource = `
window.__AG_WE_BOOTSTRAP__ = ${bootstrapLiteral};
${bundleSource}
if (typeof window.__AG_WE_APPLY_STATE__ === 'function') {
  window.__AG_WE_APPLY_STATE__(window.__AG_WE_BOOTSTRAP__);
}
`;
    const added = await this.send('Page.addScriptToEvaluateOnNewDocument', { source: fullSource });
    if (added?.identifier) this.docScriptIds.push(added.identifier);
    await this.evaluate(fullSource);
  }

  async pushState(state) {
    if (this.closed) return;
    await this.evaluate(
      `window.__AG_WE_APPLY_STATE__ && window.__AG_WE_APPLY_STATE__(${JSON.stringify(state)})`,
    ).catch(() => {});
  }

  async dispose({ destroyDom = true } = {}) {
    if (this.closed) return;
    if (destroyDom && this.ws && this.ws.readyState === WebSocket.OPEN) {
      for (const identifier of this.docScriptIds) {
        await this.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
      }
      await this.evaluate(`window.__AG_WE_DESTROY__ && window.__AG_WE_DESTROY__()`).catch(() => {});
    }
    this.closed = true;
    this.cleanupPending();
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

/**
 * 创建 CDP 注入器并在后台维持与 Antigravity 主窗口的同步。
 *
 * @param {object} options
 * @param {Awaited<ReturnType<import('../core/host-bridge.mjs').createHostBridge>>} options.bridge
 * @param {number} [options.pollMs]
 * @param {(tag: string, level: string, args: unknown[]) => void} [options.onLog]
 */
export function createCdpInjector({ bridge, pollMs = 4000, onLog }) {
  const sessions = new Map();
  let disposed = false;
  let timer = null;
  let scanning = false;
  let lastError = '';
  let lastScanAt = 0;
  let lastCdpPort = null;
  let unsubChange = null;
  let pushTimer = null;

  const log = typeof onLog === 'function'
    ? (lvl, ...a) => onLog('cdp-injector', lvl, a)
    : (lvl, ...a) => { if (lvl === 'error' || lvl === 'warn') console[lvl]('[cdp-injector]', ...a); };

  /** 安全受限的绑定 RPC 分发器 */
  async function handleRpcCall(method, params) {
    const base = bridge.base;
    switch (method) {
      case 'getBootstrap':
        return await bridge.getBootstrapState();
      case 'getInventory': {
        const res = await bridge.invokeRoute('GET', `${base}/inventory`);
        return res.json;
      }
      case 'saveSettings':
        return await bridge.saveSettings(params || {});
      case 'saveAgConfig':
        return bridge.saveAgConfig(params || {});
      case 'listPresets': {
        const res = await bridge.invokeRoute('GET', `${base}/glass-presets`);
        return res.json;
      }
      case 'applyPreset': {
        const id = String(params?.id || '');
        const res = await bridge.invokeRoute('GET', `${base}/glass-presets/${encodeURIComponent(id)}`);
        if (res.statusCode !== 200 || !res.json?.preset?.values) {
          return { ok: false, error: 'preset-not-found' };
        }
        return await bridge.saveSettings(res.json.preset.values);
      }
      case 'getProps': {
        const token = String(params?.token || '');
        const res = await bridge.invokeRoute('GET', `${base}/props/${encodeURIComponent(token)}`);
        return res.json;
      }
      case 'getSlides': {
        const token = String(params?.token || '');
        const res = await bridge.invokeRoute('GET', `${base}/slides/${encodeURIComponent(token)}`);
        return res.json;
      }
      case 'getMediaInfo': {
        const token = String(params?.token || '');
        const fps = Number(params?.fps || 0);
        const qs = fps > 0 ? `?fps=${encodeURIComponent(String(fps))}` : '';
        const res = await bridge.invokeRoute('GET', `${base}/media-info/${encodeURIComponent(token)}${qs}`);
        return res.json;
      }
      case 'getAudioSpectrum': {
        const res = await bridge.invokeRoute('GET', `${base}/audio-spectrum`);
        return res.json;
      }
      case 'getNowPlaying': {
        const res = await bridge.invokeRoute('GET', `${base}/now-playing`);
        return res.json;
      }
      case 'mediaControl': {
        const res = await bridge.invokeRoute('POST', `${base}/media-control`, params || {});
        return res.json;
      }
      case 'getOcclusion': {
        const res = await bridge.invokeRoute('GET', `${base}/occlusion`);
        return res.json;
      }
      case 'liveFramePut': {
        const token = String(params?.token || '');
        const b64 = String(params?.jpegBase64 || '').replace(/^data:image\/jpeg;base64,/, '');
        if (!token || !b64) return { ok: false, error: 'bad-params' };
        const buf = Buffer.from(b64, 'base64');
        const res = await bridge.invokeRoute('POST', `${base}/live-frame/${encodeURIComponent(token)}`, buf, {
          'content-type': 'image/jpeg',
        });
        return { ok: res.statusCode < 300, statusCode: res.statusCode };
      }
      case 'diagLog': {
        const res = await bridge.invokeRoute('POST', `${base}/client-diag`, params || {});
        return res.json || { ok: res.statusCode < 300 };
      }
      default:
        throw new Error(`Unknown __agWeCall method: ${String(method)}`);
    }
  }

  /** 将最新配置推送到所有已附着的 Antigravity 主窗口 */
  async function broadcastState() {
    if (disposed || sessions.size === 0) return;
    let state;
    try {
      state = await bridge.getBootstrapState();
    } catch {
      return;
    }
    await Promise.all(
      [...sessions.values()].map((s) => s.pushState(state)),
    );
  }

  function scheduleBroadcast() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      broadcastState().catch(() => {});
    }, 30);
  }

  /** 扫描一次 CDP 列表并附着新出现的 Antigravity 主窗口 */
  async function scanAndAttach() {
    if (disposed || scanning) return;
    scanning = true;
    lastScanAt = Date.now();
    try {
      const found = readCdpPort();
      if (!found) {
        lastCdpPort = null;
        lastError = 'DevToolsActivePort 未找到（Antigravity 主窗口可能未开启远程调试端口或尚未启动）';
        return;
      }
      lastCdpPort = found.port;
      const resp = await fetch(`http://127.0.0.1:${found.port}/json/list`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!resp.ok) {
        lastError = `CDP /json/list HTTP ${resp.status}`;
        return;
      }
      const targets = await resp.json();
      lastError = '';
      if (!Array.isArray(targets)) return;

      const eligible = targets.filter(isTargetEligible);
      const aliveIds = new Set(eligible.map((t) => t.id));
      for (const [id, session] of sessions) {
        if (!aliveIds.has(id)) {
          sessions.delete(id);
          session.dispose({ destroyDom: false }).catch(() => {});
        }
      }

      const needAttach = eligible.filter((t) => !sessions.has(t.id));
      if (needAttach.length === 0) return;

      const bundleSource = buildInjectionBundle();
      const bootstrapState = await bridge.getBootstrapState();

      for (const target of needAttach) {
        if (disposed) break;
        const session = new CdpSession(
          target,
          handleRpcCall,
          (closedSession) => sessions.delete(closedSession.id),
        );
        try {
          await session.connect(4000);
          await session.install(bundleSource, bootstrapState);
          sessions.set(target.id, session);
          log('info', `Attached to Antigravity target: ${target.title || target.url}`);
        } catch (err) {
          lastError = String(err && err.message ? err.message : err);
          await session.dispose({ destroyDom: false }).catch(() => {});
        }
      }
    } catch (err) {
      lastError = String(err && err.message ? err.message : err);
    } finally {
      scanning = false;
    }
  }

  function start() {
    if (disposed) return;
    if (!unsubChange) {
      unsubChange = bridge.onChange(() => scheduleBroadcast());
    }
    scanAndAttach().catch(() => {});
    if (!timer) {
      timer = setInterval(() => {
        scanAndAttach().catch(() => {});
      }, pollMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }

  function getStatus() {
    return {
      cdpPort: lastCdpPort,
      lastScanAt,
      lastError,
      attachedCount: sessions.size,
      targets: [...sessions.values()].map((s) => ({
        id: s.id,
        title: s.title,
        url: s.url,
      })),
    };
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer) { clearInterval(timer); timer = null; }
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    if (unsubChange) { try { unsubChange(); } catch { /* ignore */ } unsubChange = null; }
    await Promise.all([...sessions.values()].map((s) => s.dispose({ destroyDom: true })));
    sessions.clear();
  }

  return {
    start,
    scanAndAttach,
    broadcastState,
    getStatus,
    dispose,
  };
}
