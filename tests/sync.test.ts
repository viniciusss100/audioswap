import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { selectAudioTrackInfo } from '../src/audioTrack.js';
import { loadConfig } from '../src/config.js';
import { buildFfmpegArgs } from '../src/ffmpeg.js';
import { createLogger } from '../src/logger.js';

const execFileAsync = promisify(execFile);

function serveFileWithRange(fileBuffer: Buffer): http.Server {
  return http.createServer((req, res) => {
    const range = req.headers.range;
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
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

/** PTS of the first white-flash frame, via signalstats YAVG per frame. */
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
    if (y > 100 && prev <= 100) return Number.parseFloat(frame.pts_time || '0');
    prev = y;
  }
  throw new Error('flash not found');
}

/** PTS of the first beep, decoding with silence padding up to first_pts=0. */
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
  const win = 480; // 10ms at 48kHz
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

describe('A/V sync with late-starting dubbed track', () => {
  let tmpDir: string;
  let videoServer: http.Server;
  let dubbedServer: http.Server;
  let videoUrl: string;
  let dubbedUrl: string;
  let extractedPath: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audioswap-sync-'));
    const videoFile = path.join(tmpDir, 'video.mkv');
    const audioFile = path.join(tmpDir, 'audio.mka');
    const trimmedFile = path.join(tmpDir, 'audio-trim.mka');
    const dubbedFile = path.join(tmpDir, 'dubbed.mkv');
    extractedPath = path.join(tmpDir, 'extracted.mka');

    // 12s black video, white flash at t=5; beep at t=5 in the audio.
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi',
      '-i', 'color=black:size=160x120:rate=25:duration=12',
      '-vf', "drawbox=x=0:y=0:w=160:h=120:color=white:t=fill:enable='between(t,5,5.5)'",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '150', '-keyint_min', '150',
      '-sc_threshold', '0', '-pix_fmt', 'yuv420p', videoFile,
    ]);
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi',
      '-i', 'sine=frequency=1000:duration=12:sample_rate=48000',
      '-af',
      "volume=enable='between(t,5,5.5)':volume=1,volume=enable='not(between(t,5,5.5))':volume=0",
      '-c:a', 'aac', '-b:a', '128k', audioFile,
    ]);
    // Dubbed file whose audio track starts at 1.5s (beep still at movie t=5):
    // trim 1.5s of silence, then mux with a 1.5s input offset.
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-i', audioFile,
      '-af', 'atrim=start=1.5,asetpts=PTS-STARTPTS', '-c:a', 'aac', trimmedFile,
    ]);
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-i', videoFile, '-itsoffset', '1.5', '-i', trimmedFile,
      '-map', '0:v', '-map', '1:a', '-c', 'copy', dubbedFile,
    ]);
    // What audioExtractor produces: stream-copy of the dubbed track alone.
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y', '-i', dubbedFile, '-map', '0:1', '-c:a', 'copy',
      '-vn', '-f', 'matroska', extractedPath,
    ]);

    videoServer = serveFileWithRange(await fs.readFile(videoFile));
    dubbedServer = serveFileWithRange(await fs.readFile(dubbedFile));
    videoUrl = `http://127.0.0.1:${await listen(videoServer)}/video.mkv`;
    dubbedUrl = `http://127.0.0.1:${await listen(dubbedServer)}/dubbed.mkv`;
  });

  after(async () => {
    await Promise.all([
      new Promise<void>((r) => videoServer.close(() => r())),
      new Promise<void>((r) => dubbedServer.close(() => r())),
    ]);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('probes the dubbed track relative start offset', async () => {
    const config = loadConfig({ ALLOW_PRIVATE_HOSTS: '127.0.0.1', LOG_LEVEL: 'error' });
    const info = await selectAudioTrackInfo(dubbedUrl, config, createLogger('error'));
    assert.ok(info, 'expected a track selection');
    assert.ok(
      Math.abs(info.relativeStartSeconds - 1.5) < 0.1,
      `relativeStartSeconds=${info.relativeStartSeconds}`
    );
  });

  it('local extracted audio stays in sync (constant offset regression)', async () => {
    const config = loadConfig({ ALLOW_PRIVATE_HOSTS: '127.0.0.1', LOG_LEVEL: 'error' });
    const info = await selectAudioTrackInfo(dubbedUrl, config, createLogger('error'));
    const args = buildFfmpegArgs({
      pair: {
        videoUrl,
        audioUrl: dubbedUrl,
        audioMode: 'replace',
        format: 'fmp4',
        audioOffsetMs: 0,
      },
      config,
      audioStreamIndex: info?.index,
      localAudioPath: extractedPath,
      localAudioStartOffsetSeconds: info?.relativeStartSeconds,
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
    assert.ok(Math.abs(flash - 5) < 0.15, `flash at ${flash}`);
    assert.ok(
      Math.abs(beep - flash) < 0.12,
      `A/V offset ${(beep - flash).toFixed(3)}s (flash=${flash}, beep=${beep})`
    );
  });
});
