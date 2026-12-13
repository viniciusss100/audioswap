import type { AppConfig } from './config.js';
import { buildFfprobeNetworkArgs } from './ffmpeg.js';
import { runFfprobe } from './ffprobe.js';
import type { Logger } from './logger.js';
import { assertUrlAllowed } from './ssrf.js';

/**
 * Keyframe-aware seeking for on-demand HLS segments.
 *
 * With `-c:v copy`, `-ss N` before the input can only start at the previous
 * keyframe. If the audio input is seeked to exactly N, the segment's first
 * video packet and first audio packet get different timestamps (the video
 * "pre-roll" gap), which is perceived as audio desync right after each segment
 * boundary. Seeking both inputs to the same keyframe keeps A/V locked.
 *
 * `ffprobe -read_intervals N%+#1 -skip_frame nokey` seeks to the keyframe at or
 * before N and reads only the index + that keyframe, so the lookup is cheap
 * (a few hundred KB) compared to the segment itself.
 */

const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 4096;

interface CacheEntry {
  keyframe: number;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<number>>();

function remember(key: string, keyframe: number): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.delete(key);
  cache.set(key, { keyframe, expiresAt: Date.now() + CACHE_TTL_MS });
}

/**
 * Parses ffprobe `frame=pts_time` CSV output and returns the greatest keyframe
 * timestamp that is not after `seconds`. Exposed for unit tests.
 */
export function pickKeyframeAtOrBefore(output: string, seconds: number): number | null {
  let best: number | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/,$/, '');
    if (!line) continue;
    const value = Number.parseFloat(line);
    if (!Number.isFinite(value) || value < 0) continue;
    if (value > seconds + 0.001) continue;
    if (best === null || value > best) best = value;
  }
  return best;
}

/**
 * Returns the timestamp of the video keyframe at or before `seconds`.
 * Falls back to `seconds` when the lookup fails, so playback keeps working
 * (with the old, slightly less accurate behavior) for unusual containers.
 */
export async function findVideoKeyframeAtOrBefore(
  url: string,
  seconds: number,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<number> {
  const target = Math.max(0, seconds);
  if (target < 0.5) return target;
  // Only direct HTTP(S) files can be seeked this way. HLS ladders are already
  // segmented and a non-HTTP source cannot be probed with ffprobe.
  if (!/^https?:\/\//i.test(url) || /\.m3u8(?:\?|$)/i.test(url)) return target;

  const cacheKey = `${url}|${target.toFixed(3)}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.keyframe;

  const pending = inflight.get(cacheKey);
  if (pending) return pending;

  // The index lookup must stay fast: it runs before every segment request.
  const timeoutMs = Math.min(config.upstreamTimeoutMs, 6_000);
  const promise = (async (): Promise<number> => {
    try {
      const urlTarget = await assertUrlAllowed(url, config);
      const args = [
        '-v', 'error',
        ...buildFfprobeNetworkArgs(urlTarget.href, config, headers, timeoutMs),
        '-select_streams', 'v:0',
        '-skip_frame', 'nokey',
        '-read_intervals', `${target.toFixed(3)}%+#1`,
        '-show_entries', 'frame=pts_time',
        '-of', 'csv=p=0',
        urlTarget.href,
      ];
      const { stdout } = await runFfprobe(args, config, timeoutMs);
      const keyframe = pickKeyframeAtOrBefore(stdout, target);
      if (keyframe !== null && keyframe >= 0 && keyframe <= target + 0.001) {
        if (keyframe < target - 0.05) {
          logger.debug('Snapped segment start to video keyframe', { requested: target, keyframe });
        }
        remember(cacheKey, keyframe);
        return keyframe;
      }
      return target;
    } catch (err) {
      logger.debug('Keyframe probe failed', { error: (err as Error).message });
      return target;
    }
  })();
  inflight.set(cacheKey, promise);
  promise.finally(() => inflight.delete(cacheKey));
  return promise;
}

export function clearKeyframeCache(): number {
  const cleared = cache.size;
  cache.clear();
  inflight.clear();
  return cleared;
}
