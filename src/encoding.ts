import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AudioMode, OutputFormat } from './config.js';
import type { AddonUserConfig, StreamPairConfig } from './types.js';

const TOKEN_SECRET = process.env.TOKEN_SECRET || randomBytes(32).toString('hex');

function signPayload(payload: string): string {
  return createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
}

function signaturesMatch(received: string, expected: string): boolean {
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function packSigned(obj: unknown): string {
  const payload = encodeBase64Url(obj);
  return `${payload}.${signPayload(payload)}`;
}

function unpackSigned<T>(token: string): T | null {
  const separator = token.lastIndexOf('.');
  if (separator <= 0 || separator >= token.length - 1) return null;
  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!signaturesMatch(signature, signPayload(payload))) return null;
  return decodeBase64Url<T>(payload);
}

/**
 * Shape check for signed tokens (`<base64url>.<base64url>`) before reflecting
 * one into HTML. Anything outside this charset is not a token we issued and
 * must never reach the page (reflected XSS via /:config/configure).
 */
export function isValidSignedTokenFormat(token: string): boolean {
  return token.length <= 16384 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/** Literal private/loopback hosts (DNS rebinding is handled by signed tokens). */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (host.includes(':')) {
    return host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80');
  }
  return false;
}

export function normalizeAudioMode(raw: unknown, fallback: AudioMode = 'replace'): AudioMode {
  if (raw === 'replace' || raw === 'add' || raw === 'add-keep-original' || raw === 'original') {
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
  return packSigned(compact);
}

export function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim();
    if (
      typeof value === 'string' &&
      /^(authorization|cookie|referer|user-agent|origin|x-[a-z0-9-]+)$/i.test(name) &&
      value.length <= 8192 &&
      !/[\r\n\0]/.test(value)
    ) {
      result[name] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function decodeStreamPairToken(
  token: string,
  defaults: { audioMode: AudioMode; format: OutputFormat } = { audioMode: 'replace', format: 'fmp4' }
): StreamPairConfig | null {
  const raw = unpackSigned<Partial<StreamPairConfig>>(token);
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
  return packSigned(config);
}

export function decodeAddonConfig(
  token: string,
  defaults: { audioMode: AudioMode; format: OutputFormat } = { audioMode: 'replace', format: 'fmp4' }
): AddonUserConfig | null {
  const raw = unpackSigned<Record<string, unknown>>(token);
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

  const badKeywords = Array.isArray(raw.badKeywords)
    ? raw.badKeywords
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().toLowerCase().slice(0, 40))
        .slice(0, 40)
    : undefined;

  const maxPairs =
    typeof raw.maxPairs === 'number' && Number.isFinite(raw.maxPairs)
      ? Math.max(1, Math.min(30, Math.round(raw.maxPairs)))
      : undefined;

  return {
    upstreamManifestUrl,
    audioAddonManifestUrl,
    audioKeywords,
    badKeywords,
    defaultAudioMode: normalizeAudioMode(raw.defaultAudioMode, defaults.audioMode),
    defaultFormat: normalizeOutputFormat(raw.defaultFormat, defaults.format),
    defaultAudioOffsetMs: normalizeOffsetMs(raw.defaultAudioOffsetMs),
    maxPairs,
    pairs,
  };
}
