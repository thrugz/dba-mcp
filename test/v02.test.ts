import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { AdSummary } from '../src/account.js';
import { createReadOnlyHttpApp, RateLimiter } from '../src/http-server.js';
import { findBrowser } from '../src/login.js';
import { triageMessagesPromptText } from '../src/prompts.js';
import { buildServerEntry, claudeDesktopConfigPath, mergeDesktopConfig } from '../src/setup.js';
import { summarizeAttention } from '../src/tools/account.js';

test('findBrowser detects Chromium browsers on macOS, Windows, and Linux', () => {
  const winPath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(
    findBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      exists: (p) => p === winPath,
    }),
    winPath,
  );

  assert.equal(
    findBrowser({
      platform: 'linux',
      env: {},
      exists: (p) => p === '/usr/bin/brave-browser',
    }),
    '/usr/bin/brave-browser',
  );

  assert.equal(
    findBrowser({
      platform: 'linux',
      env: { DBA_MCP_BROWSER: '/custom/chrome' },
      exists: (p) => p === '/custom/chrome',
    }),
    '/custom/chrome',
  );

  assert.throws(() =>
    findBrowser({
      platform: 'linux',
      env: { DBA_MCP_BROWSER: '/missing/chrome' },
      exists: () => false,
    }),
  );
});

test('setup merges dba entry into Claude Desktop config without touching other servers', () => {
  const existing = JSON.stringify({
    globalShortcut: 'Alt+Space',
    mcpServers: {
      other: { command: 'node', args: ['/other.js'] },
    },
  });
  const entry = buildServerEntry({ writeEnabled: true, useNpx: true });
  const merged = JSON.parse(mergeDesktopConfig(existing, entry));
  assert.equal(merged.globalShortcut, 'Alt+Space');
  assert.deepEqual(merged.mcpServers.other, { command: 'node', args: ['/other.js'] });
  assert.deepEqual(merged.mcpServers.dba, {
    command: 'npx',
    args: ['-y', 'dba-mcp'],
    env: { DBA_ENABLE_WRITE: '1' },
  });

  assert.match(claudeDesktopConfigPath('darwin', {}, '/Users/me'), /Library\/Application Support\/Claude\/claude_desktop_config\.json$/);
  assert.match(claudeDesktopConfigPath('win32', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'C:\\Users\\me'), /Claude[\\/]claude_desktop_config\.json$/);
  assert.match(claudeDesktopConfigPath('linux', {}, '/home/me'), /\.config\/Claude\/claude_desktop_config\.json$/);
});

test('summarizeAttention flags expiring, hidden, and under-review ads', () => {
  const ads: AdSummary[] = [
    { id: 1, state: { type: 'ACTIVE', label: 'Aktiv' }, mode: 'PLAY', daysUntilExpires: 3, actions: [], data: { title: 'Cykel' } },
    { id: 2, state: { type: 'ACTIVE', label: 'Aktiv' }, mode: 'PAUSE', daysUntilExpires: 20, actions: [], data: { title: 'Lampe' } },
    { id: 3, state: { type: 'PENDING', label: 'Under gennemgang' }, review: 'PENDING', actions: [], data: { title: 'Sofa' } },
    { id: 4, state: { type: 'ACTIVE', label: 'Aktiv' }, mode: 'PLAY', daysUntilExpires: 25, review: 'APPROVED', actions: [], data: { title: 'Bord' } },
  ];
  const notes = summarizeAttention(ads);
  assert.equal(notes.length, 3);
  assert.match(notes[0]!, /Expiring within 7 days \(1\): \[1\] Cykel \(3d\)/);
  assert.match(notes[1]!, /Hidden from search \(1\): \[2\] Lampe/);
  assert.match(notes[2]!, /Under review \(1\): \[3\] Sofa/);
});

test('triageMessagesPromptText enforces approval and adapts to writeEnabled', () => {
  const withWrite = triageMessagesPromptText('123456', true);
  assert.match(withWrite, /ad="123456"/);
  assert.match(withWrite, /confirm=true/);
  const readOnly = triageMessagesPromptText(undefined, false);
  assert.match(readOnly, /paste on dba\.dk/);
});

test('RateLimiter enforces per-IP sliding window', () => {
  const rl = new RateLimiter(2, 1000);
  assert.equal(rl.allow('1.2.3.4', 100), true);
  assert.equal(rl.allow('1.2.3.4', 200), true);
  assert.equal(rl.allow('1.2.3.4', 300), false);
  assert.equal(rl.allow('5.6.7.8', 300), true);
  assert.equal(rl.allow('1.2.3.4', 1200), true);
});

test('read-only HTTP server exposes health, discovery, and only public read tools over Streamable HTTP', async () => {
  const server = createReadOnlyHttpApp({ rateLimitPerMin: 20 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const hJson = (await health.json()) as { status: string; mode: string };
    assert.equal(hJson.status, 'ok');
    assert.equal(hJson.mode, 'read-only');

    const methodNotAllowed = await fetch(`${base}/mcp`, { method: 'GET' });
    assert.equal(methodNotAllowed.status, 405);

    const listRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const text = await listRes.text();
    assert.match(text, /dba_search/);
    assert.match(text, /dba_get_listing/);
    assert.match(text, /dba_filters/);
    assert.match(text, /dba_price_check/);
    assert.doesNotMatch(text, /dba_my_ads|dba_messages|dba_send_message|dba_publish_ad|dba_login/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
