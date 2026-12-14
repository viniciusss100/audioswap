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
  /** First packet timestamp of the track within its file, in seconds. */
  startTime?: number;
}

export interface AudioTrackSelection {
  index: number;
  /**
   * Track start relative to the file's format start (audioStart - formatStart).
   * The remote input preserves this offset, but the locally extracted audio
   * file has format start == track start, so ffmpeg would subtract it and
   * shift the dubbed audio early by this amount unless it is re-applied as
   * -itsoffset. Measured: a 1.5s relative start made local playback 1.5s
   * early while the same pair streamed remotely was in sync.
   */
  relativeStartSeconds: number;
}

interface CacheEntry {
  expiresAt: number;
  selection: AudioTrackSelection | undefined;
}

const trackCache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<AudioTrackSelection | undefined>>();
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
): Promise<{ tracks: AudioTrackInfo[]; formatStartTime: number }> {
  const target = await assertUrlAllowed(url, config);
  const args = [
    '-v', 'error',
    ...buildFfprobeNetworkArgs(target.href, config, headers),
    '-select_streams', 'a',
    '-show_entries', 'format=start_time:stream=index,channels,start_time:stream_tags=language,title',
    '-of', 'json',
    target.href,
  ];
  const { code, stdout, stderr } = await runFfprobe(args, config);
  if (code !== 0) {
    throw new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`);
  }
  try {
    const parsed = JSON.parse(stdout) as {
      format?: { start_time?: string };
      streams?: Array<{
        index?: number;
        channels?: number;
        start_time?: string;
        tags?: { language?: string; title?: string };
      }>;
    };
    const formatStart = Number.parseFloat(parsed.format?.start_time || '0');
    return {
      formatStartTime: Number.isFinite(formatStart) ? formatStart : 0,
      tracks: (parsed.streams || [])
        .filter((stream) => typeof stream.index === 'number')
        .map((stream) => {
          const start = Number.parseFloat(stream.start_time || '');
          return {
            index: stream.index as number,
            language: stream.tags?.language || '',
            title: stream.tags?.title || '',
            channels: stream.channels,
            startTime: Number.isFinite(start) ? start : undefined,
          };
        }),
    };
  } catch (err) {
    throw new Error(`Failed to parse audio tracks: ${(err as Error).message}`);
  }
}

/**
 * Returns the best audio track (absolute FFmpeg stream index, e.g. 2 for
 * `-map 1:2`) plus its start offset relative to the file timeline. Falls
 * back to undefined (first audio track, no offset) when probes fail.
 */
export async function selectAudioTrackInfo(
  url: string,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<AudioTrackSelection | undefined> {
  const cacheKey = `${url}|${JSON.stringify(headers || {})}`;
  const cached = trackCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.selection;

  const pending = inflight.get(cacheKey);
  if (pending) return pending;

  const task = (async (): Promise<AudioTrackSelection | undefined> => {
    try {
      const { tracks, formatStartTime } = await probeTracks(url, config, logger, headers);
      const best = pickBestAudioTrack(tracks);
      // Clamp to a sane range: a relative start beyond this is a broken
      // container, not a real intro offset, and shifting by it would be worse.
      const relative =
        best?.startTime !== undefined
          ? Math.max(-5, Math.min(30, best.startTime - formatStartTime))
          : 0;
      const selection =
        best !== undefined ? { index: best.index, relativeStartSeconds: relative } : undefined;
      trackCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, selection });
      return selection;
    } catch (err) {
      logger.debug('Audio track probe failed', { error: (err as Error).message });
      trackCache.set(cacheKey, { expiresAt: Date.now() + 60_000, selection: undefined });
      return undefined;
    } finally {
      inflight.delete(cacheKey);
    }
  })();

  inflight.set(cacheKey, task);
  return task;
}

export async function selectAudioTrackIndex(
  url: string,
  config: AppConfig,
  logger: Logger,
  headers?: Record<string, string>
): Promise<number | undefined> {
  return (await selectAudioTrackInfo(url, config, logger, headers))?.index;
}

/** Clears cached audio-track probes (used by the admin cache-clear button). */
export function clearAudioTrackCache(): number {
  const count = trackCache.size;
  trackCache.clear();
  return count;
}
