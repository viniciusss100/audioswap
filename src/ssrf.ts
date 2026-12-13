import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * SSRF policy shared by manifest fetches, media fetches and every
 * ffmpeg/ffprobe spawn.
 *
 * A URL is allowed when it is HTTP(S) without embedded credentials AND either
 * every address it resolves to is a public IP, or the operator explicitly
 * allowlisted the host (`ALLOW_PRIVATE_HOSTS=host[:port],...`), or the legacy
 * global opt-in `ALLOW_PRIVATE_NETWORK=true` is set.
 *
 * Residual limitation: for ffmpeg/ffprobe we validate DNS immediately before
 * spawning, but the child resolves the name again when connecting, so a
 * rebinding race between validation and connect cannot be fully excluded
 * without IP pinning (which would break TLS SNI/cert validation and the
 * resolver URLs debrids hand out). Redirects followed *inside* ffmpeg (HLS
 * playlists, HTTP 3xx on media) are likewise not revalidated; the protocol
 * whitelist keeps them on http/https/tcp/tls.
 */

export interface SsrfPolicy {
  allowPrivateNetwork?: boolean;
  allowPrivateHosts?: string[];
}

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

/** Parses an IPv4 literal (including 0x/decimal/octal single-number forms). */
export function parseIpv4(host: string): number[] | null {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
  }
  // inet_aton shorthand: a.b.c, a.b, or a single 32-bit number (decimal/hex/octal)
  const num = (part: string): number | null => {
    if (/^0x[0-9a-f]+$/.test(part)) return Number.parseInt(part, 16);
    if (/^0[0-7]+$/.test(part) && part.length > 1) return Number.parseInt(part, 8);
    if (/^\d+$/.test(part)) return Number.parseInt(part, 10);
    return null;
  };
  const rawParts = h.split('.');
  if (rawParts.length >= 1 && rawParts.length <= 4 && rawParts.every((p) => num(p) !== null)) {
    const values = rawParts.map((p) => num(p)!);
    if (values.length === 4) return values.every((n) => n <= 255) ? values : null;
    const last = values[values.length - 1];
    const head = values.slice(0, -1);
    if (head.some((n) => n > 255)) return null;
    const remaining = 4 - head.length;
    if (last >= 256 ** remaining) return null;
    const tail: number[] = [];
    let rest = last;
    for (let i = remaining - 1; i >= 0; i -= 1) {
      tail[i] = rest % 256;
      rest = Math.floor(rest / 256);
    }
    return [...head, ...tail];
  }
  return null;
}

