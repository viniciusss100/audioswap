import { spawn } from 'node:child_process';
import type { AppConfig } from './config.js';
import type { Logger } from './logger.js';
import type { ProbeResult } from './types.js';

interface CacheEntry {
  expiresAt: number;
  result: ProbeResult;
}

const probeCache = new Map<string, CacheEntry>();
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;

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

function ffprobeHeadersArg(headers?: Record<string, string>): string | null {
  if (!headers) return null;
  const entries = Object.entries(headers).filter(
    ([key, value]) =>
      /^(authorization|cookie|referer|user-agent|origin|x-[a-z0-9-]+)$/i.test(key.trim()) &&
      typeof value === 'string' &&
      value.length <= 8192 &&
      !/[\r\n\0]/.test(value)
  );
  if (entries.length === 0) return null;
  return entries.map(([key, value]) => `${key}: ${value}`).join('\r\n') + '\r\n';
}

function probeCacheKey(url: string, headers?: Record<string, string>): string {
  return headers && Object.keys(headers).length > 0 ? `${url}|${JSON.stringify(headers)}` : url;
}

/**
 * Probes an external media URL using ffprobe without downloading the whole file.
 * Uses HTTP Range requests / partial header reads with strict network timeouts.
 * `headers` come from the upstream add-on's behaviorHints.proxyHeaders.request,
 * which some local/self-hosted add-ons require.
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
    return cached.result;
  }

  const rwTimeoutUs = String(config.upstreamTimeoutMs * 1000);
  const args = [
    '-v', 'error',
    '-rw_timeout', rwTimeoutUs,
    '-user_agent', headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent,
  ];
  const formattedHeaders = ffprobeHeadersArg(headers);
  if (formattedHeaders) {
    args.push('-headers', formattedHeaders);
  }
  args.push(
    '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,duration',
    '-of', 'json',
    url
  );

  const result = await new Promise<ProbeResult>((resolve, reject) => {
    const child = spawn(config.ffprobePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`ffprobe timeout after ${config.upstreamTimeoutMs}ms for URL`));
    }, config.upstreamTimeoutMs + 2000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        logger.warn('ffprobe failed', { code, stderr: stderr.slice(0, 500) });
        reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim() || 'unknown error'}`));
        return;
      }

      try {
        const parsed = JSON.parse(stdout) as FfprobeJson;
        const streams = parsed.streams || [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        const audioStream = streams.find((s) => s.codec_type === 'audio');

        const formatDur = Number.parseFloat(parsed.format?.duration || '0');
        const streamDur = Number.parseFloat(videoStream?.duration || audioStream?.duration || '0');
        const durationSeconds = Number.isFinite(formatDur) && formatDur > 0
          ? formatDur
          : (Number.isFinite(streamDur) && streamDur > 0 ? streamDur : 0);

        const probeResult: ProbeResult = {
          durationSeconds,
          formatName: parsed.format?.format_name || 'unknown',
          videoCodec: videoStream?.codec_name || null,
          audioCodec: audioStream?.codec_name || null,
          hasVideo: Boolean(videoStream),
          hasAudio: Boolean(audioStream),
        };
        resolve(probeResult);
      } catch (err) {
        reject(new Error(`Failed to parse ffprobe output: ${(err as Error).message}`));
      }
    });
  });

  probeCache.set(cacheKey, {
    expiresAt: Date.now() + PROBE_CACHE_TTL_MS,
    result,
  });

  return result;
}

/**
 * Checks whether an upstream URL is reachable and supports HTTP Range requests.
 */
export async function checkUpstreamRangeSupport(
  url: string,
  config: AppConfig,
  headers?: Record<string, string>
): Promise<{ ok: boolean; status: number; acceptRanges: string | null; contentLength: number | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);

  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: {
        'User-Agent': headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent,
        ...(headers || {}),
      },
      signal: controller.signal,
    });
    const acceptRanges = res.headers.get('accept-ranges');
    const contentLengthHeader = res.headers.get('content-length');
    const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : null;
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
