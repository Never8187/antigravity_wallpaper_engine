/**
 * Antigravity Wallpaper Engine Sidecar 总入口。
 *
 * 职责：
 *   1. 初始化持久化数据目录（`paths.mjs`）与上游 `HostBridge`；
 *   2. 在 `127.0.0.1:${ANTIGRAVITY_SIDECAR_WEB_PORT}` 暴露本地 Web UI (`/picker`)、
 *      媒体服务、WebWallGL 场景引擎及 Antigravity 控制 API；
 *   3. 启动后台 `CdpInjector`，将壁纸层和独立可控的 iOS 液态玻璃主题安全注入到
 *      Antigravity 桌面主窗口并保持设置实时同步；
 *   4. 在收到终止信号或宿主关闭标准输入管道时彻底释放流、转码子进程和主窗口注入层。
 */
import './core/paths.mjs';
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHostBridge } from './core/host-bridge.mjs';
import { createCdpInjector } from './cdp/injector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** 判断是否为需要注入 `/ag-scene-bridge.js` 的 scene-live 主 HTML 路径 */
function isSceneLiveHtmlPath(pathname, base) {
  return pathname === `${base}/scene-live`
    || pathname === `${base}/scene-live/`
    || pathname === `${base}/scene-live/index.html`;
}

/** 创建带场景桥自动注入能力的 HTML 响应包装器（不修改任何上游 vendor 文件） */
function wrapSceneLiveHtmlResponse(res, scriptTag) {
  const chunks = [];
  const rawSetHeader = res.setHeader.bind(res);
  const rawWriteHead = res.writeHead.bind(res);
  const rawWrite = res.write.bind(res);
  const rawEnd = res.end.bind(res);
  let headerStatus = 200;
  let headerObj = {};
  let injectedHandled = false;

  res.setHeader = (k, v) => {
    const lk = String(k).toLowerCase();
    if (lk === 'content-length') return res;
    return rawSetHeader(k, v);
  };
  res.writeHead = (code, hdrs) => {
    headerStatus = code;
    if (hdrs && typeof hdrs === 'object') {
      for (const [k, v] of Object.entries(hdrs)) {
        if (String(k).toLowerCase() !== 'content-length') headerObj[k] = v;
      }
    }
    return res;
  };
  res.write = (chunk) => {
    if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = (chunk) => {
    if (injectedHandled) return res;
    injectedHandled = true;
    if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    const buf = Buffer.concat(chunks);
    const ct = String(res.getHeader('content-type') || headerObj['Content-Type'] || headerObj['content-type'] || '');
    const status = res.statusCode || headerStatus || 200;
    let outBuf = buf;
    if (status === 200 && ct.includes('text/html')) {
      const html = buf.toString('utf8');
      if (!html.includes('/ag-scene-bridge.js')) {
        const replaced = /<\/body>/i.test(html)
          ? html.replace(/<\/body>/i, `${scriptTag}</body>`)
          : `${html}${scriptTag}`;
        outBuf = Buffer.from(replaced, 'utf8');
      }
    }
    res.setHeader = rawSetHeader;
    res.writeHead = rawWriteHead;
    res.write = rawWrite;
    res.end = rawEnd;
    if (status === 200 && ct.includes('text/html')) {
      headerObj['Content-Length'] = String(outBuf.length);
    }
    if (Object.keys(headerObj).length > 0) {
      rawWriteHead(status, headerObj);
    } else if (status === 200 && ct.includes('text/html')) {
      rawSetHeader('Content-Length', String(outBuf.length));
    }
    return rawEnd(outBuf);
  };
}

/** 启动 Sidecar 守护进程（支持测试时传入 `{ port: 0, enableCdp: false }`） */
export async function startDaemon(options = {}) {
  const port = Number.isInteger(options.port)
    ? options.port
    : (Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '18945', 10) || 18945);
  const enableCdp = options.enableCdp !== false && process.env.AG_WE_DISABLE_CDP !== '1';

  const bridge = await createHostBridge({
    requireSessionToken: options.requireSessionToken !== false,
    onLog: options.onLog,
  });

  const cdpInjector = enableCdp
    ? createCdpInjector({ bridge, onLog: options.onLog })
    : null;

  const base = bridge.base;
  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const auth = bridge.authorizeHttpRequest(req, pathname, boundPort);
    if (!auth.ok) {
      res.statusCode = auth.code || 403;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: auth.reason }));
      return;
    }

    bridge.applyCorsHeaders(res, auth.origin, auth.isSandboxRead);
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // 专属轻量接口：Sidecar `/picker` 首屏上下文（含本次会话鉴权令牌，仅限本地页面获取）
    if (method === 'GET' && pathname === `${base}/session-info`) {
      const boot = await bridge.getBootstrapState();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({
        ...boot,
        cdp: cdpInjector ? cdpInjector.getStatus() : { attachedCount: 0, targets: [], disabled: true },
      }));
      return;
    }

    // 专属接口：查询 CDP 附着状态
    if (method === 'GET' && pathname === `${base}/cdp-status`) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({
        ok: true,
        cdp: cdpInjector ? cdpInjector.getStatus() : { attachedCount: 0, targets: [], disabled: true },
      }));
      return;
    }

    // 专属接口：手动触发一次 CDP 扫描刷新
    if (method === 'POST' && pathname === `${base}/cdp-rescan`) {
      if (cdpInjector) await cdpInjector.scanAndAttach();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({
        ok: true,
        cdp: cdpInjector ? cdpInjector.getStatus() : { attachedCount: 0, targets: [], disabled: true },
      }));
      return;
    }

    // 专属接口：Windows 原生文件选择并直接导入上传库
    if (method === 'POST' && pathname === `${base}/pick-file`) {
      const result = await bridge.pickAndImportLocalFile();
      res.statusCode = result.ok ? 200 : (result.canceled ? 200 : 400);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(result));
      return;
    }

    // Sidecar 官方 `/picker` 视图页注入单次进程 Token 与 BaseUrl
    if (method === 'GET' && (pathname === '/picker' || pathname === '/picker/')) {
      try {
        const rawHtml = readFileSync(join(__dirname, 'ui', 'picker.html'), 'utf8');
        const injectedTag = `<meta name="ag-we-token" content="${bridge.sessionToken}">\n<script>window.__AG_WE_SIDECAR__ = ${JSON.stringify({ port: boundPort, baseUrl: bridge.getBaseUrl(), base })};</script>`;
        const outHtml = rawHtml.replace('<!--__AG_WE_BOOT__-->', injectedTag);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(outHtml);
      } catch {
        res.statusCode = 404;
        res.end('picker.html not found');
      }
      return;
    }

    const handler = bridge.matchRoute(pathname);
    if (!handler) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'not-found' }));
      return;
    }

    if (method === 'GET' && isSceneLiveHtmlPath(pathname, base)) {
      wrapSceneLiveHtmlResponse(res, `<script src="${base}/ag-scene-bridge.js"></script>`);
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          bridge.emitChange('http-mutation', { method, pathname });
        }
      });
    }

    handler(req, res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : port;
      bridge.setBaseUrl(`http://127.0.0.1:${boundPort}`);
      resolve();
    });
  });

  if (cdpInjector) {
    cdpInjector.start();
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (cdpInjector) await cdpInjector.dispose().catch(() => {});
    bridge.dispose();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    port: boundPort,
    baseUrl: bridge.getBaseUrl(),
    bridge,
    cdpInjector,
    server,
    close,
  };
}

