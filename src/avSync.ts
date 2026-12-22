import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from './config.js';
import { buildInputNetworkArgs } from './ffmpeg.js';
import type { Logger } from './logger.js';
import { probeMediaUrl } from './probe.js';
import { tryAcquireChildProcess } from './processLimit.js';
import { assertUrlAllowed } from './ssrf.js';
import type { StreamPairConfig } from './types.js';

/**
 * Automatic A/V sync offset detection between two releases of the same title.
 *
 * Idea adapted from AIOMux (CRaulD/AIOStreams-AIOMux, AGPL-3.0): when the
 * clean video and the dubbed donor come from different cuts (extra studio
 * logo, recap, different edition), their durations differ and a constant
 * timeline offset keeps the dubbed audio out of sync for the whole file.
 * AIOMux detects that offset by correlating small grayscale frames from both
 * video tracks; this is an independent reimplementation of that idea for
 * audioswap's architecture (no AIOMux code copied — audioswap is MIT).
 *
 * Semantics: `audioTime = videoTime + offsetSec`. A positive offset means
 * the dubbed donor has extra content before the movie starts, so playback
 * seeks the audio input that much further (see buildFfmpegArgs).
 *
 * Safety rails, mirroring the rest of the codebase:
 * - only runs when the two durations actually differ (>= 0.4s), the user did
 *   not set a manual offset, and AUTO_SYNC_OFFSET is not disabled;
 * - both URLs pass the SSRF policy and ffmpeg gets the same protocol/format
 *   whitelists, headers and network timeout as playback inputs;
 * - every ffmpeg run takes a global child-process slot, has a hard timeout
 *   inside one overall budget, and its stdout is byte-capped;
 * - any failure, weak correlation, or a late checkpoint that disagrees
 *   (mid-stream cut / progressive drift) falls back to offset 0 — detection
 *   can only ever *decline* to shift, never guess.
 * - confirmed offsets are cached in memory and persisted under the audio
 *   cache dir keyed by a hash of the pair URLs (no URLs/tokens on disk).
 */

const FRAME_W = 32;
const FRAME_H = 14;
const FRAME_BYTES = FRAME_W * FRAME_H;
// Center-crop both inputs to a common 2.40:1 band before scaling so a
// cropped 2.39:1 clean release matches a letterboxed 16:9 dubbed donor.
const CROP_SCALE = `crop=iw:min(ih\\,iw/2.40):0:(ih-min(ih\\,iw/2.40))/2,scale=${FRAME_W}:${FRAME_H},format=gray`;
const PAIR_GAP_SEC = 1;
const COARSE_FPS = 4;
const FINE_FPS = 24;
const MIN_FRAME_STD = 8;
const MIN_COARSE_SCORE = 0.75;
const MIN_FINE_SCORE = 0.8;
const MIN_APPLY_OFFSET_SEC = 0.15;
const MAX_OFFSET_SEC = 180;
const MIN_DURATION_DIFF_SEC = 0.4;
const MAX_FRAME_OUTPUT_BYTES = 4 * 1024 * 1024;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;
const MAX_PERSISTED_ENTRIES = 500;

