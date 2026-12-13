import type { AppConfig, AudioMode, OutputFormat } from './config.js';
import { isBrazilianReleaseGroup, normalizeReleaseGroup } from './brazilianGroups.js';
import { isValidHttpUrl } from './encoding.js';
import {
  fetchWithSsrfGuard,
  isLiteralUrlAllowed,
  normalizeHttpUrl,
  readBodyLimited,
} from './ssrf.js';
import {
  filenameFromLine,
  filenameFromUrl,
  formatBytes,
  parseSizeBytes,
  parseSizeLabel,
  shortenFilename,
} from './format.js';
import type { Logger } from './logger.js';
import type { StreamPairConfig } from './types.js';

export { formatBytes } from './format.js';

export interface UpstreamStremioStream {
  name?: string;
  title?: string;
  description?: string;
  url?: string;
  behaviorHints?: {
    filename?: string;
    videoSize?: number;
    videoHash?: string;
    audioLanguages?: string[];
    proxyHeaders?: {
      request?: Record<string, string>;
    };
    [key: string]: unknown;
  };
}

import { DEFAULT_AUDIO_KEYWORDS, DEFAULT_BAD_KEYWORDS } from './keywords.js';

export { DEFAULT_AUDIO_KEYWORDS, DEFAULT_BAD_KEYWORDS } from './keywords.js';

export function normalizeManifestBaseUrl(manifestUrl: string): string {
  return manifestUrl
    .trim()
    .replace(/\/manifest\.json\/?$/i, '')
    .replace(/\/+$/, '');
}

const MAX_STREAM_FIELD_CHARS = 4096;

function boundedString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, MAX_STREAM_FIELD_CHARS) : undefined;
}

/**
 * Defensive normalization of one upstream stream: wrong-typed fields are
 * dropped (never thrown), strings are size-capped and the URL must be a
 * literal-allowed HTTP(S) URL. Returns null for unusable items so a single
 * malformed stream cannot take down the whole list.
 */
export function normalizeUpstreamStream(raw: unknown, config: AppConfig): UpstreamStremioStream | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.url !== 'string') return null;
  const url = normalizeHttpUrl(item.url);
  if (!url || !isLiteralUrlAllowed(url, config)) return null;

  const hintsRaw =
    item.behaviorHints && typeof item.behaviorHints === 'object' && !Array.isArray(item.behaviorHints)
      ? (item.behaviorHints as Record<string, unknown>)
      : {};
  const proxyRaw =
    hintsRaw.proxyHeaders && typeof hintsRaw.proxyHeaders === 'object' && !Array.isArray(hintsRaw.proxyHeaders)
      ? (hintsRaw.proxyHeaders as Record<string, unknown>)
      : {};
  const requestRaw =
    proxyRaw.request && typeof proxyRaw.request === 'object' && !Array.isArray(proxyRaw.request)
      ? (proxyRaw.request as Record<string, unknown>)
      : undefined;
  const request: Record<string, string> | undefined = requestRaw
    ? Object.fromEntries(
        Object.entries(requestRaw)
          .filter(([, v]) => typeof v === 'string')
          .slice(0, 32)
          .map(([k, v]) => [k.slice(0, 128), (v as string).slice(0, 8192)])
      )
    : undefined;

  const audioLanguages = Array.isArray(hintsRaw.audioLanguages)
    ? hintsRaw.audioLanguages.filter((v): v is string => typeof v === 'string').slice(0, 32)
    : undefined;

  return {
    name: boundedString(item.name),
    title: boundedString(item.title),
    description: boundedString(item.description),
    url,
    behaviorHints: {
      filename: boundedString(hintsRaw.filename),
      videoSize:
        typeof hintsRaw.videoSize === 'number' && Number.isFinite(hintsRaw.videoSize) && hintsRaw.videoSize > 0
          ? hintsRaw.videoSize
          : undefined,
      videoHash: boundedString(hintsRaw.videoHash),
      audioLanguages,
      proxyHeaders: request && Object.keys(request).length > 0 ? { request } : undefined,
    },
  };
}

