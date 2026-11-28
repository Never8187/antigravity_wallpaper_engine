import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isTargetEligible, readCdpPort } from '../sidecars/daemon/cdp/injector.mjs';

const CLIENT_DIR = fileURLToPath(new URL('../sidecars/daemon/client', import.meta.url));

test('CDP port discovery parses DevToolsActivePort and env overrides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-cdp-port-'));
  try {
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '9229\n/devtools/browser/abc\n', 'utf8');
    const found = readCdpPort({ ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile });
    assert.deepEqual(found, { port: 9229, source: portFile });

    const envOverride = readCdpPort({ ANTIGRAVITY_CDP_PORT: '9333', ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile });
    assert.deepEqual(envOverride, { port: 9333, source: 'env' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CDP target filter targets Antigravity workbench and excludes sidecars/devtools/launchpad', () => {
  assert.equal(
    isTargetEligible({
      type: 'page',
      url: 'https://127.0.0.1:57414/workbench',
      title: 'Antigravity',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    }),
    true,
  );
  assert.equal(
    isTargetEligible({
      type: 'page',
      url: 'plugin://wallpaper-engine--daemon-18945/picker',
      title: 'Wallpaper Engine',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2',
    }),
    false,
  );
  assert.equal(
    isTargetEligible({
      type: 'page',
      url: 'devtools://devtools/bundled/inspector.html',
      title: 'DevTools',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/3',
    }),
    false,
  );
  assert.equal(
    isTargetEligible({
      type: 'page',
      url: 'https://127.0.0.1:57414/launchpad.html',
      title: 'Antigravity Launchpad',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/4',
    }),
    false,
  );
});

function createMiniDom() {
  class MiniStyle {
    constructor() { this.map = new Map(); }
    setProperty(k, v) { this.map.set(k, String(v)); }
    getPropertyValue(k) { return this.map.get(k) || ''; }
    removeProperty(k) { this.map.delete(k); }
  }
  class MiniClassList {
    constructor() { this.set = new Set(); }
    add(...c) { c.forEach((x) => this.set.add(x)); }
    remove(...c) { c.forEach((x) => this.set.delete(x)); }
    contains(c) { return this.set.has(c); }
  }
  class MiniElement {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.attrs = new Map();
      this.style = new MiniStyle();
      this.classList = new MiniClassList();
      this.children = [];
      this.parentNode = null;
      this.textContent = '';
      this._className = '';
      if (id) this.attrs.set('id', id);
    }
    set className(v) {
      this._className = String(v);
      this.classList = new MiniClassList();
      this._className.split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
    }
    get className() { return this._className; }
    get isConnected() { return Boolean(this.parentNode); }
    get firstChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children[this.children.length - 1] || null; }
    setAttribute(k, v) {
      if (k === 'id') this.id = String(v);
      this.attrs.set(k, String(v));
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.children.indexOf(ref);
      if (idx === -1) return this.appendChild(child);
      child.parentNode = this;
      this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    querySelector(sel) {
      for (const ch of this.children) {
        if (sel.startsWith('.') && ch.classList.contains(sel.slice(1))) return ch;
        const found = ch.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
    querySelectorAll() { return []; }
    pause() {}
    load() {}
    play() { return Promise.resolve(); }
  }

  const head = new MiniElement('head');
  const prismStyle = new MiniElement('style', 'ag-prism-css');
  head.appendChild(prismStyle);

  const body = new MiniElement('body');
  const prismVial = new MiniElement('div', 'ag-prism-vial');
  body.appendChild(prismVial);

  const root = new MiniElement('html');
  root.setAttribute('data-ag-cs-style', '1');
  root.setAttribute('data-ag-cs-theme', 'light');
  root.appendChild(head);
  root.appendChild(body);

  function findById(node, id) {
    if (node.id === id) return node;
    for (const c of node.children) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  }

  const document = {
    documentElement: root,
    head,
    body,
    hidden: false,
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => findById(root, id),
    addEventListener() {},
    removeEventListener() {},
    hasFocus: () => true,
  };

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }

  const timers = new Set();
  const win = {
    document,
    innerWidth: 1400,
    innerHeight: 900,
    MutationObserver: FakeMutationObserver,
    URLSearchParams,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout: (...args) => { const t = setTimeout(...args); timers.add(t); return t; },
    clearTimeout: (t) => { timers.delete(t); clearTimeout(t); },
    setInterval: (...args) => { const t = setInterval(...args); timers.add(t); return t; },
    clearInterval: (t) => { timers.delete(t); clearInterval(t); },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    __agWeCall: (raw) => {
      const { id, method } = JSON.parse(raw);
      queueMicrotask(() => {
        if (method === 'getInventory') {
          win.__AG_WE_RESOLVE__(id, {
            ok: true,
            data: {
              wallpapers: [
                { id: 'wp-1', title: 'Test Image', type: 'image', media: '/wallpaper-engine/media/tok1', schemeColor: '#123456' },
              ],
            },
          });
        } else {
          win.__AG_WE_RESOLVE__(id, { ok: true, data: {} });
        }
      });
    },
    cleanupAllTimers: () => { for (const t of timers) { clearTimeout(t); clearInterval(t); } },
  };
  win.window = win;
  return { win, root, head, body, prismVial, prismStyle };
}