interface CacheEntry {
  offsetSec: number;
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<number>>();
const persistedByDir = new Map<string, Promise<Map<string, { offsetSec: number; at: number }>>>();

function pairKey(pair: StreamPairConfig): string {
  return createHash('sha256')
    .update(JSON.stringify([pair.videoUrl, pair.audioUrl]))
    .digest('hex')
    .slice(0, 32);
}

async function loadPersisted(
  config: AppConfig
): Promise<Map<string, { offsetSec: number; at: number }>> {
  let pending = persistedByDir.get(config.audioCacheDir);
  if (!pending) {
    pending = (async () => {
      const map = new Map<string, { offsetSec: number; at: number }>();
      try {
        const raw = await readFile(join(config.audioCacheDir, 'sync-offsets.json'), 'utf8');
        const parsed = JSON.parse(raw) as Record<string, { offsetSec?: unknown; at?: unknown }>;
        for (const [key, value] of Object.entries(parsed)) {
          const offsetSec = Number(value?.offsetSec);
          const at = Number(value?.at);
          if (Number.isFinite(offsetSec) && Math.abs(offsetSec) <= MAX_OFFSET_SEC) {
            map.set(key, { offsetSec, at: Number.isFinite(at) ? at : 0 });
          }
        }
      } catch {
        // Missing/corrupt file: start empty, persistence is best effort.
      }
      return map;
    })();
    persistedByDir.set(config.audioCacheDir, pending);
  }
  return pending;
}

async function persistOffset(
  config: AppConfig,
  key: string,
  offsetSec: number,
  logger: Logger
): Promise<void> {
  try {
    const map = await loadPersisted(config);
    map.set(key, { offsetSec, at: Date.now() });
    if (map.size > MAX_PERSISTED_ENTRIES) {
      const oldest = [...map.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [stale] of oldest.slice(0, map.size - MAX_PERSISTED_ENTRIES)) {
        map.delete(stale);
      }
    }
    await mkdir(config.audioCacheDir, { recursive: true });
    const file = join(config.audioCacheDir, 'sync-offsets.json');
    const tmp = `${file}.part-${process.pid}-${randomBytes(6).toString('hex')}`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(map)), 'utf8');
    await rename(tmp, file);
  } catch (err) {
    logger.debug('Auto-sync offset persist failed', { error: (err as Error).message });
  }
}

interface Frame {
  values: Float32Array;
  std: number;
}

function splitFrames(buf: Buffer): Frame[] {
  const frames: Frame[] = [];
  const count = Math.floor(buf.length / FRAME_BYTES);
  for (let i = 0; i < count; i += 1) {
    const base = i * FRAME_BYTES;
    let sum = 0;
    for (let j = 0; j < FRAME_BYTES; j += 1) sum += buf[base + j];
    const mean = sum / FRAME_BYTES;
    const values = new Float32Array(FRAME_BYTES);
    let varSum = 0;
    for (let j = 0; j < FRAME_BYTES; j += 1) {
      const d = buf[base + j] - mean;
      values[j] = d;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / FRAME_BYTES);
    if (std > 0) {
      const inv = 1 / (std * Math.sqrt(FRAME_BYTES));
      for (let j = 0; j < FRAME_BYTES; j += 1) values[j] *= inv;
    }
    frames.push({ values, std });
  }
  return frames;
}

function frameScore(a: Frame, b: Frame): number {
  if (a.std < MIN_FRAME_STD || b.std < MIN_FRAME_STD) return -1;
  let sum = 0;
  for (let i = 0; i < FRAME_BYTES; i += 1) sum += a.values[i] * b.values[i];
  return sum;
}

