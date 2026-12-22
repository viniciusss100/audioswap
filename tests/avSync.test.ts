import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { resolveAutoSyncOffsetSeconds } from '../src/avSync.js';
import { loadConfig } from '../src/config.js';
import { buildFfmpegArgs } from '../src/ffmpeg.js';
import { createLogger } from '../src/logger.js';
import type { StreamPairConfig } from '../src/types.js';

const execFileAsync = promisify(execFile);

function serveFileWithRange(fileBuffer: Buffer): http.Server {
  return http.createServer((req, res) => {
    const range = req.headers.range;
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
        'Content-Range': `bytes ${start}-${end}/${fileBuffer.length}`,
        'Content-Length': slice.length,
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, { 'Content-Length': fileBuffer.length, 'Accept-Ranges': 'bytes' });
    res.end(fileBuffer);
  });
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return addr.port;
}

async function flashTime(file: string): Promise<number> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-f', 'lavfi',
    '-i', `movie=${file},scale=16:12,signalstats`,
    '-show_entries', 'frame=pts_time:frame_tags=lavfi.signalstats.YAVG',
    '-of', 'json',
  ]);
  const frames = (JSON.parse(stdout) as {
    frames?: Array<{ pts_time?: string; tags?: Record<string, string> }>;
  }).frames || [];
  let prev = 0;
  for (const frame of frames) {
    const y = Number.parseFloat(frame.tags?.['lavfi.signalstats.YAVG'] || '0');
    if (y > 200 && prev <= 200) return Number.parseFloat(frame.pts_time || '0');
    prev = y;
  }
  throw new Error('flash not found');
}

async function beepTime(file: string): Promise<number> {
  const pcm = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-v', 'error', '-copyts', '-i', file, '-map', '0:a:0',
      '-af', 'aresample=async=1000:first_pts=0',
      '-ac', '1', '-ar', '48000', '-f', 's16le', '-',
    ]);
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', () => resolve(Buffer.concat(chunks)));
  });
  const win = 480;
  let prev = 0;
  for (let i = 0; i + win * 2 <= pcm.length; i += win * 2) {
    let peak = 0;
    for (let j = 0; j < win; j += 1) {
      peak = Math.max(peak, Math.abs(pcm.readInt16LE(i + j * 2)));
    }
    if (peak > 1000 && prev <= 1000) return i / 2 / 48000;
    prev = peak;
  }
  throw new Error('beep not found');
}

function pair(videoUrl: string, audioUrl: string, audioOffsetMs = 0): StreamPairConfig {
  return { videoUrl, audioUrl, audioMode: 'replace', format: 'fmp4', audioOffsetMs };
}