/** Expands an IPv6 literal to 8 groups, or null when invalid. */
export function parseIpv6(host: string): number[] | null {
  let h = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const zone = h.indexOf('%');
  if (zone >= 0) h = h.slice(0, zone);
  if (!h.includes(':')) return null;
  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
  const lastColon = h.lastIndexOf(':');
  const tail = h.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    h = `${h.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const groups = side.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : NaN));
    return groups.some((g) => Number.isNaN(g)) ? null : groups;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

function isPublicIpv4([a, b, c]: number[]): boolean {
  if (a === 0) return false; // 0.0.0.0/8 "this host"
  if (a === 10) return false; // private
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF special
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a >= 224) return false; // multicast 224/4 + reserved 240/4 + broadcast
  return true;
}

function isPublicIpv6(g: number[]): boolean {
  const [a, b] = g;
  if (g.every((n) => n === 0)) return false; // :: unspecified
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return false; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and 6to4/NAT64 embeddings: judge the v4 inside.
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) {
    return isPublicIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  }
  if (a === 0x64 && b === 0xff9b) {
    return isPublicIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  }
  if ((a & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((a & 0xfe00) === 0xfc00) return false; // fc00::/7 unique-local
  if ((a & 0xff00) === 0xff00) return false; // multicast
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2001 && (b & 0xfff0) === 0x0010) return false; // ORCHID (deprecated)
  if (a === 0x2001 && b === 0x0002) return false; // benchmarking
  if ((a & 0xe000) !== 0x2000) return false; // outside global unicast 2000::/3
  return true;
}

/** True only for globally routable unicast IPs. */
export function isPublicIp(ip: string): boolean {
  const host = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = parseIpv4(host);
  if (v4) return isPublicIpv4(v4);
  const v6 = parseIpv6(host);
  if (v6) return isPublicIpv6(v6);
  return false;
}

/**
 * Literal-host check (no DNS): private/reserved IPs, localhost variants,
 * mDNS/internal suffixes, Docker host names and bare container names
 * (single label, no dot) are all treated as private.
 */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (isIP(host) || parseIpv4(host) || parseIpv6(host)) return !isPublicIp(host);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host === 'host.docker.internal' || host === 'gateway.docker.internal') return true;
  if (!host.includes('.')) return true; // bare container/service name
  return false;
}

function normalizeHostEntry(entry: string): string {
  return entry.trim().toLowerCase().replace(/\.$/, '');
}

/** Matches `host` (any port) or `host:port` allowlist entries against a URL. */
export function isAllowlistedHost(url: URL, allowPrivateHosts: string[] = []): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  for (const raw of allowPrivateHosts) {
    const entry = normalizeHostEntry(raw);
    if (!entry) continue;
    // IPv6 entries must be bracketed when carrying a port: [::1]:8080
    const bracketed = /^\[(.+)\](?::(\d+))?$/.exec(entry);
    if (bracketed) {
      if (bracketed[1] === host && (!bracketed[2] || bracketed[2] === port)) return true;
      continue;
    }
    const colon = entry.lastIndexOf(':');
    const entryHost = colon > 0 && /^\d+$/.test(entry.slice(colon + 1)) ? entry.slice(0, colon) : entry;
    const entryPort = colon > 0 && /^\d+$/.test(entry.slice(colon + 1)) ? entry.slice(colon + 1) : null;
    if (entryHost === host && (!entryPort || entryPort === port)) return true;
  }
  return false;
}

export function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (!url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

/** Normalized href (lowercase scheme/host) or null when not a valid HTTP(S) URL. */
export function normalizeHttpUrl(raw: string): string | null {
  return parseHttpUrl(raw)?.href ?? null;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

const defaultLookup: DnsLookupFn = async (hostname) => lookup(hostname, { all: true, verbatim: true });

/**
 * Validates a URL against the SSRF policy, resolving DNS for public names so
 * a public hostname pointing at a private address is blocked. Returns the
 * normalized URL. Throws SsrfBlockedError when blocked/invalid.
 */
export async function assertUrlAllowed(
  raw: string,
  policy: SsrfPolicy = {},
  lookupFn: DnsLookupFn = defaultLookup
): Promise<URL> {
  const url = parseHttpUrl(raw);
  if (!url) throw new SsrfBlockedError(`URL inválida ou não HTTP(S): ${raw.slice(0, 80)}`);
  if (policy.allowPrivateNetwork || isAllowlistedHost(url, policy.allowPrivateHosts)) return url;

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) || parseIpv4(host) || parseIpv6(host)) {
    if (!isPublicIp(host)) throw new SsrfBlockedError(`Endereço privado/reservado bloqueado: ${host}`);
    return url;
  }
  if (isPrivateHostname(host)) {
    throw new SsrfBlockedError(
      `Host privado/local bloqueado: ${host}. Libere explicitamente com ALLOW_PRIVATE_HOSTS=${host}${url.port ? `:${url.port}` : ''}.`
    );
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupFn(host);
  } catch (err) {
    throw new SsrfBlockedError(`Falha ao resolver ${host}: ${(err as Error).message}`);
  }
  if (addresses.length === 0 || addresses.some((a) => !isPublicIp(a.address))) {
    throw new SsrfBlockedError(`Host ${host} resolve para endereço não público (possível DNS rebinding).`);
  }
  return url;
}

/** Synchronous literal check used to filter stream lists without DNS per item. */
export function isLiteralUrlAllowed(raw: string, policy: SsrfPolicy = {}): boolean {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  if (policy.allowPrivateNetwork || isAllowlistedHost(url, policy.allowPrivateHosts)) return true;
  return !isPrivateHostname(url.hostname);
}

export interface GuardedFetchResult {
  response: Response;
  finalUrl: string;
}

/**
 * fetch() with manual redirects: every hop is revalidated against the SSRF
 * policy before following, so a public URL cannot bounce into the LAN.
 */
export async function fetchWithSsrfGuard(
  rawUrl: string,
  init: RequestInit,
  policy: SsrfPolicy = {},
  maxRedirects = 5,
  lookupFn: DnsLookupFn = defaultLookup
): Promise<GuardedFetchResult> {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const url = await assertUrlAllowed(current, policy, lookupFn);
    const response = await fetch(url.href, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return { response, finalUrl: url.href };
      if (hop === maxRedirects) {
        await response.body?.cancel().catch(() => undefined);
        throw new SsrfBlockedError(`Muitos redirects (>${maxRedirects}) a partir de ${rawUrl.slice(0, 80)}`);
      }
      await response.body?.cancel().catch(() => undefined);
      current = new URL(location, url).href;
      continue;
    }
    return { response, finalUrl: url.href };
  }
  throw new SsrfBlockedError('Muitos redirects.');
}

/** Reads a response body with a hard byte cap; throws when exceeded. */
export async function readBodyLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number.parseInt(response.headers.get('content-length') || '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Resposta upstream excede o limite de ${maxBytes} bytes (Content-Length ${declared}).`);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Resposta upstream excede o limite de ${maxBytes} bytes.`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
