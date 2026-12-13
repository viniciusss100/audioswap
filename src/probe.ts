import type { AppConfig } from './config.js';
import { buildFfprobeNetworkArgs } from './ffmpeg.js';
import { runFfprobe } from './ffprobe.js';
import type { Logger } from './logger.js';
import { assertUrlAllowed, fetchWithSsrfGuard } from './ssrf.js';
import type { ProbeResult } from './types.js';

interface CacheEntry {
  expiresAt: number;
  result?: ProbeResult;
  error?: string;
}

const probeCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ProbeResult>>();
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_NEGATIVE_TTL_MS = 30 * 1000;

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  duration?: string;
}

interface FfprobeJson {
  format?: {
    duration?: string;
    format_name?: string;
  };
  streams?: FfprobeStream[];
}

function probeCacheKey(url: string, headers?: Record<string, string>): string {
  return headers && Object.keys(headers).length > 0 ? `${url}|${JSON.stringify(headers)}` : url;
}

/**
 * Probes an external media URL using ffprobe without downloading the whole file.
 * The URL is validated against the SSRF policy (DNS included) before spawning,
 * concurrent probes of the same URL share one ffprobe, and failures are
 * negatively cached briefly so a dead origin is not hammered.
 */
export async function probeMediaUrl(
  url: string,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<ProbeResult> {
  const cacheKey = probeCacheKey(url, headers);
  const cached = probeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.result) return cached.result;
    throw new Error(cached.error || 'ffprobe failed (cached)');
  }
  const pending = inflight.get(cacheKey);
  if (pending) return pending;

  const task = (async (): Promise<ProbeResult> => {
    const target = await assertUrlAllowed(url, config);
    const args = [
      '-v', 'error',
      ...buildFfprobeNetworkArgs(target.href, config, headers),
      '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,duration',
      '-of', 'json',
      target.href,
    ];
    const { code, stdout, stderr } = await runFfprobe(args, config);
    if (code !== 0) {
      logger.warn('ffprobe failed', { code, stderr: stderr.slice(0, 500) });
      throw new Error(`ffprobe exited with code ${code}: ${stderr.trim() || 'unknown error'}`);
    }
    let parsed: FfprobeJson;
    try {
      parsed = JSON.parse(stdout) as FfprobeJson;
    } catch (err) {
      throw new Error(`Failed to parse ffprobe output: ${(err as Error).message}`);
    }
    const streams = parsed.streams || [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const formatDur = Number.parseFloat(parsed.format?.duration || '0');
    const streamDur = Number.parseFloat(videoStream?.duration || audioStream?.duration || '0');
    const durationSeconds =
      Number.isFinite(formatDur) && formatDur > 0
        ? formatDur
        : Number.isFinite(streamDur) && streamDur > 0
          ? streamDur
          : 0;
    return {
      durationSeconds,
      formatName: parsed.format?.format_name || 'unknown',
      videoCodec: videoStream?.codec_name || null,
      audioCodec: audioStream?.codec_name || null,
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream),
    };
  })();

  inflight.set(cacheKey, task);
  try {
    const result = await task;
    probeCache.set(cacheKey, { expiresAt: Date.now() + PROBE_CACHE_TTL_MS, result });
    return result;
  } catch (err) {
    probeCache.set(cacheKey, {
      expiresAt: Date.now() + PROBE_NEGATIVE_TTL_MS,
      error: (err as Error).message,
    });
    throw err;
  } finally {
    inflight.delete(cacheKey);
  }
}

/**
 * Checks whether an upstream URL is reachable and supports HTTP Range requests.
 * Redirects are followed manually with SSRF revalidation on every hop.
 */
export async function checkUpstreamRangeSupport(
  url: string,
  config: AppConfig,
  headers?: Record<string, string>
): Promise<{ ok: boolean; status: number; acceptRanges: string | null; contentLength: number | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
  try {
    const { response: res } = await fetchWithSsrfGuard(
      url,
      {
        method: 'HEAD',
        headers: {
          'User-Agent': headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent,
          ...(headers || {}),
        },
        signal: controller.signal,
      },
      config
    );
    const acceptRanges = res.headers.get('accept-ranges');
    const contentLengthHeader = res.headers.get('content-length');
    const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : null;
    await res.body?.cancel().catch(() => undefined);
    return {
      ok: res.ok,
      status: res.status,
      acceptRanges,
      contentLength: Number.isFinite(contentLength) ? contentLength : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Clears cached ffprobe results (used by the admin cache-clear button). */
export function clearProbeCache(): number {
  const count = probeCache.size;
  probeCache.clear();
  return count;
}
