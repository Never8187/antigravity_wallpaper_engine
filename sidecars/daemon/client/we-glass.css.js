/**
 * Antigravity Wallpaper Engine — 可独立开关的 iOS 液态玻璃主题与 Prism 背景接管样式模块。
 *
 * 设计约束：
 *   1. 零侵入 `obsidian-prism` 本体；通过高优先级选择器和位于 `<head>` 末尾的 `<style id="ag-we-glass-css">`
 *      仅接管聊天背景与玻璃材质表面，完整保留 Prism 非背景功能（512K 玻璃瓶、effort 滑块、翻译、大纲等）；
 *   2. 严格遵循 Browser-Hole 退让规则：当 `body[data-has-browser-hole="true"]` 或
 *      `body[data-has-drawer-browser-hole="true"]` 存在时立即退场；
 *   3. 所有控制均由 `html[data-ag-we-*]` 属性及 `--we-*` 变量驱动，关闭时可 100% 撤除恢复原生/Prism 原貌。
 */
(function () {
  'use strict';
  if (window.__AG_WE_GLASS_INSTALLED__) return;
  window.__AG_WE_GLASS_INSTALLED__ = true;

  var STYLE_ID = 'ag-we-glass-css';
  var headObserver = null;

  function clampNum(v, min, max, fallback) {
    var n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  /** 将 #rgb / #rrggbb 转为 { r, g, b } */
  function parseHexRgb(hex, fallbackRgb) {
    var fb = fallbackRgb || { r: 255, g: 255, b: 255 };
    if (typeof hex !== 'string') return fb;
    var s = hex.trim();
    if (!s.startsWith('#')) return fb;
    var h = s.slice(1);
    if (h.length === 3) {
      h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    }
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return fb;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }

  /** 检测 Antigravity 当前宿主主题明暗（优先识别 obsidian-prism 的 data-ag-cs-theme） */
  function detectHostTheme() {
    var root = document.documentElement;
    var csTheme = (root.getAttribute('data-ag-cs-theme') || '').toLowerCase();
    if (csTheme === 'dark' || csTheme === 'light') return csTheme;
    if (
      root.classList.contains('dark')
      || document.body?.classList?.contains('vscode-dark')
      || document.body?.classList?.contains('dark')
    ) {
      return 'dark';
    }
    if (document.body?.classList?.contains('vscode-light') || root.classList.contains('light')) {
      return 'light';
    }
    try {
      var bg = getComputedStyle(document.body).backgroundColor || getComputedStyle(root).backgroundColor;
      var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(bg || '');
      if (m) {
        var lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
        return lum < 0.45 ? 'dark' : 'light';
      }
    } catch {}
    return 'light';
  }

  /** 按当前主题与玻璃保真度钳制面板基底颜色，确保文字高对比可读 */
  function resolveGlassColorRgb(settings, theme) {
    var rawColor = settings.glassColor;
    var chosenHex = '#ffffff';
    if (rawColor && typeof rawColor === 'object') {
      chosenHex = theme === 'dark' ? (rawColor.dark || rawColor.light || '#181a20') : (rawColor.light || '#ffffff');
    } else if (typeof rawColor === 'string') {
      chosenHex = rawColor;
    }
    var rgb = parseHexRgb(chosenHex, theme === 'dark' ? { r: 24, g: 26, b: 32 } : { r: 255, g: 255, b: 255 });
    var fidelity = clampNum(settings.glassFidelity, 0, 100, 100) / 100;
    // 在浅色模式下默认白釉（若选了纯黑则往浅调拉齐；在深色模式下若仍保持出厂 #ffffff，按主题钳制为深炭琉璃避免白底黑框隐身）
    if (theme === 'dark') {
      var target = { r: 22, g: 24, b: 31 };
      var lum = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
      if (lum > 0.55) {
        var pull = 0.86 + 0.08 * fidelity;
        rgb = {
          r: Math.round(rgb.r * (1 - pull) + target.r * pull),
          g: Math.round(rgb.g * (1 - pull) + target.g * pull),
          b: Math.round(rgb.b * (1 - pull) + target.b * pull),
        };
      }
    } else {
      var lumLight = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
      if (lumLight < 0.45) {
        var lift = 0.72 + 0.16 * fidelity;
        rgb = {
          r: Math.round(rgb.r * (1 - lift) + 250 * lift),
          g: Math.round(rgb.g * (1 - lift) + 250 * lift),
          b: Math.round(rgb.b * (1 - lift) + 252 * lift),
        };
      }
    }
    return rgb;
  }

  /** 构建动态液态玻璃与背景穿透 CSS 正文 */
  function buildStyleText() {
    return `
/* Antigravity Wallpaper Engine & iOS Liquid Glass Takeover (Zero-Touch with obsidian-prism) */
.ag-we-layer {
  position: fixed;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  overflow: hidden;
  background-color: var(--we-scheme-color, transparent);
}
html[data-ag-we-hole="1"] .ag-we-layer,
html[data-ag-we-wallpaper="off"] .ag-we-layer {
  display: none !important;
}

.ag-we-layer-slot {
  position: absolute;
  inset: 0;
  background-color: var(--we-wallpaper-fade-bg, transparent);
  overflow: hidden;
  transition: opacity 0.45s cubic-bezier(0.22, 1, 0.36, 1), transform 0.45s cubic-bezier(0.22, 1, 0.36, 1);
}
.ag-we-layer-slot.is-leaving {
  pointer-events: none;
}

.ag-we-media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
  opacity: var(--we-wallpaper-opacity, 1);
  filter: var(--we-media-filter, none);
  transform: var(--we-wallpaper-transform, none);
  translate: var(--we-layer-x, 0%) var(--we-layer-y, 0%);
  scale: var(--we-layer-scale, 1);
  transform-origin: center center;
  object-fit: var(--we-object-fit, cover);
  pointer-events: none;
  user-select: none;
}
.ag-we-poster {
  position: absolute;
  inset: 0;
  background-size: var(--we-object-fit, cover);
  background-position: center center;
  background-repeat: no-repeat;
  opacity: var(--we-wallpaper-opacity, 1);
  filter: var(--we-media-filter, none);
  transform: var(--we-wallpaper-transform, none);
  transition: opacity 0.35s ease;
}
.ag-we-poster.is-hidden {
  opacity: 0;
}
.ag-we-live-iframe {
  opacity: 0;
  transition: opacity 0.38s ease;
}
.ag-we-live-iframe.is-ready {
  opacity: var(--we-wallpaper-opacity, 1);
}
.ag-we-scrim {
  position: absolute;
  inset: 0;
  background: var(--we-scrim-color, rgba(0, 0, 0, 0.2));
  pointer-events: none;
}

/* ── 1. 接管 Antigravity 聊天窗口及宿主不透明背景（精确退让 Browser-Hole） ───────────────── */
html[data-ag-we-wallpaper="on"]:not([data-ag-we-hole="1"]) > body:not([data-has-browser-hole="true"]):not([data-has-drawer-browser-hole="true"]) {
  background: transparent !important;
  background-color: transparent !important;
}

html[data-ag-we-wallpaper="on"]:not([data-ag-we-hole="1"]) :is(
  #root,
  #app,
  .monaco-workbench,
  .agy-shell,
  .agy-inset-shell,
  .agy-sheet,
  .agy-inset-shell > div.flex-grow,
  .agy-inset-shell .flex-grow.basis-0.overflow-hidden,
  .browser-hole-ancestor,
  .browser-hole-opaque,
  .browser-hole-opaque > div.flex-1,
  [data-testid="overview-panel-host"],
  [data-testid="overview-panel-host"] > div,
  .agy-home,
  [data-ag-cs-home-sheet="1"],
  [data-main-content-body],
  [data-ag-cs-conv-seat="1"],
  [data-testid="conversation-view"],
  [data-testid="chat-panel"]
):not([data-has-browser-hole="true"]):not([data-has-drawer-browser-hole="true"]) {
  background-color: transparent !important;
  background-image: none !important;
}

/* 覆盖 obsidian-prism 在对话区顶部的渐变遮挡及自带静态壁纸层（不触碰源码，切换关闭即瞬间复原） */
html[data-ag-we-wallpaper="on"]:not([data-ag-we-hole="1"]) [data-testid="conversation-view"]::before,
html[data-ag-we-wallpaper="on"]:not([data-ag-we-hole="1"]) #ag-prism-wallpaper-root {
  display: none !important;
}

/* 保持 obsidian-prism 点击波纹和对话光环可见但不糊成不透明层 */
html[data-ag-we-wallpaper="on"]:not([data-ag-we-hole="1"]) .ag-cs-conv-aura-host {
  opacity: 0.35;
}

/* ── 2. iOS 风格液态玻璃材质表面接管 ─────────────────────────────────────────────── */
html[data-ag-we-glass="on"][data-ag-we-g-sidebar="1"]:not([data-ag-we-hole="1"]) [data-testid="sidebar-split"] > div:first-child {
  background-color: rgba(var(--we-glass-rgb), var(--we-glass-alpha)) !important;
  backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.38)) !important;
  -webkit-backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.38)) !important;
  border-right: 1px solid rgba(var(--we-border-rgb), var(--we-border-alpha)) !important;
  box-shadow: inset 1px 0 0 rgba(255, 255, 255, var(--we-sheen-alpha, 0.22)) !important;
}

html[data-ag-we-glass="on"][data-ag-we-g-aux="1"]:not([data-ag-we-hole="1"]) :is(
  [data-testid="aux-pane-split"] > div:last-child:not([data-has-browser-hole="true"]),
  [data-testid="sidecar-iframe-slot"]
) {
  background-color: rgba(var(--we-glass-rgb), var(--we-glass-alpha)) !important;
  backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.38)) !important;
  -webkit-backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.38)) !important;
  border-left: 1px solid rgba(var(--we-border-rgb), var(--we-border-alpha)) !important;
  box-shadow: inset -1px 0 0 rgba(255, 255, 255, var(--we-sheen-alpha, 0.2)) !important;
}

html[data-ag-we-glass="on"][data-ag-we-g-chat="1"]:not([data-ag-we-hole="1"]) [data-testid="agent-response"] {
  background-color: rgba(var(--we-glass-rgb), var(--we-chat-glass-alpha)) !important;
  backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.35)) !important;
  -webkit-backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.35)) !important;
  border: 1px solid rgba(var(--we-border-rgb), var(--we-border-alpha)) !important;
  border-radius: 16px !important;
  padding: 12px 14px !important;
  margin-block: 6px !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, var(--we-sheen-alpha, 0.28)),
    0 8px 24px rgba(0, 0, 0, var(--we-shadow-alpha, 0.08)) !important;
}

html[data-ag-we-glass="on"][data-ag-we-g-chat="1"]:not([data-ag-we-hole="1"]) :is(
  [data-testid="user-message-bubble"],
  .agy-user-bubble,
  [data-testid="artifact-card"],
  [data-testid="bubble-artifact-card"],
  .artifact-card,
  [data-testid="queued-messages-card"],
  [data-testid="interaction-takeover-card"]
) {
  background-color: rgba(var(--we-glass-rgb), var(--we-composer-glass-alpha)) !important;
  backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.35)) !important;
  -webkit-backdrop-filter: blur(var(--we-glass-blur)) saturate(var(--we-glass-sat, 1.35)) !important;
  border: 1px solid rgba(var(--we-border-rgb), var(--we-border-alpha)) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, var(--we-sheen-alpha, 0.28)),
    0 6px 20px rgba(0, 0, 0, var(--we-shadow-alpha, 0.08)) !important;
}

html[data-ag-we-glass="on"][data-ag-we-g-composer="1"]:not([data-ag-we-hole="1"]) .surface-composer-card {
  background-color: rgba(var(--we-glass-rgb), var(--we-composer-glass-alpha)) !important;
  backdrop-filter: blur(calc(var(--we-glass-blur) * 1.15)) saturate(var(--we-glass-sat, 1.42)) !important;
  -webkit-backdrop-filter: blur(calc(var(--we-glass-blur) * 1.15)) saturate(var(--we-glass-sat, 1.42)) !important;
  border: 1px solid rgba(var(--we-border-rgb), calc(var(--we-border-alpha) * 1.15)) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, var(--we-sheen-alpha, 0.34)),
    0 12px 32px rgba(0, 0, 0, var(--we-shadow-alpha, 0.12)) !important;
}

html[data-ag-we-glass="on"][data-ag-we-g-dialogs="1"]:not([data-ag-we-hole="1"]) :is(
  div[role="dialog"]:not(.agy-overlay),
  .agy-overlay,
  [data-testid="permissions-menu"],
  [data-testid="side-question-panel"],
  .agy-fastpick,
  [data-testid="slash-command-menu"]
) {
  background-color: rgba(var(--we-glass-rgb), var(--we-dialog-glass-alpha)) !important;
  backdrop-filter: blur(calc(var(--we-glass-blur) * 1.2)) saturate(1.45) !important;
  -webkit-backdrop-filter: blur(calc(var(--we-glass-blur) * 1.2)) saturate(1.45) !important;
  border: 1px solid rgba(var(--we-border-rgb), calc(var(--we-border-alpha) * 1.1)) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, var(--we-sheen-alpha, 0.28)),
    0 16px 40px rgba(0, 0, 0, 0.18) !important;
}

/* 对 Sidecar 内嵌 iframe 背景透明，确保 aux-pane 液态玻璃透过来 */
html[data-ag-we-glass="on"][data-ag-we-g-aux="1"]:not([data-ag-we-hole="1"]) iframe[data-testid="sidecar-iframe"] {
  background: transparent !important;
}
`;
  }

  /** 确保 `<style id="ag-we-glass-css">` 始终处于 `<head>` 末尾（排在 `#ag-prism-css` 之后） */
  function ensureStyleElement() {
    var head = document.head || document.documentElement;
    if (!head) return null;
    var el = document.getElementById(STYLE_ID);
    if (!el) {
      el = document.createElement('style');
      el.id = STYLE_ID;
      el.setAttribute('translate', 'no');
      el.setAttribute('data-no-translate', 'true');
      el.setAttribute('data-ag-localization-skip', 'true');
      el.setAttribute('data-ag-owned', '1');
      el.textContent = buildStyleText();
      head.appendChild(el);
    } else if (head.lastElementChild !== el) {
      head.appendChild(el);
    }

    if (!headObserver) {
      headObserver = new MutationObserver(function () {
        var cur = document.getElementById(STYLE_ID);
        var targetHead = document.head || document.documentElement;
        if (cur && targetHead && targetHead.lastElementChild !== cur) {
          targetHead.appendChild(cur);
        }
      });
      headObserver.observe(head, { childList: true });
    }
    return el;
  }

  /** 根据 Bootstrap/Settings + AGConfig 更新根属性和 CSS 变量 */
  function applyGlassTheme(state) {
    var root = document.documentElement;
    if (!root || !state) return;

    var ag = state.agConfig || {};
    var s = state.settings || {};
    var masterOn = ag.enabled !== false;
    var wpOn = masterOn && ag.wallpaperEnabled !== false;
    var glassOn = masterOn && ag.glassEnabled !== false;
    var hasHole = document.body?.getAttribute('data-has-browser-hole') === 'true'
      || document.body?.getAttribute('data-has-drawer-browser-hole') === 'true';

    if (!masterOn) {
      root.removeAttribute('data-ag-we-active');
      root.setAttribute('data-ag-we-wallpaper', 'off');
      root.setAttribute('data-ag-we-glass', 'off');
      root.setAttribute('data-ag-we-hole', hasHole ? '1' : '0');
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
      if (headObserver) { try { headObserver.disconnect(); } catch {} headObserver = null; }
      return;
    }

    ensureStyleElement();
    var theme = detectHostTheme();
    root.setAttribute('data-ag-we-active', '1');
    root.setAttribute('data-ag-we-wallpaper', wpOn ? 'on' : 'off');
    root.setAttribute('data-ag-we-glass', glassOn ? 'on' : 'off');
    root.setAttribute('data-ag-we-hole', hasHole ? '1' : '0');
    root.setAttribute('data-ag-we-theme', theme);
    root.setAttribute('data-ag-we-g-sidebar', ag.glassTargetSidebar !== false ? '1' : '0');
    root.setAttribute('data-ag-we-g-aux', ag.glassTargetAux !== false ? '1' : '0');
    root.setAttribute('data-ag-we-g-chat', ag.glassTargetChat !== false ? '1' : '0');
    root.setAttribute('data-ag-we-g-composer', ag.glassTargetComposer !== false ? '1' : '0');
    root.setAttribute('data-ag-we-g-dialogs', ag.glassTargetDialogs !== false ? '1' : '0');

    var bs = root.style;
    var rgb = resolveGlassColorRgb(s, theme);
    bs.setProperty('--we-glass-rgb', `${rgb.r}, ${rgb.g}, ${rgb.b}`);
    bs.setProperty('--we-border-rgb', theme === 'dark' ? '255, 255, 255' : '20, 24, 34');

    var alphaRaw = clampNum(s.glassAlpha, 0, 100, 20) / 100;
    var fidelity = clampNum(s.glassFidelity, 0, 100, 100) / 100;
    var chatFidelity = clampNum(s.chatGlassFidelity, 0, 100, 100) / 100;
    var floorBase = theme === 'dark' ? 0.34 : 0.28;
    var mainAlpha = Math.min(0.92, Math.max(0.14, floorBase * fidelity * 0.65 + (1 - alphaRaw) * 0.42 + 0.08));
    var chatAlpha = Math.min(0.94, Math.max(0.22, floorBase * chatFidelity * 0.72 + (1 - alphaRaw) * 0.45 + 0.14));
    var composerAlpha = Math.min(0.96, Math.max(0.32, chatAlpha + 0.08));
    var dialogAlpha = Math.min(0.97, Math.max(0.55, chatAlpha + 0.18));

    bs.setProperty('--we-glass-alpha', mainAlpha.toFixed(3));
    bs.setProperty('--we-chat-glass-alpha', chatAlpha.toFixed(3));
    bs.setProperty('--we-composer-glass-alpha', composerAlpha.toFixed(3));
    bs.setProperty('--we-dialog-glass-alpha', dialogAlpha.toFixed(3));
    bs.setProperty('--we-glass-blur', `${clampNum(s.blur, 0, 60, 16)}px`);
    bs.setProperty('--we-border-alpha', clampNum(s.border, 0, 1, 0.35).toFixed(3));
    bs.setProperty('--we-sheen-alpha', ((clampNum(s.glassSheenStrength, 0, 100, 100) / 100) * (theme === 'dark' ? 0.16 : 0.34)).toFixed(3));
    bs.setProperty('--we-shadow-alpha', theme === 'dark' ? '0.28' : '0.09');
    bs.setProperty('--we-glass-sat', theme === 'dark' ? '1.32' : '1.46');

    var scrim = clampNum(s.scrim, 0, 0.9, 0.25);
    bs.setProperty('--we-scrim-color', `rgba(0, 0, 0, ${scrim})`);

    var wpTrans = clampNum(s.wallpaperOpacity, 0, 100, 0);
    if (wpTrans > 0) {
      bs.setProperty('--we-wallpaper-opacity', String((100 - wpTrans) / 100));
      bs.setProperty('--we-wallpaper-fade-bg', theme === 'dark' ? '#121318' : '#f4f6f9');
    } else {
      bs.removeProperty('--we-wallpaper-opacity');
      bs.removeProperty('--we-wallpaper-fade-bg');
    }

    var filters = [];
    var wb = clampNum(s.wallpaperBlur, 0, 50, 0);
    var br = clampNum(s.backgroundBrightness, 20, 200, 100);
    var ct = clampNum(s.backgroundContrast, 20, 200, 100);
    var sat = clampNum(s.backgroundSaturate, 0, 250, 100);
    if (wb > 0) filters.push(`blur(${wb}px)`);
    if (br !== 100) filters.push(`brightness(${br}%)`);
    if (ct !== 100) filters.push(`contrast(${ct}%)`);
    if (sat !== 100) filters.push(`saturate(${sat}%)`);
    bs.setProperty('--we-media-filter', filters.length ? filters.join(' ') : 'none');

    var scale = (1 + wb * 0.006).toFixed(4);
    bs.setProperty('--we-wallpaper-transform', (wb > 0 || s.flip) ? `scale(${scale}) scaleX(${s.flip ? -1 : 1})` : 'none');
    bs.setProperty('--we-object-fit', s.objectFit || 'cover');

    var lpx = clampNum(s.layerPositionX, 0, 100, 50);
    var lpy = clampNum(s.layerPositionY, 0, 100, 50);
    var lsc = clampNum(s.layerScale, 25, 300, 100);
    if (lpx !== 50) bs.setProperty('--we-layer-x', `${((lpx - 50) / 2).toFixed(4)}%`);
    else bs.removeProperty('--we-layer-x');
    if (lpy !== 50) bs.setProperty('--we-layer-y', `${((lpy - 50) / 2).toFixed(4)}%`);
    else bs.removeProperty('--we-layer-y');
    if (lsc !== 100) bs.setProperty('--we-layer-scale', String(lsc / 100));
    else bs.removeProperty('--we-layer-scale');
  }

  /** 彻底清理全部已注入样式和属性 */
  function destroyGlassTheme() {
    if (headObserver) { try { headObserver.disconnect(); } catch {} headObserver = null; }
    var el = document.getElementById(STYLE_ID);
    if (el) el.remove();
    var root = document.documentElement;
    if (!root) return;
    [
      'data-ag-we-active', 'data-ag-we-wallpaper', 'data-ag-we-glass',
      'data-ag-we-hole', 'data-ag-we-theme', 'data-ag-we-g-sidebar',
      'data-ag-we-g-aux', 'data-ag-we-g-chat', 'data-ag-we-g-composer',
      'data-ag-we-g-dialogs',
    ].forEach(function (attr) { root.removeAttribute(attr); });
    [
      '--we-glass-rgb', '--we-border-rgb', '--we-glass-alpha', '--we-chat-glass-alpha',
      '--we-composer-glass-alpha', '--we-dialog-glass-alpha', '--we-glass-blur',
      '--we-border-alpha', '--we-sheen-alpha', '--we-shadow-alpha', '--we-glass-sat',
      '--we-scrim-color', '--we-wallpaper-opacity', '--we-wallpaper-fade-bg',
      '--we-media-filter', '--we-wallpaper-transform', '--we-object-fit',
      '--we-layer-x', '--we-layer-y', '--we-layer-scale', '--we-scheme-color',
    ].forEach(function (prop) { root.style.removeProperty(prop); });
    window.__AG_WE_GLASS_INSTALLED__ = false;
  }

  window.__AG_WE_GLASS__ = {
    apply: applyGlassTheme,
    destroy: destroyGlassTheme,
  };
})();