/** Best position of the reference frame pair inside the candidate frames. */
function bestMatch(
  refs: readonly Frame[],
  candidates: readonly Frame[],
  gapFrames: number
): { index: number; score: number } {
  const usePair = refs.length >= 2 && refs[1].std >= MIN_FRAME_STD && gapFrames > 0;
  let bestIndex = -1;
  let bestScore = -1;
  const maxStart = usePair ? candidates.length - 1 - gapFrames : candidates.length - 1;
  for (let i = 0; i <= maxStart; i += 1) {
    const first = frameScore(refs[0], candidates[i]);
    if (first < 0) continue;
    const score = usePair
      ? (first + frameScore(refs[1], candidates[i + gapFrames])) / 2
      : first;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return { index: bestIndex, score: bestScore };
}

async function extractFrames(
  url: string,
  headers: Record<string, string> | undefined,
  startSec: number,
  durationSec: number,
  fps: number,
  maxFrames: number | undefined,
  timeoutMs: number,
  config: AppConfig
): Promise<Frame[]> {
  const target = await assertUrlAllowed(url, config);
  const releaseSlot = tryAcquireChildProcess(config.maxChildProcesses);
  if (!releaseSlot) throw new Error('child process limit reached');
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-flags2', 'fast', '-skip_loop_filter', 'all',
    ...buildInputNetworkArgs(target.href, config, headers),
    '-ss', Math.max(0, startSec).toFixed(3),
    '-t', Math.max(0.5, durationSec).toFixed(3),
    '-i', target.href,
    '-an', '-sn', '-dn',
    '-vf', `fps=${fps},${CROP_SCALE}`,
    ...(maxFrames ? ['-frames:v', String(maxFrames)] : []),
    '-f', 'rawvideo',
    'pipe:1',
  ];
  try {
    const buf = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(Buffer.concat(chunks, total));
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new Error('auto-sync ffmpeg timeout'));
      }, timeoutMs);
      timer.unref();
      child.stdout.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total > MAX_FRAME_OUTPUT_BYTES) {
          child.kill('SIGKILL');
          finish(new Error('auto-sync output limit exceeded'));
        }
      });
      child.once('error', (err) => finish(err));
      child.once('close', (code) => {
        if (code === 0 && total >= FRAME_BYTES) finish();
        else finish(new Error(`auto-sync ffmpeg exited ${code} (${total} bytes)`));
      });
    });
    return splitFrames(buf);
  } finally {
    releaseSlot();
  }
}

function probeTime(videoDur: number, audioDur: number, fraction: number): number {
  const minDur = Math.min(videoDur, audioDur);
  if (minDur <= 30) return Math.max(2, minDur * fraction);
  const margin = Math.min(90, minDur * 0.15);
  return Math.max(margin, Math.min(minDur - margin, minDur * fraction));
}

async function referencePair(
  pair: StreamPairConfig,
  atSec: number,
  timeoutMs: number,
  config: AppConfig
): Promise<Frame[] | null> {
  // Same fps filter as the fine pass so bucket rounding cancels out.
  const need = Math.round(PAIR_GAP_SEC * FINE_FPS) + 1;
  const frames = await extractFrames(
    pair.videoUrl, pair.videoHeaders, atSec, PAIR_GAP_SEC + 0.5, FINE_FPS, need, timeoutMs, config
  );
  if (frames.length === 0 || frames[0].std < MIN_FRAME_STD) return null;
  const second = frames[need - 1];
  return second && second.std >= MIN_FRAME_STD ? [frames[0], second] : [frames[0]];
}

interface Detection {
  offsetSec: number;
  confirmed: boolean;
}

