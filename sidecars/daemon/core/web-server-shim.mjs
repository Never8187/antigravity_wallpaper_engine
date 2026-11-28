/**
 * 面向上游 `dsh-wallpaper-engine` 的极简 Cordis `webServer` / `ctx` 适配器，
 * 附带本地回环安全和 `plugin://` Sidecar 跨域守卫。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

/** 上游路由前缀固定为 `/wallpaper-engine` */
export const WE_BASE = '/wallpaper-engine';

/** 允许以 Origin: null 或本地 cross-scheme (`https://127.0.0.1` -> `http://127.0.0.1`) 只读访问的前缀白名单 */
const SANDBOX_READONLY_PREFIXES = [
  `${WE_BASE}/scene-files/`,
  `${WE_BASE}/scene-live/`,
  `${WE_BASE}/ag-scene-bridge.js`,
  `${WE_BASE}/media/`,
  `${WE_BASE}/preview/`,
  `${WE_BASE}/scene-frame/`,
  `${WE_BASE}/scene-video/`,
  `${WE_BASE}/scene-audio/`,
  `${WE_BASE}/live-frame/`,
  `${WE_BASE}/video-preview/`,
  `${WE_BASE}/transcoded/`,
  `${WE_BASE}/slides/`,
  `${WE_BASE}/props/`,
  `${WE_BASE}/audio-spectrum`,
  `${WE_BASE}/now-playing`,
  `${WE_BASE}/media-status`,
  `${WE_BASE}/api/local-assets`,
  `${WE_BASE}/diag`,
  '/diag',
];

/** Antigravity 宿主 Origin 白名单正则 */
const AG_ALLOWED_ORIGIN_RE = /^(?:plugin:\/\/wallpaper-engine--daemon-\d+|https?:\/\/(?:127\.0\.0\.1|localhost):\d+)$/i;
/** 回环 Referer 白名单（用于鉴别 https://127.0.0.1 嵌入 http://127.0.0.1 iframe 时的 cross-site Fetch Metadata） */
const LOOPBACK_REFERER_RE = /^(?:plugin:\/\/wallpaper-engine--daemon-\d+\/|https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/)/i;

/**
 * 创建内存级 Cordis ctx + 路由调度器。
 *
 * @param {object} [options]
 * @param {string} [options.sessionToken] 写入与私有接口鉴权令牌
 * @param {(tag: string, level: string, args: unknown[]) => void} [options.onLog]
 */
