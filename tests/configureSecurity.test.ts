import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { encodeAddonConfig } from '../src/encoding.js';
import { createLogger } from '../src/logger.js';
import { createApp } from '../src/server.js';

describe('/configure XSS hardening (issue #1)', () => {
  let tmpDir: string;
  let server: http.Server;
  let shutdown: () => void;
  let baseUrl: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audioswap-configure-test-'));
    const config = loadConfig({
      PORT: '0',
      LOG_LEVEL: 'error',
      STORE_PATH: path.join(tmpDir, 'pairs.json'),
      AUDIO_CACHE_DIR: path.join(tmpDir, 'audio-cache'),
    });
    const instance = createApp(config, createLogger('error'));
    shutdown = instance.shutdown;
    server = http.createServer(instance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('does not reflect a </script> payload from the config parameter', async () => {
    const payload = '</script><script>globalThis.__xss=1</script>';
    const res = await fetch(`${baseUrl}/${encodeURIComponent(payload)}/configure`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(!html.includes(payload), 'payload must not be reflected verbatim');
    assert.ok(!html.includes('__xss'), 'payload must not reach the page at all');
    // The embedded token slot stays empty for invalid token shapes.
    assert.ok(html.includes('const EXISTING_TOKEN = "";'));
  });

  it('serves a restrictive CSP and keeps the admin token out of localStorage', async () => {
    const res = await fetch(`${baseUrl}/configure`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'none'"), csp);
    assert.ok(csp.includes("frame-ancestors 'none'"), csp);
    assert.ok(csp.includes("base-uri 'none'"), csp);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const html = await res.text();
    assert.ok(!html.includes("localStorage.setItem('audioswapAdminToken'"));
    assert.ok(!html.includes("localStorage.getItem('audioswapAdminToken'"));
    assert.ok(html.includes("sessionStorage.setItem('audioswapAdminToken'"));
    // Legacy persisted copies are dropped on load.
    assert.ok(html.includes("localStorage.removeItem('audioswapAdminToken')"));
  });

  it('still embeds a well-formed signed config token', async () => {
    const token = encodeAddonConfig({ upstreamManifestUrl: 'https://example.test/manifest.json' });
    const res = await fetch(`${baseUrl}/${token}/configure`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes(`const EXISTING_TOKEN = ${JSON.stringify(token)};`));
  });
});
