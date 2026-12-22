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
import { resolveSegmentWindow } from '../src/hls.js';
import { createLogger } from '../src/logger.js';
import { createApp } from '../src/server.js';

const execFileAsync = promisify(execFile);

describe('resolveSegmentWindow', () => {
  it('runs keyframe-to-keyframe so consecutive segments neither overlap nor gap', () => {
    // Keyframes every 6s, nominal segments of 10s.
    const seg0 = resolveSegmentWindow(0, 10, 0, 6, 35);
    const seg1 = resolveSegmentWindow(10, 10, 6, 18, 35);
    const seg2 = resolveSegmentWindow(20, 10, 18, 30, 35);
    const seg3 = resolveSegmentWindow(30, 10, 30, 30, 35);
    assert.deepEqual(seg0, { seekSeconds: 0, durationSeconds: 6 });
    assert.deepEqual(seg1, { seekSeconds: 6, durationSeconds: 12 });
    assert.deepEqual(seg2, { seekSeconds: 18, durationSeconds: 12 });
    // Last segment is capped at the total duration.
    assert.deepEqual(seg3, { seekSeconds: 30, durationSeconds: 5 });
    const windows = [seg0, seg1, seg2, seg3];
    for (let i = 1; i < windows.length; i += 1) {
      const prevEnd = windows[i - 1].seekSeconds + windows[i - 1].durationSeconds;
      assert.equal(windows[i].seekSeconds, prevEnd);
    }
  });

  it('falls back to the nominal end when the next keyframe is unknown or not ahead', () => {
    // Next-boundary probe failed: it returns the nominal boundary itself,
    // which still ends the segment where the next one nominally starts.
    assert.deepEqual(resolveSegmentWindow(10, 10, 6, 20, 100), {
      seekSeconds: 6,
      durationSeconds: 14,
    });
    // GOP longer than the segment: next keyframe is not after this start.
    assert.deepEqual(resolveSegmentWindow(10, 10, 0, 0, 100), {
      seekSeconds: 0,
      durationSeconds: 20,
    });
  });

  it('ignores a keyframe farther than one segment before the boundary', () => {
    assert.deepEqual(resolveSegmentWindow(30, 10, 5, 36, 100), {
      seekSeconds: 30,
      durationSeconds: 6,
    });
  });
});