export function createCordisShim(options = {}) {
  const exactRoutes = new Map();
  const prefixRoutes = [];
  const effects = [];
  const services = new Map();
  const sessionToken = String(options.sessionToken || '');

  const onLog = typeof options.onLog === 'function'
    ? options.onLog
    : (tag, level, args) => {
      if (level === 'error' || level === 'warn') {
        console[level](`[${tag}]`, ...args);
      }
    };

  const makeLogger = (name) => ({
    info: (...args) => onLog(name, 'info', args),
    warn: (...args) => onLog(name, 'warn', args),
    error: (...args) => onLog(name, 'error', args),
    debug: (...args) => onLog(name, 'debug', args),
  });

  const webServer = {
    register(entry) {
      if (!entry || typeof entry.handler !== 'function' || typeof entry.path !== 'string') {
        throw new Error('invalid route registration');
      }
      if (entry.kind === 'exact') {
        if (exactRoutes.has(entry.path)) {
          throw new Error(`webserver: duplicate exact route ${entry.path}`);
        }
        exactRoutes.set(entry.path, entry.handler);
        return () => {
          if (exactRoutes.get(entry.path) === entry.handler) {
            exactRoutes.delete(entry.path);
          }
        };
      }
      if (entry.kind === 'prefix') {
        if (prefixRoutes.some((r) => r.path === entry.path)) {
          throw new Error(`webserver: duplicate prefix route ${entry.path}`);
        }
        const rec = { path: entry.path, handler: entry.handler };
        prefixRoutes.push(rec);
        return () => {
          const idx = prefixRoutes.indexOf(rec);
          if (idx >= 0) prefixRoutes.splice(idx, 1);
        };
      }
      throw new Error(`unsupported route kind: ${String(entry.kind)}`);
    },
  };

  const ctx = {
    webServer,
    logger: (name) => makeLogger(name || 'wallpaper-engine'),
    provide(name, value) {
      services.set(name, value);
      ctx[name] = value;
    },
    effect(fn) {
      if (typeof fn === 'function') effects.push(fn);
      return fn;
    },
  };

  /** 根据 URL pathname 查找已注册的上游路由处理器 */
  function matchRoute(pathname) {
    const exact = exactRoutes.get(pathname);
    if (exact) return exact;
    for (let i = 0; i < prefixRoutes.length; i++) {
      const r = prefixRoutes[i];
      if (pathname === r.path || pathname.startsWith(r.path + '/')) {
        return r.handler;
      }
    }
    return null;
  }

  /** 判断当前请求是否为允许放行的本地安全请求 */
  function authorizeHttpRequest(req, pathname, boundPort) {
    const method = (req.method || 'GET').toUpperCase();
    const hostHeader = String(req.headers.host || '');
    const isLoopbackHost = !hostHeader || /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(hostHeader);
    if (!isLoopbackHost) {
      return { ok: false, code: 403, reason: 'non-loopback-host' };
    }

    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const origin = req.headers.origin;
    const referer = String(req.headers.referer || '');
    const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    const isSandboxReadPath = SANDBOX_READONLY_PREFIXES.some(
      (prefix) => pathname === prefix || pathname.startsWith(prefix),
    );

    if (referer && !LOOPBACK_REFERER_RE.test(referer)) {
      return { ok: false, code: 403, reason: 'external-referer-blocked' };
    }

    if (fetchSite === 'cross-site') {
      // Chromium 从 https://127.0.0.1 请求 http://127.0.0.1（跨协议）或 sandbox="allow-scripts" 内部请求时会发 cross-site。
      // 仅对“白名单只读媒体/渲染资源 + 来源非外网”的 GET/HEAD/OPTIONS 放行；其余一律严格拒绝。
      const safeOriginForRead = origin === undefined || origin === 'null' || AG_ALLOWED_ORIGIN_RE.test(origin);
      if (!isReadMethod || !isSandboxReadPath || !safeOriginForRead) {
        return { ok: false, code: 403, reason: 'cross-site-blocked' };
      }
    }

    if (origin !== undefined) {
      if (origin === 'null') {
        if (!isReadMethod || !isSandboxReadPath) {
          return { ok: false, code: 403, reason: 'null-origin-forbidden' };
        }
      } else if (!AG_ALLOWED_ORIGIN_RE.test(origin)) {
        return { ok: false, code: 403, reason: 'origin-not-allowed' };
      } else if (origin.startsWith('plugin://')) {
        // Antigravity Sidecar 既可能以直连端口也可能以 Go gateway 代理端口发起 plugin:// 请求
        const m = /^plugin:\/\/wallpaper-engine--daemon-(\d+)$/i.exec(origin);
        if (!m) {
          return { ok: false, code: 403, reason: 'plugin-origin-port-mismatch' };
        }
      }
    }

    // 针对写操作（POST/PUT/DELETE/PATCH）增加 token 校验，除非未启用 token 或带有有效 sessionToken
    if (!isReadMethod && sessionToken) {
      const headerToken = String(req.headers['x-ag-we-token'] || '');
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const queryToken = String(urlObj.searchParams.get('token') || '');
      const candidate = headerToken || queryToken;
      if (!safeTokenEqual(candidate, sessionToken)) {
        return { ok: false, code: 403, reason: 'invalid-session-token' };
      }
    }

    return { ok: true, origin: origin || null, isSandboxRead: origin === 'null' && isReadMethod && isSandboxReadPath };
  }

  /** 为合法 CORS / Sandbox 请求写入精确响应头 */
  function applyCorsHeaders(res, origin, isSandboxRead) {
    if (!origin) return;
    if (isSandboxRead) {
      res.setHeader('Access-Control-Allow-Origin', 'null');
      res.setHeader('Vary', 'Origin');
      return;
    }
    if (AG_ALLOWED_ORIGIN_RE.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-AG-WE-Token, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
  }

  /**
   * 进程内零开销直接调用已注册的 HTTP 处理器（给 CDP 绑定 `__agWeCall` 与单测使用），
   * 无需建立真实 socket。
   */
  async function invokeLocal(method, urlPath, bodyObj = undefined, extraHeaders = {}) {
    const reqHeaders = { host: '127.0.0.1', ...extraHeaders };
    let bodyBuf = Buffer.alloc(0);
    if (bodyObj !== undefined && bodyObj !== null) {
      const raw = Buffer.isBuffer(bodyObj)
        ? bodyObj
        : typeof bodyObj === 'string'
          ? Buffer.from(bodyObj, 'utf8')
          : Buffer.from(JSON.stringify(bodyObj), 'utf8');
      bodyBuf = raw;
      if (!reqHeaders['content-type'] && !Buffer.isBuffer(bodyObj) && typeof bodyObj !== 'string') {
        reqHeaders['content-type'] = 'application/json; charset=utf-8';
      }
      reqHeaders['content-length'] = String(raw.length);
    }

    const parsed = new URL(urlPath, 'http://127.0.0.1');
    const handler = matchRoute(parsed.pathname);
    if (!handler) {
      return { statusCode: 404, headers: {}, body: JSON.stringify({ ok: false, error: 'not-found' }), json: { ok: false, error: 'not-found' } };
    }

    const { EventEmitter } = await import('node:events');
    const req = new EventEmitter();
    req.method = method.toUpperCase();
    req.url = urlPath;
    req.headers = reqHeaders;
    req.socket = { remoteAddress: '127.0.0.1', destroy() {}, setTimeout() {} };
    req.pause = () => {};
    req.resume = () => {};
    req.destroy = () => {};

    return await new Promise((resolvePromise) => {
      const chunks = [];
      const resHeaders = {};
      let finished = false;
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headersSent = false;
      res.writableEnded = false;
      res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
      res.getHeader = (k) => resHeaders[String(k).toLowerCase()];
      res.removeHeader = (k) => { delete resHeaders[String(k).toLowerCase()]; };
      res.writeHead = (code, hdrs) => {
        res.statusCode = code;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) res.setHeader(k, v);
        }
        res.headersSent = true;
      };
      res.write = (chunk) => {
        res.headersSent = true;
        if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      };
      res.end = (chunk) => {
        if (finished) return;
        finished = true;
        res.headersSent = true;
        res.writableEnded = true;
        if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        if (String(resHeaders['content-type'] || '').includes('json') || text.startsWith('{') || text.startsWith('[')) {
          try { json = JSON.parse(text); } catch { /* ignore */ }
        }
        res.emit('finish');
        resolvePromise({ statusCode: res.statusCode, headers: resHeaders, body: text, buffer: buf, json });
      };

      try {
        handler(req, res);
      } catch (err) {
        if (!finished) {
          resolvePromise({
            statusCode: 500,
            headers: resHeaders,
            body: JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }),
            json: { ok: false, error: String(err && err.message ? err.message : err) },
          });
        }
        return;
      }

      queueMicrotask(() => {
        if (bodyBuf.length > 0) req.emit('data', bodyBuf);
        req.emit('end');
      });
    });
  }

  /** 清理通过 ctx.effect 登记的副作用与全部路由 */
  function dispose() {
    for (let i = effects.length - 1; i >= 0; i--) {
      try { effects[i](); } catch { /* ignore */ }
    }
    effects.length = 0;
    exactRoutes.clear();
    prefixRoutes.length = 0;
    services.clear();
  }

  return {
    ctx,
    webServer,
    matchRoute,
    authorizeHttpRequest,
    applyCorsHeaders,
    invokeLocal,
    dispose,
    routeStats: () => ({ exact: exactRoutes.size, prefix: prefixRoutes.length }),
  };
}

function safeTokenEqual(a, b) {
  const ha = createHash('sha256').update(String(a || '')).digest();
  const hb = createHash('sha256').update(String(b || '')).digest();
  return timingSafeEqual(ha, hb);
}
