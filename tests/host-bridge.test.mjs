import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEMP_DATA = mkdtempSync(join(tmpdir(), 'ag-we-test-'));
process.env.AG_WE_DATA_DIR = TEMP_DATA;
process.env.AG_WE_DISABLE_CDP = '1';

const { startDaemon } = await import('../sidecars/daemon/main.mjs');

test.after(() => {
  try { rmSync(TEMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('Zero-token plugin structure: no MCP, skills, rules, or hooks', () => {
  assert.equal(existsSync(join(PLUGIN_ROOT, 'mcp_config.json')), false);
  assert.equal(existsSync(join(PLUGIN_ROOT, 'skills')), false);
  assert.equal(existsSync(join(PLUGIN_ROOT, 'rules')), false);
  assert.equal(existsSync(join(PLUGIN_ROOT, 'hooks.json')), false);
  assert.equal(existsSync(join(PLUGIN_ROOT, 'plugin.json')), true);
  assert.equal(existsSync(join(PLUGIN_ROOT, 'sidecars', 'daemon', 'sidecar.json')), true);
});

test('Daemon HTTP routes, security origins, scene-live bridge injection, upload & presets lifecycle', async () => {
  const daemon = await startDaemon({ port: 0, enableCdp: false, requireSessionToken: true });
  try {
    const { baseUrl, port, bridge } = daemon;
    const token = bridge.sessionToken;
    assert.ok(token.length >= 32, 'session token generated');

    // 1. `/picker` injects session token & bootstrap config
    const pickerResp = await fetch(`${baseUrl}/picker`, {
      headers: { Origin: `plugin://wallpaper-engine--daemon-${port}` },
    });
    assert.equal(pickerResp.status, 200);
    assert.equal(
      pickerResp.headers.get('access-control-allow-origin'),
      `plugin://wallpaper-engine--daemon-${port}`,
    );
    const pickerHtml = await pickerResp.text();
    assert.ok(pickerHtml.includes(`<meta name="ag-we-token" content="${token}">`));
    assert.ok(pickerHtml.includes('window.__AG_WE_SIDECAR__'));

    // 2. Origin / Sec-Fetch-Site / Token CSRF guards
    const crossSiteRes = await fetch(`${baseUrl}/wallpaper-engine/settings`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteRes.status, 403);

    const evilOriginRes = await fetch(`${baseUrl}/wallpaper-engine/settings`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOriginRes.status, 403);

    const badPluginPortRes = await fetch(`${baseUrl}/wallpaper-engine/settings`, {
      headers: { Origin: `plugin://other-plugin--daemon-${port}` },
    });
    assert.equal(badPluginPortRes.status, 403);

    const gatewayPluginOriginRes = await fetch(`${baseUrl}/wallpaper-engine/settings`, {
      headers: { Origin: `plugin://wallpaper-engine--daemon-${port + 1}` },
    });
    assert.equal(gatewayPluginOriginRes.status, 200);

    const unauthPostRes = await fetch(`${baseUrl}/wallpaper-engine/ag-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(unauthPostRes.status, 403);

    const nullOriginWriteRes = await fetch(`${baseUrl}/wallpaper-engine/ag-config`, {
      method: 'PUT',
      headers: { Origin: 'null', 'Content-Type': 'application/json', 'X-AG-WE-Token': token },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(nullOriginWriteRes.status, 403);

    // Sandbox read-only access with Origin: null & cross-scheme loopback Referer is permitted on scene-live HTML
    const sceneLiveRes = await fetch(`${baseUrl}/wallpaper-engine/scene-live/index.html`, {
      headers: {
        Origin: 'null',
        'Sec-Fetch-Site': 'cross-site',
        Referer: 'https://127.0.0.1:57414/workbench',
      },
    });
    assert.equal(sceneLiveRes.status, 200);
    assert.equal(sceneLiveRes.headers.get('access-control-allow-origin'), 'null');
    const sceneHtml = await sceneLiveRes.text();
    assert.ok(sceneHtml.includes('/wallpaper-engine/ag-scene-bridge.js'));

    // External Referer is still blocked on sandbox endpoints
    const extRefRes = await fetch(`${baseUrl}/wallpaper-engine/scene-live/index.html`, {
      headers: {
        Origin: 'null',
        'Sec-Fetch-Site': 'cross-site',
        Referer: 'https://evil.example/page.html',
      },
    });
    assert.equal(extRefRes.status, 403);

    const bridgeJsRes = await fetch(`${baseUrl}/wallpaper-engine/ag-scene-bridge.js`);
    assert.equal(bridgeJsRes.status, 200);
    assert.ok((await bridgeJsRes.text()).includes('__agWeSceneBridge'));

    // 3. Authenticated ag-config & settings roundtrip
    const putAg = await fetch(`${baseUrl}/wallpaper-engine/ag-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-AG-WE-Token': token },
      body: JSON.stringify({ glassEnabled: false, glassTargetSidebar: false }),
    });
    assert.equal(putAg.status, 200);
    const putAgJson = await putAg.json();
    assert.equal(putAgJson.agConfig.glassEnabled, false);
    assert.equal(putAgJson.agConfig.glassTargetSidebar, false);
    assert.equal(putAgJson.agConfig.wallpaperEnabled, true);

    const putSettings = await fetch(`${baseUrl}/wallpaper-engine/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-AG-WE-Token': token },
      body: JSON.stringify({ blur: 24, scrim: 0.4, rotationEnabled: true, rotationInterval: 45 }),
    });
    assert.equal(putSettings.status, 200);

    const sessRes = await fetch(`${baseUrl}/wallpaper-engine/session-info`);
    assert.equal(sessRes.status, 200);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.settings.blur, 24);
    assert.equal(sessJson.settings.scrim, 0.4);
    assert.equal(sessJson.settings.rotationEnabled, true);
    assert.equal(sessJson.agConfig.glassEnabled, false);
    assert.ok(Array.isArray(sessJson.presets) && sessJson.presets.length >= 7);

    // 4. Upload PNG -> Inventory -> Remove lifecycle
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const upRes = await fetch(`${baseUrl}/wallpaper-engine/upload?title=Unit%20Test%20PNG`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-AG-WE-Token': token },
      body: tinyPng,
    });
    assert.equal(upRes.status, 200);
    const uploaded = await upRes.json();
    assert.ok(String(uploaded.id).startsWith('up-'));
    assert.equal(uploaded.type, 'image');

    const invRes = await fetch(`${baseUrl}/wallpaper-engine/inventory`);
    assert.equal(invRes.status, 200);
    const invJson = await invRes.json();
    assert.ok(invJson.wallpapers.some((w) => w.id === uploaded.id));

    const delRes = await fetch(`${baseUrl}/wallpaper-engine/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AG-WE-Token': token },
      body: JSON.stringify({ id: uploaded.id }),
    });
    assert.equal(delRes.status, 200);
  } finally {
    await daemon.close();
  }
});

test('Daemon survives stdio ignore (Antigravity sidecar_manager spawn mode)', async () => {
  const { spawn } = await import('node:child_process');
  const sidecarDir = join(PLUGIN_ROOT, 'sidecars', 'daemon');
  const child = spawn('node', ['--no-warnings', 'main.mjs'], {
    cwd: sidecarDir,
    env: {
      ...process.env,
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      AG_WE_DATA_DIR: TEMP_DATA,
      AG_WE_DISABLE_CDP: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    const prematureExit = await Promise.race([
      new Promise((resolve) => child.once('exit', (code) => resolve({ exited: true, code }))),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    assert.equal(prematureExit, null, `sidecar exited prematurely: ${stdout}`);
    assert.ok(stdout.includes('Sidecar ready on http://127.0.0.1:'), `missing ready log: ${stdout}`);
  } finally {
    child.kill();
  }
});
