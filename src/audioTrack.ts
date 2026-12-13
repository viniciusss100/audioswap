import type { AppConfig } from './config.js';
import { buildFfprobeNetworkArgs } from './ffmpeg.js';
import { runFfprobe } from './ffprobe.js';
import type { Logger } from './logger.js';
import { assertUrlAllowed } from './ssrf.js';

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

async function probeTracks(
  url: string,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<AudioTrackInfo[]> {
  const target = await assertUrlAllowed(url, config);
  const args = [
    '-v', 'error',
    ...buildFfprobeNetworkArgs(target.href, config, headers),
    '-select_streams', 'a',
    '-show_entries', 'stream=index,channels:stream_tags=language,title',
    '-of', 'json',
    target.href,
  ];
  const { code, stdout, stderr } = await runFfprobe(args, config);
  if (code !== 0) {
    throw new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`);
  }
  try {
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        index?: number;
        channels?: number;
        tags?: { language?: string; title?: string };
      }>;
    };
    return (parsed.streams || [])
      .filter((stream) => typeof stream.index === 'number')
      .map((stream) => ({
        index: stream.index as number,
        language: stream.tags?.language || '',
        title: stream.tags?.title || '',
        channels: stream.channels,
      }));
  } catch (err) {
    throw new Error(`Failed to parse audio tracks: ${(err as Error).message}`);
  }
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