// 作为 Sidecar 主进程直接执行时的生命周期托管
const isDirectMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectMain) {
  let daemon = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await daemon?.close(); } catch { /* ignore */ }
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  process.on('disconnect', shutdown);

  // 注意：Antigravity sidecar_manager 可能以空 stdin（ignore / EOF）拉起守护进程，
  // 绝不能监听 stdin 'end'/'close' 来退出，否则会在 250ms 内误触发自杀退出。
  // 改为先探测一次父进程 PID 是否可感知，确认存活后再按周期监控父进程消失防孤儿。
  const parentPid = process.ppid;
  let parentWatchTimer = null;
  if (parentPid && parentPid > 1) {
    let parentAliveInitially = false;
    try {
      process.kill(parentPid, 0);
      parentAliveInitially = true;
    } catch { /* 沙箱或权限不允许跨 PID 探活时跳过 */ }
    if (parentAliveInitially) {
      parentWatchTimer = setInterval(() => {
        try {
          process.kill(parentPid, 0);
        } catch (err) {
          if (err && err.code === 'ESRCH') {
            clearInterval(parentWatchTimer);
            shutdown();
          }
        }
      }, 8000);
      if (typeof parentWatchTimer.unref === 'function') parentWatchTimer.unref();
    }
  }

  startDaemon().then((inst) => {
    daemon = inst;
    console.log(`[wallpaper-engine] Sidecar ready on ${inst.baseUrl} (pid=${process.pid})`);
  }).catch((err) => {
    if (parentWatchTimer) clearInterval(parentWatchTimer);
    console.error('[wallpaper-engine] Sidecar 启动失败:', err);
    process.exit(1);
  });
}