async function detectOffset(
  pair: StreamPairConfig,
  videoDur: number,
  audioDur: number,
  config: AppConfig,
  logger: Logger
): Promise<Detection> {
  const deadline = Date.now() + config.autoSyncTimeoutMs;
  const remaining = () => Math.max(250, deadline - Date.now());
  const expectedOffset = audioDur - videoDur;

  for (const fraction of [0.25, 0.45]) {
    if (Date.now() >= deadline - 500) break;
    const refTime = probeTime(videoDur, audioDur, fraction);

    // Search windows in donor time around offset 0 and around the duration
    // difference (extra intro/recap vs extra credits). One merged window
    // when they overlap.
    const radius = 8;
    const centers = [0, expectedOffset];
    const windows: Array<{ start: number; duration: number }> = [];
    for (const center of centers) {
      const start = Math.max(0, refTime + center - radius);
      const end = Math.min(audioDur, refTime + center + radius + PAIR_GAP_SEC + 1);
      if (end - start < 2) continue;
      const overlap = windows.find((w) => start <= w.start + w.duration);
      if (overlap) {
        overlap.duration = Math.max(overlap.start + overlap.duration, end) - overlap.start;
      } else {
        windows.push({ start, duration: end - start });
      }
    }
    if (windows.length === 0) continue;

    let refs: Frame[] | null;
    let candidateLists: Frame[][];
    try {
      const [ref, ...lists] = await Promise.all([
        referencePair(pair, refTime, remaining(), config),
        ...windows.map((w) =>
          extractFrames(
            pair.audioUrl, pair.audioHeaders, w.start, w.duration,
            COARSE_FPS, undefined, remaining(), config
          )
        ),
      ]);
      refs = ref;
      candidateLists = lists;
    } catch (err) {
      // Audio-only donor, dead origin, slot limit: decline, do not guess.
      logger.debug('Auto-sync frame extraction failed', { error: (err as Error).message });
      return { offsetSec: 0, confirmed: false };
    }
    if (!refs) continue;

    let bestTime = 0;
    let bestScore = -1;
    for (let w = 0; w < windows.length; w += 1) {
      const match = bestMatch(refs, candidateLists[w], Math.round(PAIR_GAP_SEC * COARSE_FPS));
      if (match.index >= 0 && match.score > bestScore) {
        bestScore = match.score;
        bestTime = windows[w].start + match.index / COARSE_FPS;
      }
    }
    if (bestScore < MIN_COARSE_SCORE) continue;

    // Fine refinement at 24fps around the coarse match.
    let offset = bestTime - refTime;
    let score = bestScore;
    if (Date.now() < deadline - 300) {
      try {
        const fineStart = Math.max(0, bestTime - 0.85);
        const fine = await extractFrames(
          pair.audioUrl, pair.audioHeaders, fineStart, 0.85 * 2 + PAIR_GAP_SEC + 0.5,
          FINE_FPS, undefined, remaining(), config
        );
        const match = bestMatch(refs, fine, Math.round(PAIR_GAP_SEC * FINE_FPS));
        if (match.index >= 0 && match.score >= MIN_FINE_SCORE) {
          offset = fineStart + match.index / FINE_FPS - refTime;
          score = match.score;
        }
      } catch {
        // Keep the coarse match.
      }
    }
    if (score < MIN_FINE_SCORE || Math.abs(offset) > MAX_OFFSET_SEC) continue;

    // Late checkpoint: a constant offset must still hold near the end.
    // Disagreement means a mid-stream cut or progressive drift (different
    // fps/duration), where shifting the whole file would make things worse.
    const minDur = Math.min(videoDur, audioDur);
    const lateTime = Math.min(
      probeTime(videoDur, audioDur, 0.75),
      Math.min(videoDur, audioDur - offset) - PAIR_GAP_SEC - 2.5
    );
    if (
      minDur >= 18 &&
      lateTime - refTime >= Math.min(8, minDur * 0.25) &&
      Date.now() < deadline - 800
    ) {
      try {
        const lateStart = Math.max(0, lateTime + offset - 1.6);
        const [lateRefs, lateCandidates] = await Promise.all([
          referencePair(pair, lateTime, remaining(), config),
          extractFrames(
            pair.audioUrl, pair.audioHeaders, lateStart, 1.6 * 2 + PAIR_GAP_SEC + 0.5,
            FINE_FPS, undefined, remaining(), config
          ),
        ]);
        const richScene =
          lateRefs !== null &&
          lateRefs.every((f) => f.std >= 14) &&
          lateCandidates.some((f) => f.std >= 14);
        if (richScene && lateRefs) {
          const match = bestMatch(lateRefs, lateCandidates, Math.round(PAIR_GAP_SEC * FINE_FPS));
          const lateOffset =
            match.index >= 0 ? lateStart + match.index / FINE_FPS - lateTime : Number.NaN;
          const drifted =
            match.index >= 0 &&
            match.score >= MIN_COARSE_SCORE &&
            Math.abs(lateOffset - offset) > 0.5;
          const cutBroken = match.score < 0.58;
          if (drifted || cutBroken) {
            logger.warn('Auto-sync: late checkpoint disagrees (cut/drift); not shifting', {
              offsetSec: Math.round(offset * 1000) / 1000,
              lateOffsetSec: Number.isFinite(lateOffset)
                ? Math.round(lateOffset * 1000) / 1000
                : null,
            });
            return { offsetSec: 0, confirmed: false };
          }
        }
      } catch {
        // Fail open with the confirmed early offset.
      }
    }

    const rounded = Math.round(offset * 1000) / 1000;
    const applied = Math.abs(rounded) < MIN_APPLY_OFFSET_SEC ? 0 : rounded;
    logger.info('Auto-sync offset detected', {
      offsetSec: applied,
      confidence: Math.round(score * 1000) / 1000,
      videoDurationSec: Math.round(videoDur * 100) / 100,
      audioDurationSec: Math.round(audioDur * 100) / 100,
    });
    return { offsetSec: applied, confirmed: true };
  }

  logger.debug('Auto-sync could not confirm an offset; using 0');
  return { offsetSec: 0, confirmed: false };
}