export async function fetchUpstreamStreams(
  manifestUrl: string,
  type: string,
  id: string,
  config: AppConfig,
  logger: Logger
): Promise<UpstreamStremioStream[]> {
  const baseUrl = normalizeManifestBaseUrl(manifestUrl);
  // Keep ':' unescaped so series ids such as tt0903747:1:1 match the Stremio
  // protocol literally; some self-hosted/local add-ons are strict about it.
  const safeType = encodeURIComponent(type).replace(/%3A/gi, ':');
  const safeId = encodeURIComponent(id).replace(/%3A/gi, ':');
  const endpoint = `${baseUrl}/stream/${safeType}/${safeId}.json`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);

  try {
    logger.debug('Fetching upstream Stremio streams', { endpoint });
    const { response: res } = await fetchWithSsrfGuard(
      endpoint,
      {
        headers: {
          'User-Agent': config.userAgent,
          Accept: 'application/json',
        },
        signal: controller.signal,
      },
      config
    );

    if (!res.ok) {
      logger.warn('Upstream Stremio add-on returned non-OK', {
        endpoint,
        status: res.status,
      });
      await res.body?.cancel().catch(() => undefined);
      return [];
    }

    const text = await readBodyLimited(res, config.upstreamMaxBytes);
    let body: { streams?: unknown };
    try {
      body = JSON.parse(text) as { streams?: unknown };
    } catch {
      logger.warn('Upstream Stremio add-on returned invalid JSON', { endpoint });
      return [];
    }
    if (!body || !Array.isArray(body.streams)) {
      return [];
    }

    const streams: UpstreamStremioStream[] = [];
    for (const raw of body.streams.slice(0, config.upstreamMaxStreams)) {
      const normalized = normalizeUpstreamStream(raw, config);
      if (normalized) streams.push(normalized);
    }
    return streams;
  } catch (err) {
    logger.warn('Failed to fetch upstream Stremio streams', {
      endpoint,
      error: (err as Error).message,
    });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function extractStreamMetadata(s: UpstreamStremioStream): { filename: string; size?: string } {
  const lines = [s.name, s.title, s.description]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // 1. Filename: behaviorHints.filename -> a media-looking line in title/description
  //    (AIOStreams puts the filename on the last line) -> URL file/basename.
  let filename = typeof s.behaviorHints?.filename === 'string' ? s.behaviorHints.filename.trim() : '';
  if (!filename) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = filenameFromLine(lines[i]);
      if (candidate) {
        filename = candidate;
        break;
      }
    }
  }
  if (!filename) filename = filenameFromLine(lines[0] || '') || '';

  // Some add-ons truncate behaviorHints.filename (e.g. "Movie.2160p.UltraH-").
  // The resolver URL often carries the full name in ?file=, so prefer it when
  // it clearly extends what the add-on returned.
  const urlFilename = s.url ? filenameFromUrl(s.url) : '';
  if (urlFilename) {
    const normalizedCurrent = filename.replace(/[-_.\s]+$/, '').toLowerCase();
    const normalizedUrl = urlFilename.toLowerCase();
    const looksTruncated =
      !filename ||
      !/\.(mkv|mp4|m4v|avi|mov|ts|m2ts|webm|flv|wmv|mpg|mpeg)$/i.test(filename) ||
      (urlFilename.length > filename.length &&
        normalizedCurrent.length > 8 &&
        normalizedUrl.startsWith(normalizedCurrent));
    if (looksTruncated) filename = urlFilename;
  }

  if (!filename) filename = 'arquivo-desconhecido';
  filename = shortenFilename(filename, 110);

  // 2. Size: behaviorHints.videoSize -> first "24.5 GB"-style label in the text.
  let size: string | undefined;
  if (typeof s.behaviorHints?.videoSize === 'number' && s.behaviorHints.videoSize > 0) {
    size = formatBytes(s.behaviorHints.videoSize);
  } else if (lines.length > 0) {
    size = parseSizeLabel(lines.join(' '));
  }

  return { filename, size };
}

const AUDIO_TAG_RE =
  /\b(dub|dublado|dubbed|dual|duplo|pt[- ]?br|ptbr|portugues|português|nacional|brazilian|latam|latino|espanol|espanhol)\b/i;
// Strong PT-BR evidence only: "Brazil" (e.g. the film Brazil.1985), "brasil"
// and "nacional" alone do NOT prove a Brazilian dub track.
const BRAZIL_AUDIO_RE = /🇧🇷|pt[- ]?br|ptbr|dublado|brazilian/i;
// Strong contrary evidence vetoes PT-BR validation even with a BR group.
const SPANISH_AUDIO_RE =
  /🇪🇸|🇲🇽|\b(espanol|español|spanish|castellano|latino|latam|dual[-._ ]?lat)\b/i;
const NEGATED_DUB_RE =
  /\b(sem|nao|não|no)[._\s-]+(dublado|dub|pt[-._ ]?br|audio\s+pt)/i;
const SUBTITLE_ONLY_RE = /\b(apenas|somente|só|so|only)[._\s-]+legend/i;
const PORTUGAL_AUDIO_RE = /🇵🇹|pt[- ]?pt|ptpt/i;
// Bare "dual" only says the file has two audio tracks, and "dual-audio"
// alone does NOT prove the language. Only a PT/BR suffix counts as evidence.
const DUAL_LANGUAGE_RE =
  /\bdual[\s._-]+(?:pt[- ]?br|ptbr|por[- ]?br|br|brasil|brazil|portugues|português|dub|dublado)\b/i;
const DUAL_VARIANT_RE = /\bdual[._-]+(?!\d|mkv\b|mp4\b|avi\b|mov\b|ts\b|m2ts\b|webm\b|flv\b|wmv\b|mpg\b|mpeg\b|\d{3,4}p\b|4k\b|hdr\b|hevc\b|h265\b|h264\b|x264\b|x265\b)[a-z0-9]/i;
const NON_BR_LANGUAGE_RE =
  /\b(eng|english|spa|spanish|espanol|español|latino|latam|lat|fra|fre|french|francais|deu|ger|german|deutsch|ita|italian|italiano|jpn|jap|japanese|japones|kor|korean|coreano|rus|russian|russo)\b/i;

function stringList(value: unknown): string[] {
  if (typeof value === 'string') return value.length > 0 ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => stringList(item));
  return [];
}

