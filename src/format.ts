/** Shared formatting helpers for Stremio stream titles and the web UI. */

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < SIZE_UNITS.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value.toFixed(unitIdx >= 2 ? 2 : 0)} ${SIZE_UNITS[unitIdx]}`;
}

/**
 * Extracts a size label ("24.5 GB", "1.2 TB") from free text. Ignores bit-rate
 * suffixes such as "64 Mbps" so AIOStreams descriptions don't confuse the
 * parser.
 */
export function parseSizeLabel(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /\b(\d+(?:[.,]\d+)?)\s*(TB|TIB|GB|GIB|MB|MIB)\b(?!ps)/i.exec(text);
  if (!match) return undefined;
  return `${match[1].replace(',', '.')} ${match[2].toUpperCase()}`;
}

const SIZE_BYTE_FACTORS: Record<string, number> = {
  TB: 1024 ** 4,
  TIB: 1024 ** 4,
  GB: 1024 ** 3,
  GIB: 1024 ** 3,
  MB: 1024 ** 2,
  MIB: 1024 ** 2,
};

/** Parses "24.5 GB" / "1,2 TB" into bytes (binary units, same as formatBytes). */
export function parseSizeBytes(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = /\b(\d+(?:[.,]\d+)?)\s*(TB|TIB|GB|GIB|MB|MIB)\b(?!ps)/i.exec(text);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1].replace(',', '.'));
  const factor = SIZE_BYTE_FACTORS[match[2].toUpperCase()];
  if (!Number.isFinite(value) || !factor) return undefined;
  return Math.round(value * factor);
}

const MEDIA_FILE_RE = /([^\s/\\"'<>]+\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|flv|wmv|mpg|mpeg))\s*$/i;

/** Finds a media filename inside a free-form Stremio stream line. */
export function filenameFromLine(line: string): string | undefined {
  const match = MEDIA_FILE_RE.exec(line.trim());
  return match ? match[1].trim() : undefined;
}

/**
 * Best-effort filename from a stream URL. Debrid/resolver links often carry the
 * real name in a `file` or `filename` query parameter; otherwise the last path
 * segment is used.
 */
export function filenameFromUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const fromQuery = url.searchParams.get('file') || url.searchParams.get('filename');
    if (fromQuery) {
      const decoded = decodeURIComponent(fromQuery);
      if (decoded.trim()) return decoded.trim();
    }
    const segment = url.pathname.split('/').filter(Boolean).pop() || '';
    const decoded = decodeURIComponent(segment);
    if (decoded.trim()) return decoded.trim();
  } catch {
    // ignore malformed URLs
  }
  return '';
}

/** Shortens long filenames keeping the start and the extension/release group. */
export function shortenFilename(name: string, maxLength = 110): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  const headBudget = Math.floor(maxLength * 0.62);
  const tailBudget = Math.max(12, maxLength - headBudget - 1);

  let head = clean.slice(0, headBudget);
  const headCut = Math.max(head.lastIndexOf('.'), head.lastIndexOf(' '), head.lastIndexOf('-'));
  if (headCut > headBudget * 0.55) head = head.slice(0, headCut);

  let tail = clean.slice(-tailBudget);
  const tailDot = tail.indexOf('.');
  if (tailDot > 0 && tailDot < 10) tail = tail.slice(tailDot);

  return `${head.trimEnd()}…${tail}`;
}

export function displayFilename(filename: string | undefined, url: string, maxLength = 110): string {
  const raw = (filename || '').trim() || filenameFromUrl(url);
  return shortenFilename(raw || 'arquivo sem nome', maxLength);
}

export function displaySize(size: string | undefined): string {
  const clean = (size || '').trim();
  return clean || '—';
}