/**
 * Resolves the automatic sync offset for a pair, in seconds
 * (`audioTime = videoTime + offset`). Never throws: every failure path
 * returns 0, which is exactly the pre-auto-sync behavior.
 */
export async function resolveAutoSyncOffsetSeconds(
  pair: StreamPairConfig,
  config: AppConfig,
  logger: Logger
): Promise<number> {
  if (!config.autoSyncEnabled) return 0;
  if (pair.audioMode === 'original') return 0;
  // A manual offset is the user's explicit correction; never stack auto on it.
  if (pair.audioOffsetMs !== 0) return 0;
  if (pair.videoUrl === pair.audioUrl) return 0;

  const key = pairKey(pair);
  const cached = memoryCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.offsetSec;
  const pending = inflight.get(key);
  if (pending) return pending;

  const task = (async (): Promise<number> => {
    try {
      const persisted = await loadPersisted(config);
      const saved = persisted.get(key);
      if (saved) {
        memoryCache.set(key, { offsetSec: saved.offsetSec, expiresAt: Date.now() + CACHE_TTL_MS });
        return saved.offsetSec;
      }

      const [videoProbe, audioProbe] = await Promise.all([
        probeMediaUrl(pair.videoUrl, config, logger, pair.videoHeaders),
        probeMediaUrl(pair.audioUrl, config, logger, pair.audioHeaders),
      ]);
      const videoDur = videoProbe.durationSeconds;
      const audioDur = audioProbe.durationSeconds;
      if (
        !videoProbe.hasVideo ||
        !audioProbe.hasVideo ||
        videoDur < 6 ||
        audioDur < 6 ||
        Math.abs(audioDur - videoDur) < MIN_DURATION_DIFF_SEC
      ) {
        // Same cut (or audio-only donor): nothing to detect, no ffmpeg spent.
        memoryCache.set(key, { offsetSec: 0, expiresAt: Date.now() + CACHE_TTL_MS });
        return 0;
      }

      const { offsetSec, confirmed } = await detectOffset(
        pair, videoDur, audioDur, config, logger
      );
      memoryCache.set(key, {
        offsetSec,
        expiresAt: Date.now() + (confirmed ? CACHE_TTL_MS : NEGATIVE_TTL_MS),
      });
      if (confirmed) void persistOffset(config, key, offsetSec, logger);
      return offsetSec;
    } catch (err) {
      logger.debug('Auto-sync resolution failed; using 0', { error: (err as Error).message });
      memoryCache.set(key, { offsetSec: 0, expiresAt: Date.now() + NEGATIVE_TTL_MS });
      return 0;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}

/** Clears auto-sync caches (admin cache-clear). Returns entries removed. */
export async function clearAutoSyncCache(config: AppConfig): Promise<number> {
  const count = memoryCache.size;
  memoryCache.clear();
  persistedByDir.delete(config.audioCacheDir);
  await unlink(join(config.audioCacheDir, 'sync-offsets.json')).catch(() => undefined);
  return count;
}
