import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.js';
import { encodeStreamPairToken } from '../src/encoding.js';
import { getActiveFfmpegCount } from '../src/ffmpeg.js';
import { createLogger } from '../src/logger.js';
import { createApp, type AppInstance } from '../src/server.js';

const execFileAsync = promisify(execFile);
const BUFFER_MAX_BYTES = 8192;

function serveFileWithRange(fileBuffer: Buffer, contentType: string): http.Server {
  return http.createServer((req, res) => {
    const range = req.headers.range;
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': fileBuffer.length,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (m) {
      const start = Number.parseInt(m[1], 10);
      const end = m[2]
        ? Math.min(Number.parseInt(m[2], 10), fileBuffer.length - 1)
        : fileBuffer.length - 1;
      if (start >= fileBuffer.length) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileBuffer.length}` });
        res.end();
        return;
      }
      const slice = fileBuffer.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${fileBuffer.length}`,
        'Content-Length': slice.length,
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': fileBuffer.length,
      'Accept-Ranges': 'bytes',
    });
    res.end(fileBuffer);
  });
}

async function listenServer(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return addr.port;
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('/remux session lifecycle (issue #6)', () => {
  let tmpDir: string;
  let mediaServer: http.Server;
  let addonServer: http.Server;
  let instance: AppInstance;
  let mediaUrl: string;
  let addonBaseUrl: string;

  const pairToken = (audioOffsetMs = 0, url = mediaUrl) =>
    encodeStreamPairToken({
      videoUrl: url,
      audioUrl: url,
      audioMode: 'original',
      format: 'fmp4',
      audioOffsetMs,
    });

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audioswap-range-test-'));
    const mediaFile = path.join(tmpDir, 'media.mp4');
    // Noisy video so the remux output is comfortably larger than the tiny
    // 8 KiB session buffer used below.
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=20,noise=alls=24:allf=t',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '40', '-keyint_min', '40',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      mediaFile,
    ]);
    const mediaBuf = await fs.readFile(mediaFile);
    assert.ok(mediaBuf.length > BUFFER_MAX_BYTES * 4, `fixture too small: ${mediaBuf.length}`);

    mediaServer = serveFileWithRange(mediaBuf, 'video/mp4');
    const mediaPort = await listenServer(mediaServer);
    mediaUrl = `http://127.0.0.1:${mediaPort}/media.mp4`;

    const config = loadConfig({
      PORT: '0',
      LOG_LEVEL: 'error',
      BUFFER_MAX_BYTES: String(BUFFER_MAX_BYTES),
      SESSION_IDLE_MS: '250',
      MAX_ACTIVE_SESSIONS: '2',
      STORE_PATH: path.join(tmpDir, 'pairs.json'),
      // SSRF policy: test media/upstream servers run on loopback, allowlisted explicitly.
      ALLOW_PRIVATE_HOSTS: '127.0.0.1',
      AUDIO_CACHE_DIR: path.join(tmpDir, 'audio-cache'),
    });
    instance = createApp(config, createLogger('error'));
    addonServer = http.createServer(instance.app);
    const addonPort = await listenServer(addonServer);
    addonBaseUrl = `http://127.0.0.1:${addonPort}`;
  });

  after(async () => {
    instance.shutdown();
    await Promise.all([
      new Promise<void>((r) => addonServer.close(() => r())),
      new Promise<void>((r) => mediaServer.close(() => r())),
    ]);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('streams a bounded Range larger than the session buffer without deadlocking', async () => {
    const res = await fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(pairToken())}`, {
      headers: { Range: 'bytes=0-1048575' },
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(res.status, 206);
    assert.match(res.headers.get('content-range') || '', /^bytes 0-1048575\//);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.length > BUFFER_MAX_BYTES, `expected streamed body > buffer, got ${body.length}`);
    // Session is cleaned up after the idle window, FFmpeg included.
    await waitFor(() => instance.sessionManager.getActiveSessionCount() === 0);
    await waitFor(() => getActiveFfmpegCount() === 0);
  });

  it('shares one session for simultaneous requests with the same key', async () => {
    const token = encodeURIComponent(pairToken());
    const responses = await Promise.all(
      [0, 1, 2].map(() =>
        fetch(`${addonBaseUrl}/remux?token=${token}`, {
          headers: { Range: 'bytes=0-4095' },
          signal: AbortSignal.timeout(15000),
        })
      )
    );
    for (const res of responses) {
      assert.equal(res.status, 206);
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(body.length, 4096);
    }
    assert.ok(instance.sessionManager.getActiveSessionCount() <= 1);
    await waitFor(() => instance.sessionManager.getActiveSessionCount() === 0);
  });

  it('reserves slots synchronously: simultaneous distinct sessions respect the limit', async () => {
    // Distinct audioOffsetMs => distinct session keys; limit is 2.
    const responses = await Promise.all(
      [0, 100, 200, 300].map((offset) =>
        fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(pairToken(offset))}`, {
          signal: AbortSignal.timeout(20000),
        })
      )
    );
    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 200, 429, 429]);
    for (const res of responses) {
      await res.arrayBuffer();
    }
    await waitFor(() => instance.sessionManager.getActiveSessionCount() === 0);
    await waitFor(() => getActiveFfmpegCount() === 0);
  });

  it('removes the session after a client disconnects mid-stream', async () => {
    const controller = new AbortController();
    const res = await fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(pairToken())}`, {
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.ok(!first.done && first.value.length > 0);
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await waitFor(() => instance.sessionManager.getActiveSessionCount() === 0);
    await waitFor(() => getActiveFfmpegCount() === 0);
  });

  it('removes the session after an upstream error', async () => {
    const deadToken = pairToken(0, 'http://127.0.0.1:1/media.mp4');
    const res = await fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(deadToken)}`, {
      headers: { Range: 'bytes=0-4095' },
      signal: AbortSignal.timeout(30000),
    });
    // FFmpeg may emit the empty fMP4 header before the connection failure
    // surfaces, yielding a truncated 206 instead of a clean 502; either way
    // the request must terminate and the session must be cleaned up.
    assert.ok(res.status === 502 || res.status === 206, `unexpected status ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.length < 4096);
    await waitFor(() => instance.sessionManager.getActiveSessionCount() === 0);
    await waitFor(() => getActiveFfmpegCount() === 0);
  });
});
