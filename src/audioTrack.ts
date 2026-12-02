import { spawn } from 'node:child_process';
import type { AppConfig } from './config.js';
import type { Logger } from './logger.js';

export interface AudioTrackInfo {
  index: number;
  language: string;
  title: string;
  channels?: number;
}

interface CacheEntry {
  expiresAt: number;
  index: number | undefined;
}

const trackCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<number | undefined>>();
const CACHE_TTL_MS = 10 * 60 * 1000;

function normalize(value: string | undefined): string {
  return (value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim();
}

/** Mirrors MeuStreamMux's audioPriority: PT-BR > generic PT > PT-PT > other. */
export function audioTrackPriority(track: AudioTrackInfo): number {
  const language = normalize(track.language).replaceAll('_', '-');
  const title = normalize(track.title);
  if (/commentary|comentario|audiodescri/.test(title)) return 0;
  if (
    language === 'pt-br' ||
    language === 'por-br' ||
    language === 'pb' ||
    /brasil|brazil|pt[- ]?br|🇧🇷/.test(title)
  ) {
    return 5;
  }
  if (language === 'pt-pt' || /portugal|🇵🇹/.test(title)) return 3;
  if (/^(por|pt|portuguese|portugues)$/.test(language) || /portugues/.test(title)) return 4;
  if (language) return 1;
  return 0;
}

export function pickBestAudioTrack(tracks: AudioTrackInfo[]): AudioTrackInfo | undefined {
  return [...tracks].sort(
    (a, b) => audioTrackPriority(b) - audioTrackPriority(a) || a.index - b.index
  )[0];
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

function probeTracks(
  url: string,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<AudioTrackInfo[]> {
  const args = [
    '-v', 'error',
    '-rw_timeout', String(config.upstreamTimeoutMs * 1000),
    '-user_agent', headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent,
    '-protocol_whitelist', 'http,https,tcp,tls,crypto,httpproxy',
    '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpegts,mpeg,avi,flv,hls',
  ];
  const formatted = ffprobeHeadersArg(headers);
  if (formatted) args.push('-headers', formatted);
  args.push(
    '-select_streams', 'a',
    '-show_entries', 'stream=index,channels:stream_tags=language,title',
    '-of', 'json',
    url
  );

  return new Promise((resolve, reject) => {
    const child = spawn(config.ffprobePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`ffprobe audio-track timeout after ${config.upstreamTimeoutMs}ms`));
    }, config.upstreamTimeoutMs + 2000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-1000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as {
          streams?: Array<{
            index?: number;
            channels?: number;
            tags?: { language?: string; title?: string };
          }>;
        };
        const tracks = (parsed.streams || [])
          .filter((stream) => typeof stream.index === 'number')
          .map((stream) => ({
            index: stream.index as number,
            language: stream.tags?.language || '',
            title: stream.tags?.title || '',
            channels: stream.channels,
          }));
        resolve(tracks);
      } catch (err) {
        reject(new Error(`Failed to parse audio tracks: ${(err as Error).message}`));
      }
    });
  });
}

/**
 * Returns the absolute FFmpeg stream index of the best audio track, e.g. 2 for
 * `-map 1:2`. Falls back to undefined (first audio track) when probes fail.
 */
export async function selectAudioTrackIndex(
  url: string,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<number | undefined> {
  const cacheKey = `${url}|${JSON.stringify(headers || {})}`;
  const cached = trackCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.index;

  const pending = inflight.get(cacheKey);
  if (pending) return pending;

  const task = (async () => {
    try {
      const tracks = await probeTracks(url, config, logger, headers);
      const best = pickBestAudioTrack(tracks);
      trackCache.set(cacheKey, {
        expiresAt: Date.now() + CACHE_TTL_MS,
        index: best?.index,
      });
      return best?.index;
    } catch (err) {
      logger.debug('Audio track probe failed', { error: (err as Error).message });
      trackCache.set(cacheKey, { expiresAt: Date.now() + 60_000, index: undefined });
      return undefined;
    } finally {
      inflight.delete(cacheKey);
    }
  })();

  inflight.set(cacheKey, task);
  return task;
}

/** Clears cached audio-track probes (used by the admin cache-clear button). */
export function clearAudioTrackCache(): number {
  const count = trackCache.size;
  trackCache.clear();
  return count;
}