function serveFileWithRange(fileBuffer: Buffer, contentType: string): http.Server {
  return http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': fileBuffer.length,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }
    const m = req.headers.range && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    if (m) {
      const start = Number.parseInt(m[1], 10);
      const end = m[2]
        ? Math.min(Number.parseInt(m[2], 10), fileBuffer.length - 1)
        : fileBuffer.length - 1;
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${fileBuffer.length}`,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
      });
      res.end(fileBuffer.subarray(start, end + 1));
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

interface PtsRange {
  min: number;
  max: number;
}

async function packetPtsRanges(file: string): Promise<Map<string, PtsRange>> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'packet=stream_index,pts_time,duration_time',
    '-of', 'csv=p=0',
    file,
  ]);
  const ranges = new Map<string, PtsRange>();
  for (const line of stdout.trim().split('\n')) {
    const [streamIndex, ptsRaw, durRaw] = line.split(',');
    const pts = Number.parseFloat(ptsRaw);
    if (!Number.isFinite(pts)) continue;
    const end = pts + (Number.parseFloat(durRaw) || 0);
    const current = ranges.get(streamIndex);
    if (!current) ranges.set(streamIndex, { min: pts, max: end });
    else {
      current.min = Math.min(current.min, pts);
      current.max = Math.max(current.max, end);
    }
  }
  return ranges;
}

describe('HLS segment boundaries (keyframe pre-roll must not repeat)', () => {
  let tmpDir: string;
  let servers: http.Server[] = [];
  let shutdownAddon: () => void;
  let addonBaseUrl: string;
  let videoUrl: string;
  let audioUrl: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audio-swap-hls-test-'));
    const videoFile = path.join(tmpDir, 'video.mp4');
    const audioFile = path.join(tmpDir, 'donor.m4a');

    // 35s video with keyframes every 6s; nominal HLS segments are 10s, so
    // every boundary falls between keyframes (pre-roll of 4s, then 2s).
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=35:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=35',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '144', '-keyint_min', '144',
      '-sc_threshold', '0', '-force_key_frames', 'expr:gte(t,n_forced*6)',
      '-c:a', 'aac', '-movflags', '+faststart',
      videoFile,
    ]);
    // Donor audio longer than the video: the last segment must not overrun.
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=38',
      '-c:a', 'aac', '-movflags', '+faststart',
      audioFile,
    ]);

    const videoServer = serveFileWithRange(await fs.readFile(videoFile), 'video/mp4');
    const audioServer = serveFileWithRange(await fs.readFile(audioFile), 'audio/mp4');
    const videoPort = await listenServer(videoServer);
    const audioPort = await listenServer(audioServer);
    videoUrl = `http://127.0.0.1:${videoPort}/video.mp4`;
    audioUrl = `http://127.0.0.1:${audioPort}/donor.m4a`;

    const config = loadConfig({
      PORT: '0',
      LOG_LEVEL: 'error',
      HLS_SEGMENT_DURATION: '10',
      SESSION_IDLE_MS: '5000',
      STORE_PATH: path.join(tmpDir, 'pairs.json'),
      ALLOW_PRIVATE_HOSTS: '127.0.0.1',
    });
    const instance = createApp(config, createLogger('error'));
    shutdownAddon = instance.shutdown;
    const addonServer = http.createServer(instance.app);
    const addonPort = await listenServer(addonServer);
    addonBaseUrl = `http://127.0.0.1:${addonPort}`;
    servers = [videoServer, audioServer, addonServer];
  });

  after(async () => {
    shutdownAddon();
    await Promise.all(
      servers.map((s) => new Promise<void>((r) => s.close(() => r())))
    );
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves contiguous segments with no repeated pre-roll at boundaries', async () => {
    const pairToken = encodeStreamPairToken({
      videoUrl,
      audioUrl,
      audioMode: 'replace',
      format: 'fmp4',
      audioOffsetMs: 0,
    });
    const base = `${addonBaseUrl}/hls/${encodeURIComponent(pairToken)}`;
    const playlistRes = await fetch(`${base}/playlist.m3u8`);
    assert.equal(playlistRes.status, 200);
    await playlistRes.text();

    const videoRanges: PtsRange[] = [];
    for (let i = 0; i < 4; i += 1) {
      const segRes = await fetch(`${base}/seg/${i}.ts`);
      assert.equal(segRes.status, 200);
      const segPath = path.join(tmpDir, `seg${i}.ts`);
      await fs.writeFile(segPath, Buffer.from(await segRes.arrayBuffer()));
      const ranges = await packetPtsRanges(segPath);
      const video = ranges.get('0');
      const audio = ranges.get('1');
      assert.ok(video && audio, `segment ${i} must carry video and audio`);
      // Audio starts on the same frame as the stream-copied video.
      assert.ok(
        Math.abs(video.min - audio.min) < 0.15,
        `segment ${i} A/V start mismatch: video=${video.min} audio=${audio.min}`
      );
      videoRanges.push(video);
      if (i === 3) {
        assert.ok(
          audio.max <= video.max + 0.3,
          `last segment audio overruns video: audio=${audio.max} video=${video.max}`
        );
      }
    }

    // Keyframe-to-keyframe windows: [0,6) [6,18) [18,30) [30,35), plus the
    // constant MPEG-TS timestamp offset. No overlap (repeated content) and
    // no gap (missing content) between consecutive segments.
    const expectedDurations = [6, 12, 12, 5];
    for (let i = 0; i < videoRanges.length; i += 1) {
      const duration = videoRanges[i].max - videoRanges[i].min;
      assert.ok(
        Math.abs(duration - expectedDurations[i]) < 0.6,
        `segment ${i} duration ${duration.toFixed(3)} != ~${expectedDurations[i]}`
      );
      if (i > 0) {
        const boundaryDelta = videoRanges[i].min - videoRanges[i - 1].max;
        assert.ok(
          Math.abs(boundaryDelta) < 0.15,
          `boundary ${i - 1}->${i} overlaps/gaps by ${boundaryDelta.toFixed(3)}s`
        );
      }
    }
  });
});
