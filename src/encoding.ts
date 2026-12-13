import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { AudioMode, OutputFormat } from './config.js';
import { normalizeHttpUrl, parseHttpUrl } from './ssrf.js';
import type { AddonUserConfig, StreamPairConfig } from './types.js';

export { isPrivateHostname } from './ssrf.js';

/**
 * Tokens are AES-256-GCM encrypted (key derived from TOKEN_SECRET via HKDF,
 * separated per token type) so upstream URLs/credentials inside them are not
 * readable by whoever holds the link. Payload carries type, TOKEN_VERSION,
 * iat and exp: playback tokens expire (PLAYBACK_TOKEN_TTL_HOURS, default 12h
 * — a film session), config tokens live longer (CONFIG_TOKEN_TTL_DAYS,
 * default 365). Bumping TOKEN_VERSION revokes every previously issued token.
 * Legacy HMAC-only tokens are rejected cleanly; regenerate links in /configure.
 */
const TOKEN_MARKER = 'v2';
const fallbackSecret = randomBytes(32).toString('hex');

function tokenSecret(): string {
  return process.env.TOKEN_SECRET || fallbackSecret;
}

function tokenVersion(): number {
  const parsed = Number.parseInt(process.env.TOKEN_VERSION || '1', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function ttlMs(envName: string, fallback: number, unitMs: number): number {
  const parsed = Number.parseInt(process.env[envName] || '', 10);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : fallback) * unitMs;
}

type TokenType = 'playback' | 'config';

function tokenKey(type: TokenType): Buffer {
  return Buffer.from(
    hkdfSync('sha256', tokenSecret(), 'audioswap-token-v2', `audioswap:${type}`, 32)
  );
}

interface TokenEnvelope<T> {
  typ: TokenType;
  ver: number;
  iat: number;
  exp: number;
  data: T;
}

function packEncrypted<T>(type: TokenType, data: T): string {
  const now = Date.now();
  const ttl =
    type === 'playback'
      ? ttlMs('PLAYBACK_TOKEN_TTL_HOURS', 12, 60 * 60 * 1000)
      : ttlMs('CONFIG_TOKEN_TTL_DAYS', 365, 24 * 60 * 60 * 1000);
  const envelope: TokenEnvelope<T> = { typ: type, ver: tokenVersion(), iat: now, exp: now + ttl, data };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', tokenKey(type), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(envelope), 'utf8'),
    cipher.final(),
  ]);
  const packed = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  return `${packed}.${TOKEN_MARKER}`;
}

function unpackEncrypted<T>(token: string, type: TokenType): T | null {
  const separator = token.lastIndexOf('.');
  if (separator <= 0 || token.slice(separator + 1) !== TOKEN_MARKER) return null;
  try {
    const raw = Buffer.from(token.slice(0, separator), 'base64url');
    if (raw.length < 12 + 16 + 1) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', tokenKey(type), iv);
    decipher.setAuthTag(tag);
    const json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const envelope = JSON.parse(json) as TokenEnvelope<T>;
    if (envelope.typ !== type || envelope.ver !== tokenVersion()) return null;
    if (typeof envelope.exp !== 'number' || envelope.exp < Date.now() - 60_000) return null;
    return envelope.data;
  } catch {
    return null;
  }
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
  return parseHttpUrl(raw) !== null;
}

export { normalizeHttpUrl };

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
  return packEncrypted('playback', compact);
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
  const raw = unpackEncrypted<Partial<StreamPairConfig>>(token, 'playback');
  if (!raw || typeof raw.videoUrl !== 'string' || typeof raw.audioUrl !== 'string') {
    return null;
  }
  if (!isValidHttpUrl(raw.videoUrl) || !isValidHttpUrl(raw.audioUrl)) {
    return null;
  }
  const result: StreamPairConfig = {
    videoUrl: normalizeHttpUrl(raw.videoUrl) || raw.videoUrl,
    audioUrl: normalizeHttpUrl(raw.audioUrl) || raw.audioUrl,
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
  return packEncrypted('config', config);
}

export function decodeAddonConfig(
  token: string,
  defaults: { audioMode: AudioMode; format: OutputFormat } = { audioMode: 'replace', format: 'fmp4' }
): AddonUserConfig | null {
  const raw = unpackEncrypted<Record<string, unknown>>(token, 'config');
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
          videoUrl: normalizeHttpUrl(candidate.videoUrl) || candidate.videoUrl,
          audioUrl: normalizeHttpUrl(candidate.audioUrl) || candidate.audioUrl,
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
    typeof raw.upstreamManifestUrl === 'string'
      ? normalizeHttpUrl(raw.upstreamManifestUrl) || undefined
      : undefined;

  const audioAddonManifestUrl =
    typeof raw.audioAddonManifestUrl === 'string'
      ? normalizeHttpUrl(raw.audioAddonManifestUrl) || undefined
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