describe('auto-sync offset detection (different cuts)', { concurrency: false }, () => {
  let tmpDir: string;
  let cleanServer: http.Server;
  let donorServer: http.Server;
  let cleanUrl: string;
  let donorUrl: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audioswap-avsync-'));
    const cleanFile = path.join(tmpDir, 'clean.mkv');
    const donorFile = path.join(tmpDir, 'donor.mkv');

    // Clean release: 40s of moving pattern, white flash + beep at t=5.
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=40',
      '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=40:sample_rate=48000',
      '-filter_complex',
      "[0:v]drawbox=x=0:y=0:w=320:h=180:color=white:t=fill:enable='between(t,5,5.5)'[v];" +
        "[1:a]volume=enable='between(t,5,5.5)':volume=1," +
        "volume=enable='not(between(t,5,5.5))':volume=0[a]",
      '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '125', '-sc_threshold', '0',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', cleanFile,
    ]);
    // Dubbed donor: same content behind a 3s black intro (different cut),
    // so flash/beep sit at t=8 and the file is 3s longer.
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=black:size=320x180:rate=25:duration=3',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=40',
      '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=43:sample_rate=48000',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0,' +
        "drawbox=x=0:y=0:w=320:h=180:color=white:t=fill:enable='between(t,8,8.5)'[v];" +
        "[2:a]volume=enable='between(t,8,8.5)':volume=1," +
        "volume=enable='not(between(t,8,8.5))':volume=0[a]",
      '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '125', '-sc_threshold', '0',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', donorFile,
    ]);

    cleanServer = serveFileWithRange(await fs.readFile(cleanFile));
    donorServer = serveFileWithRange(await fs.readFile(donorFile));
    cleanUrl = `http://127.0.0.1:${await listen(cleanServer)}/clean.mkv`;
    donorUrl = `http://127.0.0.1:${await listen(donorServer)}/donor.mkv`;
  });

  after(async () => {
    await Promise.all([
      new Promise<void>((r) => cleanServer.close(() => r())),
      new Promise<void>((r) => donorServer.close(() => r())),
    ]);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function config(env: NodeJS.ProcessEnv = {}) {
    return loadConfig({
      ALLOW_PRIVATE_HOSTS: '127.0.0.1',
      LOG_LEVEL: 'error',
      AUDIO_CACHE_DIR: path.join(tmpDir, 'cache'),
      ...env,
    });
  }

  it('detects the +3s intro offset by frame correlation', async () => {
    const offset = await resolveAutoSyncOffsetSeconds(
      pair(cleanUrl, donorUrl), config(), createLogger('error')
    );
    assert.ok(Math.abs(offset - 3) < 0.2, `offset=${offset}`);
  });

  it('same-duration pair is not shifted', async () => {
    const offset = await resolveAutoSyncOffsetSeconds(
      pair(cleanUrl, `${cleanUrl}?copy=1`), config(), createLogger('error')
    );
    assert.equal(offset, 0);
  });

  it('manual offset and disabled flag win over detection', async () => {
    assert.equal(
      await resolveAutoSyncOffsetSeconds(
        pair(cleanUrl, donorUrl, 500), config(), createLogger('error')
      ),
      0
    );
    assert.equal(
      await resolveAutoSyncOffsetSeconds(
        pair(cleanUrl, donorUrl),
        config({ AUTO_SYNC_OFFSET: 'false' }),
        createLogger('error')
      ),
      0
    );
  });

  it('detected offset aligns flash and beep in the remux output', async () => {
    const cfg = config();
    const offset = await resolveAutoSyncOffsetSeconds(
      pair(cleanUrl, donorUrl), cfg, createLogger('error')
    );
    assert.ok(Math.abs(offset - 3) < 0.2, `offset=${offset}`);
    const args = buildFfmpegArgs({
      pair: pair(cleanUrl, donorUrl),
      config: cfg,
      autoSyncOffsetSeconds: offset,
    });
    const outFile = path.join(tmpDir, 'out.mp4');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('ffmpeg', args);
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', reject);
      child.on('close', async (code) => {
        if (code !== 0) return reject(new Error(`ffmpeg exit ${code}`));
        await fs.writeFile(outFile, Buffer.concat(chunks));
        resolve();
      });
    });
    const flash = await flashTime(outFile);
    const beep = await beepTime(outFile);
    assert.ok(Math.abs(flash - 5) < 0.2, `flash at ${flash}`);
    assert.ok(
      Math.abs(beep - flash) < 0.15,
      `A/V offset ${(beep - flash).toFixed(3)}s (flash=${flash}, beep=${beep})`
    );
  });
});

describe('buildFfmpegArgs auto-sync application', () => {
  const cfg = loadConfig({ LOG_LEVEL: 'error' });
  const base = pair('https://example.com/video.mkv', 'https://example.com/audio.mkv');

  function audioInputArgs(args: string[]): string[] {
    const secondInput = args.lastIndexOf('-i');
    return args.slice(0, secondInput);
  }

  it('positive offset seeks the audio further', () => {
    const args = buildFfmpegArgs({
      pair: base, config: cfg, seekSeconds: 10, autoSyncOffsetSeconds: 3,
    });
    const before = audioInputArgs(args);
    assert.ok(before.includes('13.000'), args.join(' '));
    assert.ok(!before.includes('-itsoffset'), args.join(' '));
  });

  it('negative offset at stream start delays audio with -itsoffset', () => {
    const args = buildFfmpegArgs({
      pair: base, config: cfg, seekSeconds: 0, autoSyncOffsetSeconds: -2,
    });
    const before = audioInputArgs(args);
    const idx = before.indexOf('-itsoffset');
    assert.ok(idx >= 0 && before[idx + 1] === '2.000', args.join(' '));
  });

  it('no offset keeps the previous argument shape', () => {
    const args = buildFfmpegArgs({ pair: base, config: cfg, seekSeconds: 10 });
    const before = audioInputArgs(args);
    assert.equal(before.filter((a) => a === '10.000').length, 2, args.join(' '));
    assert.ok(!before.includes('-itsoffset'), args.join(' '));
  });
});
