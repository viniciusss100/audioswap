import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getLocalAudioPath } from '../src/audioExtractor.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import {
  decodeAddonConfig,
  decodeStreamPairToken,
  encodeAddonConfig,
  encodeStreamPairToken,
} from '../src/encoding.js';
import { buildFfmpegArgs, buildFfprobeNetworkArgs, buildInputNetworkArgs } from '../src/ffmpeg.js';
import { runFfprobe } from '../src/ffprobe.js';
import { clearProbeCache, probeMediaUrl } from '../src/probe.js';
import { acquireChildProcess, tryAcquireChildProcess } from '../src/processLimit.js';
import { createApp, validateSecurityConfig } from '../src/server.js';
import {
  assertUrlAllowed,
  fetchWithSsrfGuard,
  isPrivateHostname,
  isPublicIp,
  readBodyLimited,
} from '../src/ssrf.js';
import {
  autoPairStreams,
  fetchUpstreamStreams,
  normalizeUpstreamStream,
  parseDurationInfo,
  scoreUpstreamStream,
  DEFAULT_AUDIO_KEYWORDS,
  type UpstreamStremioStream,
} from '../src/upstreamAddon.js';
import { createLogger } from '../src/logger.js';

const logger = createLogger('error');
const tmp = mkdtempSync(path.join(tmpdir(), 'audioswap-p1-'));

function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    PUBLIC_URL: 'http://localhost:7000',
    TOKEN_SECRET: 'test-secret-test-secret-test-secret-32',
    ADMIN_TOKEN: 'admin-token-admin-token',
    STORE_PATH: path.join(tmp, 'pairs.json'),
    AUDIO_CACHE_DIR: path.join(tmp, 'audio-cache'),
    ...overrides,
  });
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

