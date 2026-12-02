import { spawn } from 'node:child_process';
import type { AppConfig } from './config.js';
import type { Logger } from './logger.js';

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
const FFMPEG_FORMAT_WHITELIST =
  'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpegts,mpeg,avi,flv,hls';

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

function ffprobeHeadersArg(headers?: Record<string, string>): string | null {
  if (!headers) return null;
  const allowed = Object.entries(headers).filter(
    ([name, value]) =>
      /^(authorization|cookie|referer|user-agent|origin|x-[a-z0-9-]+)$/i.test(name) &&
      typeof value === 'string' &&
      value.length <= 8192 &&
      !/[\r\n\0]/.test(value)
  );
  if (allowed.length === 0) return null;
  return allowed.map(([name, value]) => `${name}: ${value}`).join('\r\n') + '\r\n';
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
  const args = [
    '-v', 'error',
    '-rw_timeout', String(timeoutMs * 1000),
    '-user_agent', headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent,
    '-protocol_whitelist', 'http,https,tcp,tls,crypto,httpproxy',
    '-format_whitelist', FFMPEG_FORMAT_WHITELIST,
    '-select_streams', 'v:0',
    '-skip_frame', 'nokey',
    '-read_intervals', `${target.toFixed(3)}%+#1`,
    '-show_entries', 'frame=pts_time',
    '-of', 'csv=p=0',
  ];
  const formattedHeaders = ffprobeHeadersArg(headers);
  if (formattedHeaders) args.push('-headers', formattedHeaders);
  args.push(url);

  const promise = new Promise<number>((resolve) => {
    let output = '';
    let settled = false;
    const finish = (keyframe: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (keyframe !== null && keyframe >= 0 && keyframe <= target + 0.001) {
        remember(cacheKey, keyframe);
        resolve(keyframe);
      } else {
        resolve(target);
      }
    };

    const child = spawn(config.ffprobePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, timeoutMs + 2_000);

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', () => undefined);
    child.on('error', (err) => {
      logger.debug('Keyframe probe spawn failed', { error: err.message });
      finish(null);
    });
    child.on('close', () => {
      const keyframe = pickKeyframeAtOrBefore(output, target);
      if (keyframe !== null && keyframe < target - 0.05) {
        logger.debug('Snapped segment start to video keyframe', {
          requested: target,
          keyframe,
        });
      }
      finish(keyframe);
    });
  });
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
