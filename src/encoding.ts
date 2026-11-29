import type { AudioMode, OutputFormat } from './config.js';
import type { AddonUserConfig, StreamPairConfig } from './types.js';

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeAudioMode(raw: unknown, fallback: AudioMode = 'replace'): AudioMode {
  if (raw === 'replace' || raw === 'add' || raw === 'add-keep-original') {
    return raw;
  }
  return fallback;
}

export function normalizeOutputFormat(raw: unknown, fallback: OutputFormat = 'fmp4'): OutputFormat {
  if (raw === 'fmp4' || raw === 'mkv' || raw === 'ts') {
    return raw;
  }
  return fallback;
}

export function normalizeOffsetMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(-60000, Math.min(60000, Math.round(raw)));
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.max(-60000, Math.min(60000, Math.round(parsed)));
    }
  }
  return 0;
}

export function encodeBase64Url(obj: unknown): string {
  const json = JSON.stringify(obj);
  return Buffer.from(json, 'utf8').toString('base64url');
}

export function decodeBase64Url<T>(token: string): T | null {
  try {
    const json = Buffer.from(token, 'base64url').toString('utf8');
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

export function encodeStreamPairToken(pair: StreamPairConfig): string {
  // Omit display-only fields (title, filenames, sizes, id) so /remux and /hls URLs stay compact
  const compact: StreamPairConfig = {
    videoUrl: pair.videoUrl,
    audioUrl: pair.audioUrl,
    audioMode: pair.audioMode,
    format: pair.format,
    audioOffsetMs: pair.audioOffsetMs,
  };
  if (pair.videoHeaders) compact.videoHeaders = pair.videoHeaders;
  if (pair.audioHeaders) compact.audioHeaders = pair.audioHeaders;
  return encodeBase64Url(compact);
}

export function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && key.trim() !== '') {
      result[key.trim()] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function decodeStreamPairToken(
  token: string,
  defaults: { audioMode: AudioMode; format: OutputFormat } = { audioMode: 'replace', format: 'fmp4' }
): StreamPairConfig | null {
  const raw = decodeBase64Url<Partial<StreamPairConfig>>(token);
  if (!raw || typeof raw.videoUrl !== 'string' || typeof raw.audioUrl !== 'string') {
    return null;
  }
  if (!isValidHttpUrl(raw.videoUrl) || !isValidHttpUrl(raw.audioUrl)) {
    return null;
  }
  const result: StreamPairConfig = {
    videoUrl: raw.videoUrl,
    audioUrl: raw.audioUrl,
    audioMode: normalizeAudioMode(raw.audioMode, defaults.audioMode),
    format: normalizeOutputFormat(raw.format, defaults.format),
    audioOffsetMs: normalizeOffsetMs(raw.audioOffsetMs),
  };
  if (typeof raw.id === 'string') result.id = raw.id.slice(0, 120);
  if (typeof raw.title === 'string') result.title = raw.title.slice(0, 120);
  const vHeaders = sanitizeHeaders(raw.videoHeaders);
  if (vHeaders) result.videoHeaders = vHeaders;
  const aHeaders = sanitizeHeaders(raw.audioHeaders);
  if (aHeaders) result.audioHeaders = aHeaders;
  return result;
}

export function encodeAddonConfig(config: AddonUserConfig): string {
  return encodeBase64Url(config);
}

export function decodeAddonConfig(
  token: string,
  defaults: { audioMode: AudioMode; format: OutputFormat } = { audioMode: 'replace', format: 'fmp4' }
): AddonUserConfig | null {
  const raw = decodeBase64Url<Record<string, unknown>>(token);
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const pairs: StreamPairConfig[] = [];
  if (Array.isArray(raw.pairs)) {
    for (const item of raw.pairs) {
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Partial<StreamPairConfig>;
      if (
        typeof candidate.videoUrl === 'string' &&
        typeof candidate.audioUrl === 'string' &&
        isValidHttpUrl(candidate.videoUrl) &&
        isValidHttpUrl(candidate.audioUrl)
      ) {
        pairs.push({
          id: typeof candidate.id === 'string' ? candidate.id.slice(0, 120) : undefined,
          videoUrl: candidate.videoUrl,
          audioUrl: candidate.audioUrl,
          audioMode: normalizeAudioMode(candidate.audioMode, defaults.audioMode),
          format: normalizeOutputFormat(candidate.format, defaults.format),
          audioOffsetMs: normalizeOffsetMs(candidate.audioOffsetMs),
          title: typeof candidate.title === 'string' ? candidate.title.slice(0, 120) : undefined,
          videoFilename:
            typeof candidate.videoFilename === 'string' ? candidate.videoFilename.slice(0, 160) : undefined,
          videoSize: typeof candidate.videoSize === 'string' ? candidate.videoSize.slice(0, 32) : undefined,
          audioFilename:
            typeof candidate.audioFilename === 'string' ? candidate.audioFilename.slice(0, 160) : undefined,
          audioSize: typeof candidate.audioSize === 'string' ? candidate.audioSize.slice(0, 32) : undefined,
          videoHeaders: sanitizeHeaders(candidate.videoHeaders),
          audioHeaders: sanitizeHeaders(candidate.audioHeaders),
        });
      }
    }
  }

  const upstreamManifestUrl =
    typeof raw.upstreamManifestUrl === 'string' && isValidHttpUrl(raw.upstreamManifestUrl)
      ? raw.upstreamManifestUrl
      : undefined;

  const audioAddonManifestUrl =
    typeof raw.audioAddonManifestUrl === 'string' && isValidHttpUrl(raw.audioAddonManifestUrl)
      ? raw.audioAddonManifestUrl
      : undefined;

  const audioKeywords = Array.isArray(raw.audioKeywords)
    ? raw.audioKeywords
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().toLowerCase())
    : undefined;

  return {
    upstreamManifestUrl,
    audioAddonManifestUrl,
    audioKeywords,
    defaultAudioMode: normalizeAudioMode(raw.defaultAudioMode, defaults.audioMode),
    defaultFormat: normalizeOutputFormat(raw.defaultFormat, defaults.format),
    defaultAudioOffsetMs: normalizeOffsetMs(raw.defaultAudioOffsetMs),
    pairs,
  };
}