function streamText(stream: UpstreamStremioStream): string {
  return [
    stream.name,
    stream.title,
    stream.description,
    stream.behaviorHints?.filename,
    ...stringList(stream.behaviorHints?.audioLanguages),
    ...stringList((stream as Record<string, unknown>).audioLanguages),
    ...stringList((stream as Record<string, unknown>).languages),
    ...stringList((stream as Record<string, unknown>).tags),
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLowerCase();
}

/**
 * Bad uploader names often appear only in the resolver URL (e.g. `?file=`),
 * not in the add-on's short name/description. Include the URL and its
 * filename when checking the bad keywords.
 */
function badKeywordText(stream: UpstreamStremioStream): string {
  return [streamText(stream), stream.url, stream.url ? filenameFromUrl(stream.url) : '']
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLowerCase();
}

/** True when the release carries more than one audio language (original + dub). */
function isMultiAudioStream(stream: UpstreamStremioStream): boolean {
  const text = streamText(stream);
  if (/\bdual\b/i.test(text)) return true;
  const declared = declaredLanguages(stream, text);
  if ((declared.ptBr || declared.ptPt || declared.pt) && declared.nonPt) return true;
  const languages = [
    ...stringList(stream.behaviorHints?.audioLanguages),
    ...stringList((stream as Record<string, unknown>).audioLanguages),
    ...stringList((stream as Record<string, unknown>).languages),
  ]
    .flatMap((value) => value.split(/[,|;/]+/))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return new Set(languages).size > 1;
}

interface DeclaredLanguages {
  explicit: boolean;
  ptBr: boolean;
  ptPt: boolean;
  pt: boolean;
  nonPt: boolean;
  spanish: boolean;
}

/**
 * Reads the language signalling some add-ons attach to a stream
 * (`behaviorHints.audioLanguages`, `languages`, `audioLanguages`, `tags`).
 * This is often more reliable than the filename, especially for remuxes.
 */
export function declaredLanguages(
  stream: UpstreamStremioStream,
  text = streamText(stream)
): DeclaredLanguages {
  const values: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const part of value.split(/[,|;/]+/)) {
        const token = part.trim().toLowerCase().replace(/_/g, '-');
        if (token) values.push(token);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const key of ['language', 'lang', 'code', 'languageCode', 'name']) {
        collect(record[key]);
      }
    }
  };
  collect(stream.behaviorHints?.audioLanguages);
  collect((stream as Record<string, unknown>).audioLanguages);
  collect((stream as Record<string, unknown>).languages);
  collect((stream as Record<string, unknown>).tags);

  const ptBr =
    values.some((value) => /(^|[^a-z])(pt-br|ptbr|por-br|brazil|brasil)([^a-z]|$)/.test(value)) ||
    text.includes('🇧🇷');
  const ptPt =
    values.some((value) => /(^|[^a-z])(pt-pt|ptpt|portugal)([^a-z]|$)/.test(value)) ||
    text.includes('🇵🇹');
  const pt = values.some((value) => /^(pt|por|portuguese|portugues|português)$/.test(value));
  const nonPt = values.some((value) =>
    /^(en|eng|english|es|spa|spanish|espanol|español|fr|fra|fre|french|de|deu|ger|german|it|ita|italian|ja|jpn|japanese|ko|kor|korean|ru|rus|russian)$/.test(
      value
    )
  );
  const spanish = values.some((value) =>
    /^(es|spa|spanish|espanol|español|castellano|latino|latam)$/.test(value)
  );
  return { explicit: values.length > 0, ptBr, ptPt, pt, nonPt, spanish };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesKeyword(text: string, keyword: string): boolean {
  const normalized = keyword.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.length > 3 || /[\s'.-]/.test(normalized)) {
    return text.includes(normalized);
  }
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normalized)}(?:[^a-z0-9]|$)`, 'i').test(text);
}

/**
 * Bad keywords are uploader/release names, so separator and accent variations
 * must match ("Luan Harper", "Luan-Harper", "LUANHARPER", "dual lat").
 */
function normalizeForKeyword(value: string): string {
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {
    // Keep the raw text when the URL has an invalid escape.
  }
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9]+/g, '');
}

function matchesBadKeyword(text: string, keyword: string): boolean {
  const normalizedKeyword = normalizeForKeyword(keyword);
  if (!normalizedKeyword) return false;
  return normalizeForKeyword(text).includes(normalizedKeyword);
}

/** Checks a saved/manual pair against the bad-keyword list. */
export function pairHasBadKeyword(pair: StreamPairConfig, badKeywords: string[]): boolean {
  if (badKeywords.length === 0) return false;
  const text = [
    pair.title,
    pair.videoFilename,
    pair.audioFilename,
    pair.videoUrl,
    pair.audioUrl,
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLowerCase();
  return badKeywords.some((keyword) => matchesBadKeyword(text, keyword));
}

function resolutionScore(text: string): number {
  if (/\b(4320p|8k)\b/.test(text)) return 6;
  if (/\b(2160p|4k|uhd)\b/.test(text)) return 5;
  if (/\b1440p\b/.test(text)) return 4;
  if (/\b1080p\b/.test(text)) return 3;
  if (/\b720p\b/.test(text)) return 2;
  if (/\b(576p|480p|360p)\b/.test(text)) return 1;
  return 0;
}

function sourceScore(text: string): number {
  if (/\bremux\b/.test(text)) return 4;
  if (/\b(bluray|blu-ray|bdremux)\b/.test(text)) return 3;
  if (/\b(web-dl|webdl)\b/.test(text)) return 2;
  if (/\b(webrip|web-rip|web)\b/.test(text)) return 1;
  return 0;
}

function hdrScore(text: string): number {
  if (/\b(dolby vision|dovi|\bdv\b|hdr10\+)\b/.test(text)) return 3;
  if (/\bhdr10\b/.test(text)) return 2;
  if (/\bhdr\b/.test(text)) return 1;
  return 0;
}

export interface ReleaseMeta {
  resolutionRank: number;
  sourceLabel: string;
  releaseGroup: string;
  durationSeconds: number;
  durationPrecise: boolean;
  edition: string;
}

export function parseDurationInfo(text: string): { seconds: number; precise: boolean } {
  // Clock form first: 1:30:00 (h:mm:ss). Two-part clocks are ambiguous and
  // intentionally not parsed.
  const clock = /\b(\d{1,2}):([0-5]\d):([0-5]\d)\b/.exec(text);
  if (clock) {
    return {
      seconds: Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]),
      precise: true,
    };
  }
  // 1h30m / 45m / 37m:15s / 2h. The (?![a-z0-9]) guard stops sizes such as
  // 700MB or 4GB from being read as durations.
  const match =
    /(?:(\d+)h(?![a-z0-9])(?:\s*(\d+)m(?![a-z0-9]))?|(\d+)m(?![a-z0-9]))(?:\s*:?\s*(\d+)s(?![a-z0-9]))?/.exec(
      text
    );
  if (!match) return { seconds: 0, precise: false };
  const hours = Number.parseInt(match[1] || '0', 10);
  const minutes = Number.parseInt(match[2] || match[3] || '0', 10);
  const seconds = match[4] !== undefined ? Number.parseInt(match[4], 10) : 0;
  if (minutes > 600 || hours > 12) return { seconds: 0, precise: false };
  return { seconds: hours * 3600 + minutes * 60 + seconds, precise: match[4] !== undefined };
}

function releaseSourceLabel(text: string): string {
  if (/\batv\b|apple tv/.test(text)) return 'atv';
  if (/\bamzn\b|amazon|prime video/.test(text)) return 'amzn';
  if (/\bnf\b|netflix/.test(text)) return 'nf';
  if (/\bdsnp\b|disney/.test(text)) return 'dsnp';
  if (/\bbluray\b|\bblu-ray\b|\bbdremux\b|\bremux\b/.test(text)) return 'bluray';
  if (/\bweb-dl\b|\bwebdl\b/.test(text)) return 'webdl';
  if (/\bhdtv\b/.test(text)) return 'hdtv';
  return '';
}

function releaseGroupFromText(text: string, filename?: string): string {
  const tag = /🏷️\s*([^\n]+)/i.exec(text);
  if (tag) {
    const raw = tag[1].split(
      /\s{2,}|[\u{1F4E1}\u{1F4FA}\u{1F3A7}\u{1F4E6}\u{1F5E3}\u{1F4AC}\u{1F465}\u{1F4C5}]/u
    )[0];
    const normalized = normalizeReleaseGroup(raw);
    if (normalized) return normalized;
  }
  // Metadata appended after the filename (e.g. audioLanguages) must not hide
  // the release group suffix.
  const suffix = /-([a-z0-9.]+)\.(?:mkv|mp4|avi|mov|ts|m2ts)$/i.exec(filename || text);
  return suffix ? normalizeReleaseGroup(suffix[1]) : '';
}

function releaseEdition(text: string): string {
  const match = /\b(extended|unrated|director'?s cut|remastered|proper|repack)\b/i.exec(text);
  return match ? match[1].toLowerCase().replace(/[^a-z]/g, '') : '';
}

function buildReleaseMeta(text: string, resolutionRank: number, filename?: string): ReleaseMeta {
  const duration = parseDurationInfo(text);
  return {
    resolutionRank,
    sourceLabel: releaseSourceLabel(text),
    releaseGroup: releaseGroupFromText(text, filename),
    durationSeconds: duration.seconds,
    durationPrecise: duration.precise,
    edition: releaseEdition(text),
  };
}

/**
 * Scores how likely the audio source is the same cut/edition as the video.
 * Duration is the strongest signal; when one side is unknown, resolution,
 * source (ATV/AMZN/BluRay) and release group are used as a proxy.
 */
export function syncAffinity(video: ReleaseMeta, audio: ReleaseMeta): number {
  if (video.durationSeconds > 0 && audio.durationSeconds > 0) {
    const diff = Math.abs(video.durationSeconds - audio.durationSeconds);
    const tolerance = video.durationPrecise && audio.durationPrecise ? 2 : 35;
    if (diff <= tolerance) {
      return 100 + (video.releaseGroup && video.releaseGroup === audio.releaseGroup ? 5 : 0);
    }
    if (diff <= tolerance + 10) return 30;
    if (diff > 60) return -200;
    return -50;
  }

  let score = 0;
  if (video.resolutionRank > 0 && video.resolutionRank === audio.resolutionRank) score += 40;
  if (video.sourceLabel && video.sourceLabel === audio.sourceLabel) score += 25;
  if (video.releaseGroup && video.releaseGroup === audio.releaseGroup) score += 30;
  if (video.edition && video.edition === audio.edition) score += 10;
  return score;
}

export interface StreamScore {
  filename: string;
  size?: string;
  sizeBytes: number;
  sizeGb: number;
  resolutionRank: number;
  sourceRank: number;
  hasAudioTag: boolean;
  keywordHits: number;
  release: ReleaseMeta;
  isBrazilianGroup: boolean;
  badKeywordHits: number;
  /** Validated PT-BR evidence: add-on language metadata, keywords or BR group. */
  ptBrAudio: boolean;
  /**
   * Already-dubbed release (PT-BR/PT-PT evidence or Brazilian group): it is
   * an audio donor, not a video source, whenever a clean original-language
   * candidate of reasonable quality exists.
   */
  dubbedRelease: boolean;
  /** Higher is better for the video role. */
  videoScore: number;
  /** Higher is better for the audio role: dub tag + small/1080p file + BR group. */
  audioScore: number;
}

/**
 * Scores an upstream stream for the two roles. Video prefers resolution,
 * source quality and larger files; audio prefers an explicit dub/dual tag,
 * 1080p/720p sources, a Brazilian release group and *smaller* files.
 */
export function scoreUpstreamStream(
  stream: UpstreamStremioStream,
  keywords: string[] = DEFAULT_AUDIO_KEYWORDS,
  badKeywords: string[] = DEFAULT_BAD_KEYWORDS
): StreamScore {
  const text = streamText(stream);
  const meta = extractStreamMetadata(stream);

  let sizeBytes =
    typeof stream.behaviorHints?.videoSize === 'number' && stream.behaviorHints.videoSize > 0
      ? stream.behaviorHints.videoSize
      : 0;
  if (sizeBytes === 0) sizeBytes = parseSizeBytes(text) || 0;
  const sizeGb = sizeBytes > 0 ? sizeBytes / 1024 ** 3 : 0;

  const resolutionRank = resolutionScore(text);
  const sourceRank = sourceScore(text);
  const hdrRank = hdrScore(text);
  const declared = declaredLanguages(stream, text);
  const dualVariant = DUAL_VARIANT_RE.test(text);
  const brazilianAudio =
    BRAZIL_AUDIO_RE.test(text) || DUAL_LANGUAGE_RE.test(text) || declared.ptBr;
  const portugalAudio = PORTUGAL_AUDIO_RE.test(text) || declared.ptPt;
  const hasAudioTag =
    AUDIO_TAG_RE.test(text) || brazilianAudio || portugalAudio || dualVariant || declared.pt;
  const keywordHits = keywords.filter((keyword) => text.includes(keyword.toLowerCase())).length;
  const badText = badKeywordText(stream);
  const badKeywordHits = badKeywords.filter((keyword) => matchesBadKeyword(badText, keyword)).length;
  const prefersBrazilian = keywords.some((keyword) =>
    /pt[- ]?br|ptbr|dublado|nacional|brasil|brazil/i.test(keyword)
  );
  const languageScore = prefersBrazilian
    ? (brazilianAudio ? 60 : declared.pt ? 30 : 0) + (portugalAudio ? -120 : 0)
    : brazilianAudio
      ? 20
      : declared.pt
        ? 10
        : 0;
  const release = buildReleaseMeta(text, resolutionRank, meta.filename);
  const isBrazilianGroup = isBrazilianReleaseGroup(release.releaseGroup);
  // Strong contrary evidence (PT-PT, Spanish, "SEM DUBLADO", subtitles-only)
  // vetoes validation even when a Brazilian group or PT-BR keyword is present.
  const subtitleOnly =
    SUBTITLE_ONLY_RE.test(text) ||
    (/\blegendado\b/i.test(text) && !/dublado|pt[- ]?br|🇧🇷/i.test(text));
  const contraryEvidence =
    portugalAudio || declared.spanish || SPANISH_AUDIO_RE.test(text) ||
    NEGATED_DUB_RE.test(text) || subtitleOnly;
  // Validation: a dubbed source must have real PT-BR evidence. Add-on
  // language metadata, explicit keywords/flags and Brazilian release groups
  // count; "dual-audio", generic Portuguese, "Brazil"/"Nacional" alone don't.
  const ptBrAudio =
    !contraryEvidence &&
    (declared.ptBr || brazilianAudio || isBrazilianGroup ||
      (declared.pt && hasAudioTag && keywordHits > 0));
  // Dubbed/dual release regardless of group: "DUBLADO-DUAL" from a non-BR
  // site is still an audio donor. A bare "dual" (two tracks, language
  // unknown) or a negated dub ("SEM.DUBLADO") does not count.
  const dubbedRelease =
    !NEGATED_DUB_RE.test(text) &&
    (isBrazilianGroup || brazilianAudio || portugalAudio || declared.pt);

  const sizeBonus = sizeGb > 0 ? Math.min(12, Math.log10(Math.max(sizeGb, 0.1)) * 3) : 0;
  // Ad-injected / mangled releases lose most of their score and are skipped
  // as an audio source unless nothing clean is available.
  const badPenalty = badKeywordHits * 250;
  const videoScore = resolutionRank * 100 + sourceRank * 15 + hdrRank * 8 + sizeBonus - badPenalty;

  // Only the audio track matters, so a small 1080p release beats a 60 GB remux.
  const audioResolutionBonus =
    resolutionRank === 3 ? 12 : resolutionRank === 4 ? 10 : resolutionRank === 2 ? 6 : resolutionRank === 5 ? 4 : 0;
  const audioScore =
    (hasAudioTag ? 120 : 0) +
    Math.min(4, keywordHits) * 15 +
    audioResolutionBonus +
    sourceRank * 0.5 -
    Math.min(sizeGb, 60) * 1.0 +
    languageScore +
    (ptBrAudio ? 60 : 0) -
    badPenalty;

  return {
    filename: meta.filename,
    size: meta.size,
    sizeBytes,
    sizeGb,
    resolutionRank,
    sourceRank,
    hasAudioTag,
    keywordHits,
    release,
    isBrazilianGroup,
    badKeywordHits,
    ptBrAudio,
    dubbedRelease,
    videoScore,
    audioScore,
  };
}

interface RankedStream {
  stream: UpstreamStremioStream;
  score: StreamScore;
}

function rankStreams(
  streams: UpstreamStremioStream[],
  keywords: string[],
  role: 'video' | 'audio',
  badKeywords: string[]
): RankedStream[] {
  const seenUrls = new Set<string>();
  const ranked: RankedStream[] = [];

  for (const stream of streams) {
    if (typeof stream.url !== 'string' || !isValidHttpUrl(stream.url)) continue;
    if (seenUrls.has(stream.url)) continue;
    seenUrls.add(stream.url);
    ranked.push({ stream, score: scoreUpstreamStream(stream, keywords, badKeywords) });
  }

  ranked.sort((a, b) =>
    role === 'video' ? b.score.videoScore - a.score.videoScore : b.score.audioScore - a.score.audioScore
  );
  return ranked;
}

export interface AutoPairOptions {
  audioMode: AudioMode;
  format: OutputFormat;
  audioOffsetMs: number;
  audioKeywords?: string[];
  /** Ad/promo or otherwise unsafe terms. Defaults to DEFAULT_BAD_KEYWORDS. */
  badKeywords?: string[];
  /** Maximum dubbed pairs to offer (default 3). */
  maxPairs?: number;
  /** Stremio content id, e.g. tt0903747:1:1, used to discard other episodes. */
  contentId?: string;
}

export function parseEpisodeId(id: string | undefined): { season: number; episode: number } | null {
  if (!id) return null;
  const match = /^.+:(\d+):(\d+)$/.exec(id.trim());
  if (!match) return null;
  const season = Number.parseInt(match[1], 10);
  const episode = Number.parseInt(match[2], 10);
  if (!Number.isFinite(season) || !Number.isFinite(episode)) return null;
  return { season, episode };
}

function extractEpisodeTags(text: string): Array<{ season: number; episode: number }> {
  const tags: Array<{ season: number; episode: number }> = [];
  // S01E02 / S1E2 / S01.E02 / S01-E02
  for (const match of text.matchAll(/\bs(\d{1,2})[\s._-]?e(\d{1,3})\b/gi)) {
    tags.push({ season: Number.parseInt(match[1], 10), episode: Number.parseInt(match[2], 10) });
  }
  // 1x02 (but not 1x264 codec tags: the episode part must end the token)
  for (const match of text.matchAll(/\b(\d{1,2})x(\d{1,2})(?!\d)/gi)) {
    tags.push({ season: Number.parseInt(match[1], 10), episode: Number.parseInt(match[2], 10) });
  }
  return tags;
}

/**
 * Keeps streams that either carry no episode tag (movies, anime absolute
 * numbering) or carry the requested season/episode. Prevents pairing S01E01
 * video with an S01E05 dub returned by the same add-on.
 */
export function matchesRequestedEpisode(stream: UpstreamStremioStream, contentId: string | undefined): boolean {
  const target = parseEpisodeId(contentId);
  if (!target) return true;
  const tags = extractEpisodeTags(streamText(stream));
  if (tags.length === 0) return true;
  return tags.some((tag) => tag.season === target.season && tag.episode === target.episode);
}

/**
 * Automatically pairs video and audio streams fetched from one or two Stremio add-ons.
 * - Dubbed/dual releases (any group) are audio donors: they are removed from
 *   the video pool whenever a clean original-language candidate of reasonable
 *   quality exists (≥720p, at most two resolution tiers below), so the video
 *   comes from the HQ original release and only the audio from the dub.
 * - Video candidates are ranked by resolution/source quality.
 * - Audio candidates are ranked by sync, dub tag, Brazilian group and size.
 * - Combination order is scored, with a cap of 2 pairs per source to keep variety.
 * - Default maxPairs is 12 dubbed alternatives; every audio source must pass
 *   PT-BR validation. There are no original-only stream options.
 */
export function autoPairStreams(
  primaryStreams: UpstreamStremioStream[],
  secondaryAudioStreams: UpstreamStremioStream[] | null,
  options: AutoPairOptions
): StreamPairConfig[] {
  const maxPairs = Math.max(1, options.maxPairs ?? 12);
  const keywords =
    options.audioKeywords && options.audioKeywords.length > 0
      ? options.audioKeywords
      : DEFAULT_AUDIO_KEYWORDS;
  const badKeywords =
    options.badKeywords && options.badKeywords.length > 0
      ? options.badKeywords
      : DEFAULT_BAD_KEYWORDS;

  const filterByEpisode = (streams: UpstreamStremioStream[]): UpstreamStremioStream[] => {
    if (!parseEpisodeId(options.contentId)) return streams;
    // Hard reject: if everything is tagged for another episode, return
    // nothing rather than pairing the wrong episode.
    return streams.filter((stream) => matchesRequestedEpisode(stream, options.contentId));
  };

  const primary = filterByEpisode(primaryStreams);
  const secondary = secondaryAudioStreams ? filterByEpisode(secondaryAudioStreams) : null;

  const rankedPrimary = rankStreams(primary, keywords, 'video', badKeywords);
  const rankedSecondary = secondary
    ? rankStreams(secondary, keywords, 'video', badKeywords)
    : [];
  // Clean (original-language) video bonus: breaks ties toward an original
  // track among clean candidates. Dubbed releases are handled by the pool
  // exclusion below, not by this bonus alone.
  const cleanVideoBonus = (item: RankedStream): number =>
    !item.score.dubbedRelease && !item.score.hasAudioTag
      ? 120
      : !item.score.dubbedRelease
        ? 40
        : 0;
  // Hard exclusion: a release flagged by BAD_KEYWORDS must not appear in the
  // results at all (it is the usual cause of a shifted/ad-injected audio).
  const nonBad = rankedPrimary.filter((item) => item.score.badKeywordHits === 0);
  const secondaryNonBad = rankedSecondary.filter(
    (item) => item.score.badKeywordHits === 0
  );
  // Purpose of the add-on: HQ original-language video + PT-BR audio from a
  // dubbed donor. A dubbed/dual release (any group, not only Brazilian) is
  // therefore audio-only whenever a clean candidate of reasonable quality
  // exists: at least 720p and at most two resolution tiers below the dubbed
  // release. So 1080p dubbed never beats a 1080p/4K clean, and a 2160p dual
  // yields to a 1080p clean; but a 2160p dual still wins over a 360p/720p
  // clean, and with no clean candidate at all the dubbed release remains
  // the video source (same-release fallback).
  const bestCleanRank = Math.max(
    0,
    ...[...nonBad, ...secondaryNonBad]
      .filter((item) => !item.score.dubbedRelease)
      .map((item) => item.score.resolutionRank)
  );
  const dubbedDisplacedByClean = (item: RankedStream): boolean =>
    item.score.dubbedRelease &&
    bestCleanRank >= 2 &&
    bestCleanRank >= item.score.resolutionRank - 2;
  const byVideoScore = (a: RankedStream, b: RankedStream): number =>
    b.score.videoScore + cleanVideoBonus(b) - (a.score.videoScore + cleanVideoBonus(a));
  let videoPool = nonBad.filter((item) => !dubbedDisplacedByClean(item)).sort(byVideoScore);
  // Never end up with no video at all (e.g. the only clean candidate came
  // from the secondary add-on above the lighter-fallback range).
  if (videoPool.length === 0) videoPool = [...nonBad].sort(byVideoScore);
  const videoCandidates = videoPool.slice(0, 5);

  // The audio add-on can also provide a lighter 1080p/720p video fallback.
  // This is useful when the primary add-on only returns slow 4K remux/cast
  // links. The same dubbed-displacement rule applies, and the merged pool is
  // re-sorted so the lighter option prefers clean video over dubbed.
  const secondaryVideoPool = secondaryNonBad.filter(
    (item) => !dubbedDisplacedByClean(item)
  );
  const fallbackVideoPool = [...videoPool];
  for (const item of secondaryVideoPool) {
    if (!fallbackVideoPool.some((candidate) => candidate.stream.url === item.stream.url)) {
      fallbackVideoPool.push(item);
    }
  }
  fallbackVideoPool.sort(byVideoScore);

  // Always offer a lighter 1080p/720p video option when the top candidates are 4K.
  // It is a fallback for connections that cannot sustain a 4K bitrate.
  if (!videoCandidates.some((item) => item.score.resolutionRank >= 1 && item.score.resolutionRank <= 3)) {
    const bestLower = fallbackVideoPool.find(
      (item) =>
        item.score.resolutionRank >= 1 &&
        item.score.resolutionRank <= 3 &&
        !videoCandidates.some((candidate) => candidate.stream.url === item.stream.url)
    );
    if (bestLower) {
      videoCandidates.push(bestLower);
    }
  }

  const mergeAudioPool = (pool: RankedStream[], nonBrLimit: number, brLimit: number): RankedStream[] => {
    const nonBr = pool.filter((item) => !item.score.isBrazilianGroup).slice(0, nonBrLimit);
    const br = pool.filter((item) => item.score.isBrazilianGroup).slice(0, brLimit);
    const seen = new Set<string>();
    const merged: RankedStream[] = [];
    for (const item of [...nonBr, ...br]) {
      const url = item.stream.url!;
      if (seen.has(url)) continue;
      seen.add(url);
      merged.push(item);
    }
    return merged;
  };

  const primaryAudioPool = (): RankedStream[] => {
    const rankedAudio = rankStreams(primary, keywords, 'audio', badKeywords);
    const tagged = rankedAudio.filter((item) => item.score.hasAudioTag || item.score.keywordHits > 0);
    return mergeAudioPool(tagged.length > 0 ? tagged : rankedAudio, 14, 6);
  };
  // Only validated PT-BR sources can be used as the dubbed audio. Anything
  // with only a foreign-language track must not appear as a "dublado" option.
  const validated = (pool: RankedStream[]): RankedStream[] =>
    pool.filter((item) => item.score.badKeywordHits === 0 && item.score.ptBrAudio);

  let audioCandidates: RankedStream[];
  if (secondary && secondary.length > 0) {
    // A dedicated audio add-on is trusted: keep its own ranking, but size-aware.
    audioCandidates = validated(
      mergeAudioPool(rankStreams(secondary, keywords, 'audio', badKeywords), 10, 4)
    );
    // Secondary without any validated PT-BR must not hide primary dubs.
    if (audioCandidates.length === 0) {
      audioCandidates = validated(primaryAudioPool());
    }
  } else {
    audioCandidates = validated(primaryAudioPool());
  }

  const combos: Array<{ video: RankedStream; audio: RankedStream; combined: number }> = [];
  for (const video of videoCandidates) {
    for (const audio of audioCandidates) {
      const videoUrl = video.stream.url!;
      const audioUrl = audio.stream.url!;
      // A dual file can be both the video and the audio source: the audio
      // role just maps its PT-BR track. Only skip same-release combos for
      // single-audio files (which would swap an audio track with itself).
      const videoHash = video.stream.behaviorHints?.videoHash;
      const sameRelease =
        videoUrl === audioUrl ||
        (Boolean(videoHash) && videoHash === audio.stream.behaviorHints?.videoHash) ||
        (video.score.filename === audio.score.filename && video.score.size === audio.score.size);
      if (sameRelease && !(isMultiAudioStream(video.stream) && video.score.ptBrAudio)) continue;
      // Hard reject a different cut: known durations more than 60s apart
      // cannot sync, no matter how good the other scores are.
      const videoDuration = video.score.release.durationSeconds;
      const audioDuration = audio.score.release.durationSeconds;
      if (videoDuration > 0 && audioDuration > 0 && Math.abs(videoDuration - audioDuration) > 60) {
        continue;
      }

      // Sync first: same duration/edition/source beats a smaller but different cut.
      // BR groups are only a small tiebreaker when the cut matches; if no compatible
      // cut exists, they get a larger bonus so they are still used as the audio source.
      const sync = syncAffinity(video.score.release, audio.score.release);
      const compatible = sync >= 50;
      const brBonus = audio.score.isBrazilianGroup ? (compatible ? 0.5 : 60) : 0;
      combos.push({
        video,
        audio,
        combined: video.score.videoScore + cleanVideoBonus(video) + sync + brBonus + audio.score.audioScore * 0.25,
      });
    }
  }
  combos.sort((a, b) => b.combined - a.combined);

  const toPair = (combo: { video: RankedStream; audio: RankedStream }): StreamPairConfig => {
    const sameSource = combo.video.stream.url! === combo.audio.stream.url!;
    return {
      videoUrl: combo.video.stream.url!,
      audioUrl: combo.audio.stream.url!,
      audioMode: options.audioMode,
      format: options.format,
      audioOffsetMs: options.audioOffsetMs,
      videoFilename: combo.video.score.filename,
      videoSize: combo.video.score.size,
      audioFilename: sameSource ? combo.video.score.filename : combo.audio.score.filename,
      // Same file: the size is not additive, otherwise the title would show
      // "60 GB + 60 GB" for a single release.
      audioSize: sameSource ? undefined : combo.audio.score.size,
      videoHeaders: combo.video.stream.behaviorHints?.proxyHeaders?.request,
      audioHeaders: combo.audio.stream.behaviorHints?.proxyHeaders?.request,
    };
  };

  const pairs: StreamPairConfig[] = [];
  const perVideo = new Map<string, number>();
  const perAudio = new Map<string, number>();
  const used = new Set<string>();

  // First pass: keep variety (at most 3 pairs sharing the same video or audio source).
  for (const combo of combos) {
    if (pairs.length >= maxPairs) break;
    const videoUrl = combo.video.stream.url!;
    const audioUrl = combo.audio.stream.url!;
    if ((perVideo.get(videoUrl) || 0) >= 3 || (perAudio.get(audioUrl) || 0) >= 3) continue;
    perVideo.set(videoUrl, (perVideo.get(videoUrl) || 0) + 1);
    perAudio.set(audioUrl, (perAudio.get(audioUrl) || 0) + 1);
    used.add(`${videoUrl}|${audioUrl}`);
    pairs.push(toPair(combo));
  }

  // Second pass: fill up to maxPairs if the caps left the list short.
  for (const combo of combos) {
    if (pairs.length >= maxPairs) break;
    const key = `${combo.video.stream.url}|${combo.audio.stream.url}`;
    if (used.has(key)) continue;
    used.add(key);
    pairs.push(toPair(combo));
  }

  // Reserve a lighter 1080p/720p pair when every selected pair is 4K, so the
  // user always has a lower-bitrate fallback in the list.
  const lowerVideoUrls = new Set(
    fallbackVideoPool
      .filter((item) => item.score.resolutionRank >= 1 && item.score.resolutionRank <= 3)
      .map((item) => item.stream.url!)
  );
  if (pairs.length > 0 && !pairs.some((pair) => lowerVideoUrls.has(pair.videoUrl))) {
    const lowerCombo = combos.find(
      (combo) =>
        combo.video.score.resolutionRank >= 1 &&
        combo.video.score.resolutionRank <= 3 &&
        !used.has(`${combo.video.stream.url}|${combo.audio.stream.url}`)
    );
    if (lowerCombo) {
      const lowerPair = toPair(lowerCombo);
      if (pairs.length >= maxPairs && maxPairs >= 2) {
        pairs[pairs.length - 1] = lowerPair;
      } else if (pairs.length < maxPairs) {
        pairs.push(lowerPair);
      }
    }
  }

  return pairs;
}
