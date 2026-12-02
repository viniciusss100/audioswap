import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.js';
import { encodeAddonConfig, encodeStreamPairToken } from '../src/encoding.js';
import { getActiveFfmpegCount } from '../src/ffmpeg.js';
import { createLogger } from '../src/logger.js';
import { createApp } from '../src/server.js';

const execFileAsync = promisify(execFile);

function serveFileWithRange(fileBuffer: Buffer, contentType: string, onRequest?: (rangeHeader?: string) => void): http.Server {
  return http.createServer((req, res) => {
    const range = req.headers.range;
    if (onRequest) onRequest(range);

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': fileBuffer.length,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }

    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number.parseInt(m[1], 10);
        const end = m[2] ? Math.min(Number.parseInt(m[2], 10), fileBuffer.length - 1) : fileBuffer.length - 1;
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

describe('Stremio Audio Swap end-to-end streaming', () => {
  let tmpDir: string;
  let videoServer: http.Server;
  let audioServer: http.Server;
  let addonServer: http.Server;
  let shutdownAddon: () => void;
  let videoUrl: string;
  let audioUrl: string;
  let addonBaseUrl: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audio-swap-test-'));
    const videoFile = path.join(tmpDir, 'video.mp4');
    const audioFile = path.join(tmpDir, 'audio.m4a');

    // Generate tiny 4s video (with 440Hz original audio) and 4s secondary audio (880Hz)
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=15',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30',
      '-force_key_frames', 'expr:gte(t,n_forced*2)', '-c:a', 'aac',
      '-movflags', '+faststart',
      videoFile,
    ]);

    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=4',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      audioFile,
    ]);

    const videoBuf = await fs.readFile(videoFile);
    const audioBuf = await fs.readFile(audioFile);

    videoServer = serveFileWithRange(videoBuf, 'video/mp4');
    audioServer = serveFileWithRange(audioBuf, 'audio/mp4');

    const vPort = await listenServer(videoServer);
    const aPort = await listenServer(audioServer);
    videoUrl = `http://127.0.0.1:${vPort}/video.mp4`;
    audioUrl = `http://127.0.0.1:${aPort}/audio.m4a`;

    const config = loadConfig({
      PORT: '0',
      LOG_LEVEL: 'error',
      HLS_SEGMENT_DURATION: '3',
      SESSION_IDLE_MS: '5000',
      STORE_PATH: path.join(tmpDir, 'pairs.json'),
    });
    const logger = createLogger('error');
    const instance = createApp(config, logger);
    shutdownAddon = instance.shutdown;

    addonServer = http.createServer(instance.app);
    const addonPort = await listenServer(addonServer);
    addonBaseUrl = `http://127.0.0.1:${addonPort}`;
  });

  after(async () => {
    shutdownAddon();
    await Promise.all([
      new Promise<void>((r) => addonServer.close(() => r())),
      new Promise<void>((r) => videoServer.close(() => r())),
      new Promise<void>((r) => audioServer.close(() => r())),
    ]);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves valid Stremio manifest and stream list', async () => {
    const manifestRes = await fetch(`${addonBaseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as { id: string; resources: string[] };
    assert.equal(manifest.id, 'community.audioswap.remux');
    assert.ok(manifest.resources.includes('stream'));

    const cfgToken = encodeAddonConfig({
      pairs: [{ videoUrl, audioUrl, audioMode: 'replace', format: 'fmp4', audioOffsetMs: 0, title: 'Dublado' }],
    });
    const streamRes = await fetch(`${addonBaseUrl}/${cfgToken}/stream/movie/tt1234567.json`);
    assert.equal(streamRes.status, 200);
    const streamBody = (await streamRes.json()) as { streams: Array<{ url: string }> };
    assert.equal(streamBody.streams.length, 2);
    assert.ok(streamBody.streams.every((stream) => stream.url.includes('/hls/')));
    assert.ok(!streamBody.streams.some((stream) => stream.url.includes('/remux?token=')));
  });

  it('filters saved pairs that match a bad keyword', async () => {
    const badConfig = encodeAddonConfig({
      pairs: [
        {
          videoUrl: 'https://example.test/luanharper/movie.mkv',
          audioUrl: 'https://example.test/audio.mkv',
          audioMode: 'replace',
          format: 'fmp4',
          audioOffsetMs: 0,
        },
      ],
    });
    const badRes = await fetch(`${addonBaseUrl}/${badConfig}/stream/movie/tt1234567.json`);
    assert.equal(badRes.status, 200);
    const badBody = (await badRes.json()) as { streams: unknown[] };
    assert.equal(badBody.streams.length, 0);
    assert.equal(badRes.headers.get('cache-control'), 'no-store');
  });

  it('serves /configure with the new default audio keywords', async () => {
    const configureRes = await fetch(`${addonBaseUrl}/configure`);
    assert.equal(configureRes.status, 200);
    const html = await configureRes.text();
    assert.ok(html.includes('value="dublado, pt-br, ptbr, portugues, brazilian"'));
    assert.ok(!html.includes('value="dub, dublado, pt-br, ptbr, portugues, português, dual"'));
    assert.ok(html.includes('id="badKeywords"'));
    assert.ok(html.includes('luanharper, hditunes, dual-lat'));
  });

  it('supports HEAD and 206 Partial Content sequential Range requests on /remux without orphan processes', async () => {
    const pairToken = encodeStreamPairToken({
      videoUrl,
      audioUrl,
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });

    const headRes = await fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(pairToken)}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('content-type'), 'video/mp4');

    // First bounded Range request (probe / initial chunk)
    const range1 = await fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(pairToken)}`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(range1.status, 206);
    assert.match(range1.headers.get('content-range') || '', /^bytes 0-1023\//);
    const buf1 = Buffer.from(await range1.arrayBuffer());
    assert.equal(buf1.length, 1024);

    // Second sequential bounded Range request reusing the same FFmpeg session
    const range2 = await fetch(`${addonBaseUrl}/remux?token=${encodeURIComponent(pairToken)}`, {
      headers: { Range: 'bytes=1024-2047' },
    });
    assert.equal(range2.status, 206);
    assert.match(range2.headers.get('content-range') || '', /^bytes 1024-2047\//);
    const buf2 = Buffer.from(await range2.arrayBuffer());
    assert.equal(buf2.length, 1024);
  });

  it('generates on-demand HLS playlist and remuxes a valid .ts segment with replaced audio', async () => {
    const pairToken = encodeStreamPairToken({
      videoUrl,
      audioUrl,
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });

    const m3u8Res = await fetch(`${addonBaseUrl}/hls/${encodeURIComponent(pairToken)}/playlist.m3u8`);
    assert.equal(m3u8Res.status, 200);
    const m3u8Text = await m3u8Res.text();
    assert.ok(m3u8Text.includes('#EXTM3U'));
    assert.ok(m3u8Text.includes('/seg/0.ts'));
    assert.ok(m3u8Text.includes('/seg/1.ts'));

    const segRes = await fetch(`${addonBaseUrl}/hls/${encodeURIComponent(pairToken)}/seg/1.ts`);
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers.get('content-type'), 'video/mp2t');
    assert.equal(segRes.headers.get('x-segment-cache'), 'miss');
    const segBuf = Buffer.from(await segRes.arrayBuffer());
    assert.ok(segBuf.length > 1000);

    // The same segment must come from the in-memory cache on a player retry.
    await new Promise((r) => setTimeout(r, 200));
    const cachedSegRes = await fetch(`${addonBaseUrl}/hls/${encodeURIComponent(pairToken)}/seg/1.ts`);
    assert.equal(cachedSegRes.status, 200);
    assert.equal(cachedSegRes.headers.get('x-segment-cache'), 'hit');
    const cachedSegBuf = Buffer.from(await cachedSegRes.arrayBuffer());
    assert.ok(cachedSegBuf.equals(segBuf));

    // Verify remuxed segment with ffprobe
    const segPath = path.join(tmpDir, 'seg1.ts');
    await fs.writeFile(segPath, segBuf);
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name',
      '-of', 'json',
      segPath,
    ]);
    const parsed = JSON.parse(stdout) as { streams: Array<{ codec_type: string; codec_name: string }> };
    assert.ok(parsed.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264'));
    assert.ok(parsed.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));

    // Audio must start on the same frame as the stream-copied video. With a
    // 3s segment boundary and keyframes every 2s the video keyframe is at 2s;
    // seeking only the audio to 3s used to leave a ~1s A/V gap.
    const starts = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,start_time',
      '-of', 'json',
      segPath,
    ]);
    const startInfo = JSON.parse(starts.stdout) as {
      streams: Array<{ codec_type: string; start_time?: string }>;
    };
    const videoStart = Number(startInfo.streams.find((s) => s.codec_type === 'video')?.start_time);
    const audioStart = Number(startInfo.streams.find((s) => s.codec_type === 'audio')?.start_time);
    assert.ok(Number.isFinite(videoStart) && Number.isFinite(audioStart));
    assert.ok(
      Math.abs(videoStart - audioStart) < 0.15,
      `A/V start mismatch: video=${videoStart} audio=${audioStart}`
    );

    // Ensure no orphan ffmpeg processes remain after segment finishes
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(getActiveFfmpegCount(), 0);
  });

  it('serves an original-audio HLS segment without a second input', async () => {
    const pairToken = encodeStreamPairToken({
      videoUrl,
      audioUrl,
      audioMode: 'original',
      format: 'fmp4',
      audioOffsetMs: 0,
    });

    const segRes = await fetch(`${addonBaseUrl}/hls/${encodeURIComponent(pairToken)}/seg/0.ts`);
    assert.equal(segRes.status, 200);
    const segBuf = Buffer.from(await segRes.arrayBuffer());
    assert.ok(segBuf.length > 1000);

    const segPath = path.join(tmpDir, 'original-seg0.ts');
    await fs.writeFile(segPath, segBuf);
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name',
      '-of', 'json',
      segPath,
    ]);
    const parsed = JSON.parse(stdout) as {
      streams: Array<{ codec_type: string; codec_name: string }>;
    };
    assert.ok(parsed.streams.some((stream) => stream.codec_type === 'video'));
    assert.ok(parsed.streams.some((stream) => stream.codec_type === 'audio'));
  });

  it('remuxes a dual release where video and PT audio come from the same URL', async () => {
    const pairToken = encodeStreamPairToken({
      videoUrl,
      audioUrl: videoUrl,
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });

    const segRes = await fetch(`${addonBaseUrl}/hls/${encodeURIComponent(pairToken)}/seg/0.ts`);
    assert.equal(segRes.status, 200);
    const segBuf = Buffer.from(await segRes.arrayBuffer());
    assert.ok(segBuf.length > 1000);

    const segPath = path.join(tmpDir, 'dual-seg0.ts');
    await fs.writeFile(segPath, segBuf);
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'stream=codec_type',
      '-of', 'json',
      segPath,
    ]);
    const parsed = JSON.parse(stdout) as { streams: Array<{ codec_type: string }> };
    assert.ok(parsed.streams.some((stream) => stream.codec_type === 'video'));
    assert.ok(parsed.streams.some((stream) => stream.codec_type === 'audio'));
  });

  it('auto-pairs streams from an upstream Stremio add-on and serves saved pairs by ID', async () => {
    const mockUpstreamAddon = http.createServer((req, res) => {
      if (req.url === '/stream/movie/tt0133093.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            streams: [
              {
                name: 'Torrentio 4K',
                title: 'Movie.2160p.REMUX.ENG.mkv\n💾 24.5 GB',
                url: videoUrl,
                behaviorHints: { filename: 'Movie.2160p.REMUX.ENG.mkv', videoSize: 26306674688 },
              },
              {
                name: 'Torrentio DUB',
                title: 'Movie.1080p.DUBLADO.PT-BR.mp4\n💾 2.1 GB',
                url: audioUrl,
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    const upPort = await listenServer(mockUpstreamAddon);
    try {
      const cfgToken = encodeAddonConfig({
        upstreamManifestUrl: `http://127.0.0.1:${upPort}/manifest.json`,
        audioKeywords: ['dublado', 'pt-br'],
        defaultAudioMode: 'replace',
        defaultFormat: 'fmp4',
      });

      const res = await fetch(`${addonBaseUrl}/${cfgToken}/stream/movie/tt0133093.json`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { streams: Array<{ name: string; title: string; url: string }> };
      assert.equal(body.streams.length, 2);
      // Dubbed option first, original-language option second. No fMP4.
      assert.ok(body.streams[0].name.includes('Dublado PT-BR'));
      assert.ok(body.streams[0].title.includes('🔊 2.1 GB · Movie.1080p.DUBLADO.PT-BR.mp4'));
      assert.ok(body.streams[1].name.includes('Original'));
      assert.ok(body.streams[1].title.includes('🎬 24.50 GB · Movie.2160p.REMUX.ENG.mkv'));
      assert.ok(body.streams[1].title.includes('Áudio original'));
      assert.ok(body.streams.every((stream) => stream.url.includes('/hls/')));

      // Even with defaultAudioMode=original, the list must keep the dubbed
      // alternatives (2 original + 3 dubbed, not original-only).
      const originalCfg = encodeAddonConfig({
        upstreamManifestUrl: `http://127.0.0.1:${upPort}/manifest.json`,
        audioKeywords: ['dublado', 'pt-br'],
        defaultAudioMode: 'original',
        defaultFormat: 'fmp4',
      });
      const mixedRes = await fetch(`${addonBaseUrl}/${originalCfg}/stream/movie/tt0133093.json`);
      const mixedBody = (await mixedRes.json()) as { streams: Array<{ name: string }> };
      assert.equal(mixedBody.streams.length, 2);
      assert.ok(mixedBody.streams[0].name.includes('Dublado PT-BR'));
      assert.ok(mixedBody.streams[1].name.includes('Original'));

      // Also test saving a pair via /api/pairs and retrieving it on /stream/movie/tt9999999.json
      const saveRes = await fetch(`${addonBaseUrl}/api/pairs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'tt9999999',
          title: 'Salvo Manualmente',
          videoUrl,
          audioUrl,
        }),
      });
      assert.equal(saveRes.status, 201);

      const savedStreamRes = await fetch(`${addonBaseUrl}/stream/movie/tt9999999.json`);
      assert.equal(savedStreamRes.status, 200);
      const savedBody = (await savedStreamRes.json()) as { streams: Array<{ title: string }> };
      assert.equal(savedBody.streams.length, 2);
      assert.ok(savedBody.streams[0].title.includes('Salvo Manualmente'));
    } finally {
      await new Promise<void>((r) => mockUpstreamAddon.close(() => r()));
    }
  });
});