describe('#2 SSRF policy', () => {
  it('classifies IANA special ranges as non-public (v4 and v6)', () => {
    for (const ip of [
      '127.0.0.1', '10.0.0.5', '172.16.1.1', '192.168.1.1', '169.254.169.254',
      '100.64.0.1', '100.127.255.255', '198.18.0.1', '198.19.255.255',
      '240.0.0.1', '255.255.255.255', '0.0.0.0', '192.0.2.1', '198.51.100.1',
      '203.0.113.1', '224.0.0.1', '::1', '::', 'fe80::1', 'febf::1',
      'fd00::1', 'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
      '64:ff9b::a9fe:a9fe',
    ]) {
      assert.equal(isPublicIp(ip), false, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1', '2606:4700:4700::1111']) {
      assert.equal(isPublicIp(ip), true, ip);
    }
  });

  it('blocks private hostnames incl. trailing dot, docker and bare container names', () => {
    for (const host of [
      'localhost', 'localhost.', 'api.localhost', 'host.docker.internal',
      'gateway.docker.internal', 'metadata.google.internal', 'svc.internal',
      'nas.local', 'router.home.arpa', 'mycontainer', '2130706433', '0x7f000001',
      '0177.0.0.1', '127.1',
    ]) {
      assert.equal(isPrivateHostname(host), true, host);
    }
    assert.equal(isPrivateHostname('example.com'), false);
  });

  it('rejects private URLs and allows only explicit allowlist entries', async () => {
    const config = testConfig({ ALLOW_PRIVATE_HOSTS: '192.168.1.50:7000' });
    await assert.rejects(() => assertUrlAllowed('http://169.254.169.254/latest/meta-data', config));
    await assert.rejects(() => assertUrlAllowed('http://localhost.:7000/manifest.json', config));
    await assert.rejects(() => assertUrlAllowed('http://host.docker.internal:7000/x', config));
    await assert.rejects(() => assertUrlAllowed('http://192.168.1.50:9999/manifest.json', config));
    const allowed = await assertUrlAllowed('http://192.168.1.50:7000/manifest.json', config);
    assert.equal(allowed.hostname, '192.168.1.50');
  });

  it('blocks DNS names resolving to non-public IPs', async () => {
    const config = testConfig();
    const lookup = async () => [{ address: '10.1.2.3', family: 4 }];
    await assert.rejects(() =>
      assertUrlAllowed('https://rebind.example/manifest.json', config, lookup as never)
    );
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const ok = await assertUrlAllowed('https://example.com/manifest.json', config, publicLookup as never);
    assert.equal(ok.hostname, 'example.com');
  });

  it('revalidates every redirect hop and blocks redirect to metadata IP', async () => {
    const server = createServer((req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    const port = await listen(server);
    try {
      const config = testConfig({ ALLOW_PRIVATE_HOSTS: `127.0.0.1:${port}` });
      await assert.rejects(() =>
        fetchWithSsrfGuard(`http://127.0.0.1:${port}/manifest.json`, {}, config)
      );
    } finally {
      server.close();
    }
  });

  it('caps response bodies while streaming', async () => {
    const res = new Response('x'.repeat(10_000));
    await assert.rejects(() => readBodyLimited(res, 1_000));
    const ok = await readBodyLimited(new Response('hello'), 1_000);
    assert.equal(ok, 'hello');
  });
});

describe('#3 scheme normalization and whitelists', () => {
  it('applies protections to uppercase HTTP:// URLs', () => {
    const config = testConfig();
    const args = buildInputNetworkArgs('HTTP://example.com/movie.mkv', config);
    assert.ok(args.includes('-protocol_whitelist'));
    assert.ok(args.includes('-format_whitelist'));
    const ffmpegArgs = buildFfmpegArgs({
      pair: {
        videoUrl: 'HTTP://example.com/v.mkv',
        audioUrl: 'HTTPS://example.com/a.mkv',
        audioMode: 'replace',
        format: 'fmp4',
        audioOffsetMs: 0,
      },
      startSeconds: 0,
      config,
    });
    assert.ok(ffmpegArgs.includes('http://example.com/v.mkv'));
    assert.ok(ffmpegArgs.includes('https://example.com/a.mkv'));
  });

  it('ffprobe args carry whitelists and non-HTTP(S) schemes are rejected', () => {
    const config = testConfig();
    const args = buildFfprobeNetworkArgs('HTTP://example.com/v.mkv', config);
    assert.ok(args.includes('-protocol_whitelist'));
    assert.ok(args.includes('-format_whitelist'));
    assert.throws(() => buildFfprobeNetworkArgs('file:///etc/passwd', config));
    assert.throws(() => buildInputNetworkArgs('ftp://example.com/v.mkv', config));
  });
});

describe('#4 admin loopback hardening', () => {
  function rawGet(port: number, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/api/pairs', headers },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode || 0));
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  async function withApp(
    overrides: Record<string, string>,
    fn: (port: number) => Promise<void>
  ): Promise<void> {
    const config = testConfig({ ADMIN_TOKEN: '', ...overrides });
    const { app, shutdown } = createApp(config, logger);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await fn(port);
    } finally {
      server.close();
      await shutdown();
    }
  }

  it('direct loopback + localhost Host is admin without token (local dev)', async () => {
    await withApp({}, async (port) => {
      assert.equal(await rawGet(port, { Host: 'localhost' }), 200);
    });
  });

  it('proxy headers invalidate the loopback shortcut', async () => {
    await withApp({}, async (port) => {
      const cases: Array<Record<string, string>> = [
        { Host: 'localhost', 'X-Forwarded-For': '203.0.113.9' },
        { Host: 'localhost', Forwarded: 'for=203.0.113.9' },
        { Host: 'evil.example' },
      ];
      for (const headers of cases) {
        assert.equal(await rawGet(port, headers), 403, JSON.stringify(headers));
      }
    });
  });

  it('ALLOWED_HOSTS restricts admin surfaces', async () => {
    await withApp({ ALLOWED_HOSTS: 'admin.example' }, async (port) => {
      assert.equal(await rawGet(port, { Host: 'admin.example' }), 200);
      assert.equal(await rawGet(port, { Host: 'other.example' }), 403);
    });
  });

  it('public PUBLIC_URL without strong ADMIN_TOKEN/TOKEN_SECRET fails startup', () => {
    assert.throws(() =>
      validateSecurityConfig(testConfig({ PUBLIC_URL: 'https://addon.example', ADMIN_TOKEN: '' }))
    );
    assert.throws(() =>
      validateSecurityConfig(testConfig({ PUBLIC_URL: 'https://addon.example', TOKEN_SECRET: 'short' }))
    );
    validateSecurityConfig(testConfig({ PUBLIC_URL: 'https://addon.example' }));
    validateSecurityConfig(testConfig({ ADMIN_TOKEN: '', TOKEN_SECRET: '' }));
  });
});

describe('#5 encrypted expiring tokens', () => {
  it('does not leak upstream credentials and separates config/playback', () => {
    process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret-32';
    const configToken = encodeAddonConfig({
      upstreamManifestUrl: 'https://addon.example/manifest.json?key=supersecret',
      defaultAudioMode: 'replace',
      defaultFormat: 'fmp4',
      defaultAudioOffsetMs: 0,
      maxPairs: 12,
    });
    assert.ok(!configToken.includes('supersecret'));
    const decodedBytes = Buffer.from(configToken.split('.')[0], 'base64url').toString('utf8');
    assert.ok(!decodedBytes.includes('supersecret'));
    assert.ok(!decodedBytes.includes('addon.example'));
    assert.equal(decodeAddonConfig(configToken)?.upstreamManifestUrl?.includes('supersecret'), true);
    // Audience separation: config token is not a playback token and vice versa.
    assert.equal(decodeStreamPairToken(configToken), null);
    const pairToken = encodeStreamPairToken({
      videoUrl: 'https://example.com/v.mkv',
      audioUrl: 'https://example.com/a.mkv',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    assert.equal(decodeAddonConfig(pairToken), null);
    assert.ok(decodeStreamPairToken(pairToken));
  });

  it('expired playback tokens, version bump and legacy tokens are rejected cleanly', () => {
    process.env.TOKEN_SECRET = 'test-secret-test-secret-test-secret-32';
    process.env.PLAYBACK_TOKEN_TTL_HOURS = '1';
    const expired = encodeStreamPairToken({
      videoUrl: 'https://example.com/v.mkv',
      audioUrl: 'https://example.com/a.mkv',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    delete process.env.PLAYBACK_TOKEN_TTL_HOURS;
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 60 * 60 * 1000;
    try {
      assert.equal(decodeStreamPairToken(expired), null);
    } finally {
      Date.now = realNow;
    }

    const token = encodeStreamPairToken({
      videoUrl: 'https://example.com/v.mkv',
      audioUrl: 'https://example.com/a.mkv',
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    process.env.TOKEN_VERSION = '2';
    assert.equal(decodeStreamPairToken(token), null);
    delete process.env.TOKEN_VERSION;
    assert.ok(decodeStreamPairToken(token));

    // Legacy HMAC-style and garbage tokens: clean rejection, no crash.
    assert.equal(decodeStreamPairToken('eyJ2aWRlbyI6IngifQ.signature'), null);
    assert.equal(decodeAddonConfig('not-a-token'), null);
    // Tampered ciphertext.
    const tampered = token.slice(0, 10) + (token[10] === 'A' ? 'B' : 'A') + token.slice(11);
    assert.equal(decodeStreamPairToken(tampered), null);
  });
});

describe('#7 child process and disk limits', () => {
  it('global semaphore caps concurrency and queues with timeout', async () => {
    const a = tryAcquireChildProcess(2);
    const b = tryAcquireChildProcess(2);
    assert.ok(a && b);
    assert.equal(tryAcquireChildProcess(2), null);
    await assert.rejects(() => acquireChildProcess(2, 50));
    a();
    a(); // idempotent release
    const c = await acquireChildProcess(2, 1000);
    c();
    b();
  });

  it('ffprobe stdout is capped with kill', async () => {
    const script = path.join(tmp, 'fake-ffprobe-big.sh');
    writeFileSync(script, "#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\0' 'a'\n");
    chmodSync(script, 0o755);
    const config = testConfig({ FFPROBE_PATH: script });
    await assert.rejects(() => runFfprobe(['-v', 'error'], config), /exceeded/);
  });

  it('probe dedups in-flight calls and negative-caches failures', async () => {
    const counter = path.join(tmp, 'probe-count.txt');
    writeFileSync(counter, '');
    const script = path.join(tmp, 'fake-ffprobe-fail.sh');
    writeFileSync(script, `#!/bin/sh\necho x >> ${counter}\nexit 1\n`);
    chmodSync(script, 0o755);
    const config = testConfig({
      FFPROBE_PATH: script,
      ALLOW_PRIVATE_HOSTS: '127.0.0.1',
    });
    clearProbeCache();
    const url = 'http://127.0.0.1:9/movie.mkv';
    await Promise.all([
      assert.rejects(() => probeMediaUrl(url, config, logger)),
      assert.rejects(() => probeMediaUrl(url, config, logger)),
    ]);
    await assert.rejects(() => probeMediaUrl(url, config, logger));
    const invocations = readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(invocations, 1);
    clearProbeCache();
  });

  it('audio extraction is hard-capped by -fs at the cache budget', async () => {
    const mediaPath = path.join(tmp, 'tone.m4a');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30',
      '-c:a', 'aac', '-b:a', '128k', mediaPath,
    ]);
    const media = readFileSync(mediaPath);
    const server = createServer((req, res) => {
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Number(range[2]) : media.length - 1;
        res.writeHead(206, {
          'Content-Type': 'audio/mp4',
          'Content-Range': `bytes ${start}-${end}/${media.length}`,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
        });
        res.end(media.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'audio/mp4',
        'Content-Length': media.length,
        'Accept-Ranges': 'bytes',
      });
      res.end(media);
    });
    const port = await listen(server);
    try {
      const cap = 50_000;
      const config = testConfig({
        ALLOW_PRIVATE_HOSTS: '127.0.0.1',
        AUDIO_CACHE_MAX_BYTES: String(cap),
        AUDIO_CACHE_DIR: path.join(tmp, 'extract-cache'),
      });
      const pair = {
        videoUrl: `http://127.0.0.1:${port}/tone.m4a`,
        audioUrl: `http://127.0.0.1:${port}/tone.m4a`,
        audioMode: 'replace' as const,
        format: 'fmp4' as const,
        audioOffsetMs: 0,
      };
      let local: string | undefined;
      for (let i = 0; i < 50 && !local; i += 1) {
        local = await getLocalAudioPath(pair, config, logger);
        if (!local) await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assert.ok(local, 'extraction should finish');
      assert.ok(statSync(local).size <= cap, `size ${statSync(local).size} > cap ${cap}`);
    } finally {
      server.close();
    }
  });
});

describe('#8 upstream payload limits', () => {
  it('normalization drops malformed fields/items without throwing', () => {
    const config = testConfig();
    const numericFilename = normalizeUpstreamStream(
      { url: 'https://example.com/a.mkv', behaviorHints: { filename: 123, videoSize: 'big' } },
      config
    );
    assert.ok(numericFilename);
    assert.equal(numericFilename.behaviorHints?.filename, undefined);
    assert.equal(normalizeUpstreamStream({ url: 42 }, config), null);
    assert.equal(normalizeUpstreamStream('nope', config), null);
    assert.equal(normalizeUpstreamStream({ url: 'http://127.0.0.1/a.mkv' }, config), null);
  });

  it('giant upstream payload and stream flood are capped', async () => {
    const server = createServer((req, res) => {
      if (req.url?.includes('giant')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ streams: [], pad: 'x'.repeat(200_000) }));
        return;
      }
      const streams = Array.from({ length: 50 }, (_, i) => ({
        url: `https://example.com/${i}.mkv`,
        behaviorHints: { filename: i === 3 ? 999 : `Movie.${i}.mkv` },
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ streams }));
    });
    const port = await listen(server);
    try {
      const config = testConfig({
        ALLOW_PRIVATE_HOSTS: `127.0.0.1:${port}`,
        UPSTREAM_MAX_BYTES: '50000',
        UPSTREAM_MAX_STREAMS: '10',
      });
      const giant = await fetchUpstreamStreams(
        `http://127.0.0.1:${port}/giant/manifest.json`, 'movie', 'tt1', config, logger
      );
      assert.equal(giant.length, 0);
      const flooded = await fetchUpstreamStreams(
        `http://127.0.0.1:${port}/manifest.json`, 'movie', 'tt1', config, logger
      );
      assert.ok(flooded.length <= 10);
      assert.ok(flooded.length > 0);
    } finally {
      server.close();
    }
  });
});

describe('#9 PT-BR validation and pairing', () => {
  function stream(filename: string, description = ''): UpstreamStremioStream {
    return {
      name: filename,
      description: `${description}\n${filename}`.trim(),
      url: `https://example.test/${encodeURIComponent(filename)}`,
      behaviorHints: { filename, videoSize: 2 * 1024 ** 3 },
    };
  }
  const ptBr = (s: UpstreamStremioStream) =>
    scoreUpstreamStream(s, DEFAULT_AUDIO_KEYWORDS).ptBrAudio;

  it('PT-PT vetoes PT-BR validation even with a BR group', () => {
    assert.equal(ptBr(stream('Movie.1080p.PT-PT.DUAL-BiOMA.mkv')), false);
  });

  it('Spanish vetoes PT-BR validation even with a BR group', () => {
    assert.equal(ptBr(stream('Movie.1080p.DUAL.ESPANOL-BiOMA.mkv')), false);
    assert.equal(ptBr(stream('Movie.1080p.DUBLADO.LATINO-BiOMA.mkv')), false);
  });

  it('SEM.DUBLADO negation vetoes validation', () => {
    assert.equal(ptBr(stream('Movie.1080p.SEM.DUBLADO-BiOMA.mkv')), false);
  });

  it('subtitles-only vetoes validation', () => {
    assert.equal(ptBr(stream('Movie.1080p.LEGENDADO-BiOMA.mkv')), false);
    assert.equal(ptBr(stream('Movie.1080p.DUBLADO.E.LEGENDADO-BiOMA.mkv')), true);
  });

  it('Brazil.1985 and Nacional alone do not validate', () => {
    assert.equal(ptBr(stream('Brazil.1985.2160p.REMUX.mkv')), false);
    assert.equal(ptBr(stream('Movie.2024.1080p.NACIONAL.mkv')), false);
  });

  it('duration parser: 700MB is not a duration, 1:30:00 is 5400s', () => {
    assert.equal(parseDurationInfo('movie 700mb 1080p').seconds, 0);
    assert.equal(parseDurationInfo('⏱️ 1:30:00').seconds, 5400);
    assert.equal(parseDurationInfo('⏱️ 45m').seconds, 2700);
    assert.equal(parseDurationInfo('⏱️ 37m:15s').seconds, 2235);
  });

  it('hard-rejects pairs with duration difference over 60s', () => {
    const video = stream('Movie.2160p.REMUX.mkv', '⏱️ 90m');
    const wrongCut = stream('Movie.1080p.DUBLADO.PT-BR.mkv', 'Dublado ⏱️ 100m');
    const pairs = autoPairStreams([video, wrongCut], null, {
      audioMode: 'replace', format: 'fmp4', audioOffsetMs: 0,
    });
    assert.equal(pairs.length, 0);
  });

  it('never falls back to another episode', () => {
    const video = stream('Show.S01E05.2160p.REMUX.mkv');
    const dub = stream('Show.S01E05.1080p.DUBLADO.mkv', 'Dublado');
    const pairs = autoPairStreams([video, dub], null, {
      audioMode: 'replace', format: 'fmp4', audioOffsetMs: 0, contentId: 'tt0903747:1:1',
    });
    assert.equal(pairs.length, 0);
  });

  it('falls back to primary audio when secondary has no PT-BR', () => {
    const video = stream('Movie.2160p.REMUX.ENG.mkv');
    const primaryDub = stream('Movie.1080p.DUBLADO.PT-BR.mkv', 'Dublado');
    const secondaryForeign = stream('Movie.1080p.DUAL.ESPANOL.mkv');
    const pairs = autoPairStreams([video, primaryDub], [secondaryForeign], {
      audioMode: 'replace', format: 'fmp4', audioOffsetMs: 0,
    });
    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].audioUrl, primaryDub.url);
  });

  it('does not replace a 2160p dual with a 360p clean video', () => {
    const dual2160 = stream('Movie.2160p.WEB-DL.DUAL.PT-BR.mkv', 'Dublado ⏱️ 90m');
    const clean360 = stream('Movie.360p.WEB-DL.H.264-GRP.mkv', '⏱️ 90m');
    const pairs = autoPairStreams([dual2160, clean360], null, {
      audioMode: 'replace', format: 'fmp4', audioOffsetMs: 0,
    });
    assert.ok(pairs.length >= 1);
    assert.equal(pairs[0].videoUrl, dual2160.url);
  });
});