test('Glass CSS takeover preserves obsidian-prism & restores cleanly on destroy', async () => {
  const { win, root, head, body, prismVial, prismStyle } = createMiniDom();
  const glassSrc = readFileSync(join(CLIENT_DIR, 'we-glass.css.js'), 'utf8');
  const runtimeSrc = readFileSync(join(CLIENT_DIR, 'we-runtime.js'), 'utf8');
  const ctx = vm.createContext(win);

  vm.runInContext(glassSrc, ctx);
  vm.runInContext(runtimeSrc, ctx);

  await win.__AG_WE_APPLY_STATE__({
    baseUrl: 'http://127.0.0.1:18945',
    agConfig: {
      enabled: true,
      wallpaperEnabled: true,
      glassEnabled: true,
      glassTargetSidebar: true,
      glassTargetAux: true,
      glassTargetChat: true,
      glassTargetComposer: true,
      glassTargetDialogs: true,
      pauseOnBrowserHole: true,
    },
    settings: {
      id: 'wp-1',
      wallpaperOpacity: 0,
      glassAlpha: 20,
      blur: 16,
      scrim: 0.25,
      border: 0.35,
      glassColor: { light: '#ffffff', dark: '#ffffff' },
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  // Verify style injection order: #ag-we-glass-css comes after #ag-prism-css
  const glassEl = win.document.getElementById('ag-we-glass-css');
  assert.ok(glassEl, '#ag-we-glass-css exists');
  assert.equal(head.lastElementChild, glassEl);
  assert.equal(prismStyle.isConnected, true);
  assert.equal(prismVial.isConnected, true, 'obsidian-prism non-background DOM intact');

  // Verify attributes & wallpaperOpacity: 0 semantics (full visibility when 0)
  assert.equal(root.getAttribute('data-ag-we-wallpaper'), 'on');
  assert.equal(root.getAttribute('data-ag-we-glass'), 'on');
  assert.equal(root.style.getPropertyValue('--we-wallpaper-opacity'), '', 'opacity defaults to 1 without extra layer');

  // Verify layer created
  const layer = win.document.getElementById('ag-we-wallpaper-layer');
  assert.ok(layer, 'wallpaper layer mounted');
  assert.equal(layer.getAttribute('translate'), 'no');
  assert.equal(layer.getAttribute('data-ag-owned'), '1');

  // Verify browser-hole detection pauses / hides via attribute
  body.setAttribute('data-has-browser-hole', 'true');
  win.__AG_WE_GLASS__.apply({
    agConfig: { enabled: true, wallpaperEnabled: true, glassEnabled: true },
    settings: { blur: 16 },
  });
  assert.equal(root.getAttribute('data-ag-we-hole'), '1');
  body.removeAttribute('data-has-browser-hole');

  // Verify toggle glass off preserves wallpaper & disables glass
  await win.__AG_WE_APPLY_STATE__({
    baseUrl: 'http://127.0.0.1:18945',
    agConfig: { enabled: true, wallpaperEnabled: true, glassEnabled: false },
    settings: { id: 'wp-1', wallpaperOpacity: 0 },
  });
  assert.equal(root.getAttribute('data-ag-we-wallpaper'), 'on');
  assert.equal(root.getAttribute('data-ag-we-glass'), 'off');

  // Verify complete zero-residue teardown
  win.__AG_WE_DESTROY__();
  win.cleanupAllTimers();
  assert.equal(win.document.getElementById('ag-we-glass-css'), null);
  assert.equal(win.document.getElementById('ag-we-wallpaper-layer'), null);
  assert.equal(root.getAttribute('data-ag-we-active'), null);
  assert.equal(root.getAttribute('data-ag-we-glass'), null);
  assert.equal(prismVial.isConnected, true);
});
