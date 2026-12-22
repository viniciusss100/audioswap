import { timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { clearAudioCache, killAllAudioExtractions, startAudioCacheSweeper } from './audioExtractor.js';
import type { AppConfig } from './config.js';
import {
  decodeAddonConfig,
  decodeStreamPairToken,
  encodeAddonConfig,
  isValidSignedTokenFormat,
  isValidHttpUrl,
  normalizeAudioMode,
  normalizeHttpUrl,
  normalizeOffsetMs,
  normalizeOutputFormat,
  sanitizeHeaders,
} from './encoding.js';
import {
  assertUrlAllowed,
  fetchWithSsrfGuard,
  readBodyLimited,
  SsrfBlockedError,
} from './ssrf.js';
import { getActiveFfmpegCount, killAllActiveFfmpeg } from './ffmpeg.js';
import { handleHlsPlaylist, handleHlsSegment } from './hls.js';
import { clearKeyframeCache } from './keyframes.js';
import type { Logger } from './logger.js';
import { clearProbeCache, checkUpstreamRangeSupport, probeMediaUrl } from './probe.js';
import { RemuxSessionManager } from './rangeSession.js';
import { clearAudioTrackCache } from './audioTrack.js';
import { clearAutoSyncCache } from './avSync.js';
import { SegmentCache } from './segmentCache.js';
import { PairStore } from './store.js';
import { buildManifest, buildStreamsForPairs, renderConfigureHtml } from './stremio.js';
import type { AddonUserConfig, StreamPairConfig } from './types.js';
import {
  autoPairStreams,
  fetchUpstreamStreams,
  normalizeManifestBaseUrl,
  pairHasBadKeyword,
} from './upstreamAddon.js';

function resolvePairFromRequest(
  req: Request,
  config: AppConfig,
  allowRaw = false
): StreamPairConfig | null {
  const token = typeof req.query.token === 'string' ? req.query.token : undefined;
  if (token) {
    return decodeStreamPairToken(token, {
      audioMode: config.defaultAudioMode,
      format: config.defaultFormat,
    });
  }

  // Raw URL query params are only for the owner (admin/localhost). Public
  // playback must use signed tokens, otherwise the addon becomes an open proxy.
  if (!allowRaw) return null;

  const videoUrl = typeof req.query.videoUrl === 'string' ? req.query.videoUrl : '';
  const audioUrl = typeof req.query.audioUrl === 'string' ? req.query.audioUrl : '';
  if (!isValidHttpUrl(videoUrl) || !isValidHttpUrl(audioUrl)) {
    return null;
  }

  return {
    videoUrl: normalizeHttpUrl(videoUrl) || videoUrl,
    audioUrl: normalizeHttpUrl(audioUrl) || audioUrl,
    audioMode: normalizeAudioMode(req.query.audioMode, config.defaultAudioMode),
    format: normalizeOutputFormat(req.query.format, config.defaultFormat),
    audioOffsetMs: normalizeOffsetMs(req.query.audioOffsetMs),
    title: typeof req.query.title === 'string' ? req.query.title.slice(0, 120) : undefined,
  };
}

function getRequestBaseUrl(req: Request, config: AppConfig): string {
  const isCustomPublicUrl =
    config.publicUrl &&
    !config.publicUrl.startsWith('http://localhost') &&
    !config.publicUrl.startsWith('http://127.0.0.1');

  if (isCustomPublicUrl) {
    return config.publicUrl;
  }

  const host = req.get('host');
  if (host) {
    const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
    return `${proto}://${host}`;
  }
  return config.publicUrl;
}

/** Media URLs can use a direct domain (NPM) while the UI/manifest stays on another. */
function getStreamBaseUrl(req: Request, config: AppConfig): string {
  return config.streamBaseUrl || getRequestBaseUrl(req, config);
}

function hostOf(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).host;
  } catch {
    return null;
  }
}

function isLoopbackAddress(address: string): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || isLoopbackAddress(host);
}

function hostHeaderAllowed(req: Request, config: AppConfig): boolean {
  if (config.allowedHosts.length === 0) return true;
  const host = (req.get('host') || '').trim().toLowerCase();
  const bare = host.replace(/:\d+$/, '');
  return config.allowedHosts.some((entry) => entry === host || entry === bare);
}

function safeEqualString(received: string, expected: string): boolean {
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Admin auth. With ADMIN_TOKEN set, only the token counts. Without it, the
 * loopback shortcut applies ONLY to direct local requests: any proxy
 * forwarding header (the tunnel/reverse-proxy case, where external traffic
 * also arrives from 127.0.0.1) or a non-localhost Host invalidates it.
 */
function isAdminRequest(req: Request, config: AppConfig): boolean {
  if (config.adminToken) {
    const provided =
      req.get('x-admin-token') ||
      (typeof req.query.adminToken === 'string' ? req.query.adminToken : '');
    return Boolean(provided) && safeEqualString(provided, config.adminToken);
  }
  if (!isLoopbackAddress(req.socket.remoteAddress || '')) return false;
  if (req.get('x-forwarded-for') || req.get('forwarded') || req.get('x-forwarded-host')) return false;
  if (!hostHeaderAllowed(req, config)) return false;
  return isLoopbackHostHeader(req.get('host')) || config.allowedHosts.length > 0;
}

function isExposedPublicUrl(config: AppConfig): boolean {
  try {
    const host = new URL(config.publicUrl).hostname.toLowerCase();
    return !(host === 'localhost' || host.endsWith('.localhost') || isLoopbackAddress(host));
  } catch {
    return false;
  }
}

/**
 * Fail fast on the dangerous production combination: publicly exposed
 * (PUBLIC_URL non-localhost) without a strong ADMIN_TOKEN / TOKEN_SECRET.
 * Pure local development (loopback + localhost Host) keeps working.
 */
export function validateSecurityConfig(config: AppConfig): void {
  if (!isExposedPublicUrl(config)) return;
  const problems: string[] = [];
  if (!config.adminToken || config.adminToken.length < 16) {
    problems.push('ADMIN_TOKEN forte (mín. 16 caracteres) é obrigatório com PUBLIC_URL pública');
  }
  if (!config.tokenSecret || config.tokenSecret.length < 32) {
    problems.push('TOKEN_SECRET forte (mín. 32 caracteres, ex.: openssl rand -hex 32) é obrigatório com PUBLIC_URL pública');
  }
  if (problems.length > 0) {
    throw new Error(`Configuração insegura para exposição pública: ${problems.join('; ')}.`);
  }
}

/** Validates both media URLs of a pair against the SSRF policy before playback/probe. */
async function validatePairUrls(pair: StreamPairConfig, config: AppConfig): Promise<void> {
  await assertUrlAllowed(pair.videoUrl, config);
  if (pair.audioMode !== 'original') {
    await assertUrlAllowed(pair.audioUrl, config);
  }
}

function requireAdmin(req: Request, res: Response, config: AppConfig): boolean {
  if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
    const origin = req.get('origin');
    const host = req.get('host');
    if (origin && host && origin !== `http://${host}` && origin !== `https://${host}`) {
      res.status(403).json({ error: 'Origem inválida.' });
      return false;
    }
  }
  if (!isAdminRequest(req, config)) {
    res.status(403).json({
      error: 'Admin token required (x-admin-token) ou acesso via localhost.',
    });
    return false;
  }
  return true;
}

/** Only public media/manifest routes get permissive CORS; admin APIs do not. */
function allowPlayerCors(req: Request, res: Response, next: () => void): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

interface RawStreamStats {
  ok: boolean;
  status: number;
  total: number;
  direct: number;
  external: number;
  infoHash: number;
  error?: string;
}

async function fetchRawStreamStats(
  manifestUrl: string,
  type: string,
  id: string,
  config: AppConfig
): Promise<RawStreamStats> {
  const base = normalizeManifestBaseUrl(manifestUrl);
  const safeType = encodeURIComponent(type).replace(/%3A/gi, ':');
  const safeId = encodeURIComponent(id).replace(/%3A/gi, ':');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
  try {
    const { response: res } = await fetchWithSsrfGuard(
      `${base}/stream/${safeType}/${safeId}.json`,
      {
        headers: { 'User-Agent': config.userAgent, Accept: 'application/json' },
        signal: controller.signal,
      },
      config
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, status: res.status, total: 0, direct: 0, external: 0, infoHash: 0, error: `HTTP ${res.status}` };
    }
    const body = JSON.parse(await readBodyLimited(res, config.upstreamMaxBytes)) as { streams?: unknown };
    const streams = Array.isArray(body.streams)
      ? (body.streams.filter((s) => s && typeof s === 'object') as Array<Record<string, unknown>>)
      : [];
    return {
      ok: true,
      status: res.status,
      total: streams.length,
      direct: streams.filter((s) => typeof s.url === 'string' && isValidHttpUrl(s.url)).length,
      external: streams.filter((s) => typeof s.externalUrl === 'string').length,
      infoHash: streams.filter((s) => typeof s.infoHash === 'string').length,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      total: 0,
      direct: 0,
      external: 0,
      infoHash: 0,
      error: (err as Error).message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function localAddonHint(rawError: string, code = ''): string {
  const message = `${rawError} ${code}`.toLowerCase();
  if (message.includes('enotfound') || message.includes('getaddrinfo')) {
    return 'O servidor não conseguiu resolver esse host. Para add-ons locais use http://host.docker.internal:PORTA/manifest.json (serviço no host) ou http://nome-do-container:PORTA/manifest.json (mesma rede Docker).';
  }
  if (message.includes('econnrefused') || message.includes('econnreset') || message.includes('fetch failed') || message.includes('ehostunreach')) {
    return 'Conexão recusada. Se o add-on é outro container, use o nome do serviço Docker (ex.: http://aiostreams:3054/manifest.json). Se roda direto no host, use o IP da LAN do servidor (ex.: http://IP-DO-HOST:PORTA/manifest.json). 127.0.0.1/localhost aponta para o próprio container, não para o host.';
  }
  if (message.includes('certificate') || message.includes('tls') || message.includes('self-signed')) {
    return 'O certificado HTTPS não é aceito pelo Node. Para add-ons locais, use http:// (a comunicação fica na rede interna).';
  }
  if (message.includes('abort') || message.includes('timeout')) {
    return 'O add-on demorou demais para responder. Verifique se ele está no ar e acessível a partir deste servidor.';
  }
  return 'Use a URL completa do manifest, incluindo o token quando existir (ex.: /stremio/<uuid>/<senha>/manifest.json).';
}

export interface AppInstance {
  app: Express;
  sessionManager: RemuxSessionManager;
  pairStore: PairStore;
  segmentCache: SegmentCache;
  shutdown: () => void;
}

export function createApp(config: AppConfig, logger: Logger): AppInstance {
  validateSecurityConfig(config);
  const app = express();
  app.set('trust proxy', 1);

  const sessionManager = new RemuxSessionManager(config, logger);
  const pairStore = new PairStore(config.storePath, logger);
  const segmentCache = new SegmentCache(config.hlsSegmentCacheBytes, config.hlsSegmentCacheTtlMs);
  startAudioCacheSweeper(config, logger);

  app.use(express.json({ limit: '1mb' }));

  // Optional Host allowlist for admin/configure surfaces (DNS-rebinding guard).
  app.use((req: Request, res: Response, next: () => void) => {
    const guarded = req.path.startsWith('/api/') || req.path === '/configure' || req.path.endsWith('/configure');
    if (guarded && !hostHeaderAllowed(req, config)) {
      res.status(403).json({ error: 'Host não permitido.' });
      return;
    }
    next();
  });

  // Permissive CORS only for player-facing routes; admin APIs stay same-origin.
  app.use((req: Request, res: Response, next: () => void) => {
    const path = req.path;
    const isPlayerRoute =
      path === '/manifest.json' ||
      path.endsWith('/manifest.json') ||
      path.includes('/stream/') ||
      path === '/remux' ||
      path.startsWith('/hls/');
    if (isPlayerRoute) {
      allowPlayerCors(req, res, next);
      return;
    }
    next();
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      activeFfmpegProcesses: getActiveFfmpegCount(),
      activeRemuxSessions: sessionManager.getActiveSessionCount(),
    });
  });

  app.get('/', (_req: Request, res: Response) => {
    res.redirect('/configure');
  });

  // Stremio Manifest (root and configured)
  app.get(['/manifest.json', '/:config/manifest.json'], allowPlayerCors, (_req: Request, res: Response) => {
    res.json(buildManifest());
  });

  // Configuration Web UI
  app.get(['/configure', '/:config/configure'], (req: Request, res: Response) => {
    const rawToken = typeof req.params.config === 'string' ? req.params.config : undefined;
    // Only reflect values shaped like a signed token we issued (XSS guard);
    // anything else renders the plain configure page.
    const token = rawToken && isValidSignedTokenFormat(rawToken) ? rawToken : undefined;
    res.set({
      // The page is a single inline script/style with same-origin API calls.
      'Content-Security-Policy':
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; " +
        "frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.type('html').send(renderConfigureHtml(config, token));
  });

  // API: Clear HLS segment, probe/search and extracted-audio caches.
  app.post('/api/clear-cache', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const segments = segmentCache.clear();
    const probes = clearProbeCache();
    const tracks = clearAudioTrackCache();
    const keyframes = clearKeyframeCache();
    const audio = await clearAudioCache(config, logger);
    const syncOffsets = await clearAutoSyncCache(config);
    res.json({
      ok: true,
      segmentsCleared: segments,
      probesCleared: probes,
      audioTrackProbesCleared: tracks,
      keyframesCleared: keyframes,
      audioFilesCleared: audio.files,
      audioBytesCleared: audio.bytes,
      syncOffsetsCleared: syncOffsets,
    });
  });

  // API: Sign the add-on configuration token (prevents forged SSRF configs).
  app.post('/api/sign-config', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const body = (req.body || {}) as Partial<AddonUserConfig>;
    const upstream =
      typeof body.upstreamManifestUrl === 'string' ? body.upstreamManifestUrl.trim() : '';
    const audioAddon =
      typeof body.audioAddonManifestUrl === 'string' ? body.audioAddonManifestUrl.trim() : '';

    if ((upstream && !isValidHttpUrl(upstream)) || (audioAddon && !isValidHttpUrl(audioAddon))) {
      res.status(400).json({ error: 'URLs de addon inválidas.' });
      return;
    }
    try {
      if (upstream) await assertUrlAllowed(upstream, config);
      if (audioAddon) await assertUrlAllowed(audioAddon, config);
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof SsrfBlockedError
            ? err.message
            : 'Não foi possível validar as URLs do addon.',
      });
      return;
    }

    const keywords = Array.isArray(body.audioKeywords)
      ? body.audioKeywords
          .filter((keyword): keyword is string => typeof keyword === 'string' && keyword.trim().length > 0)
          .slice(0, 20)
          .map((keyword) => keyword.trim().toLowerCase().slice(0, 40))
      : undefined;

    const parsedBadKeywords = Array.isArray(body.badKeywords)
      ? body.badKeywords
          .filter((keyword): keyword is string => typeof keyword === 'string' && keyword.trim().length > 0)
          .slice(0, 40)
          .map((keyword) => keyword.trim().toLowerCase().slice(0, 40))
      : [];
    const badKeywords = [...new Set([...config.badKeywords, ...parsedBadKeywords])];

    const maxPairs =
      typeof body.maxPairs === 'number' && Number.isFinite(body.maxPairs)
        ? Math.max(1, Math.min(30, Math.round(body.maxPairs)))
        : undefined;

    const token = encodeAddonConfig({
      upstreamManifestUrl: upstream ? normalizeHttpUrl(upstream) || undefined : undefined,
      audioAddonManifestUrl: audioAddon ? normalizeHttpUrl(audioAddon) || undefined : undefined,
      audioKeywords: keywords,
      badKeywords,
      defaultAudioMode: normalizeAudioMode(body.defaultAudioMode, config.defaultAudioMode),
      defaultFormat: normalizeOutputFormat(body.defaultFormat, config.defaultFormat),
      defaultAudioOffsetMs: normalizeOffsetMs(body.defaultAudioOffsetMs),
      maxPairs,
    });
    res.json({ token });
  });

  // API: Test an upstream add-on manifest from the server's network point of view
  app.get('/api/test-addon', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const manifestUrl = typeof req.query.manifestUrl === 'string' ? req.query.manifestUrl.trim() : '';
    if (!isValidHttpUrl(manifestUrl)) {
      res.status(400).json({
        ok: false,
        error: 'URL inválida. Use http:// ou https://.',
        hint: 'Ex.: http://host.docker.internal:PORTA/manifest.json',
      });
      return;
    }

    try {
      await assertUrlAllowed(manifestUrl, config);
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof SsrfBlockedError ? err.message : 'URL bloqueada pela política SSRF.',
        hint: 'Para add-ons locais, libere o host exato em ALLOW_PRIVATE_HOSTS=host:porta.',
      });
      return;
    }

    const baseUrl = normalizeManifestBaseUrl(manifestUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
    try {
      const { response: upstream } = await fetchWithSsrfGuard(
        `${baseUrl}/manifest.json`,
        {
          headers: { 'User-Agent': config.userAgent, Accept: 'application/json' },
          signal: controller.signal,
        },
        config
      );
      const text = await readBodyLimited(upstream, config.upstreamMaxBytes);
      if (!upstream.ok) {
        res.status(502).json({
          ok: false,
          baseUrl,
          error: `O add-on respondeu HTTP ${upstream.status}.`,
          hint:
            upstream.status === 404
              ? 'A URL do manifesto não existe. Verifique o caminho e o token do add-on.'
              : localAddonHint(text.slice(0, 200)),
        });
        return;
      }

      let manifest: Record<string, unknown>;
      try {
        manifest = JSON.parse(text) as Record<string, unknown>;
      } catch {
        res.status(502).json({
          ok: false,
          baseUrl,
          error: 'A resposta não é um manifesto Stremio (JSON).',
          hint: 'Provavelmente é a página raiz do site. Use a URL que termina em /manifest.json, com o token do add-on.',
        });
        return;
      }

      const resources = Array.isArray(manifest.resources) ? (manifest.resources as unknown[]) : [];
      const hasStream = resources.some(
        (r) => r === 'stream' || (r && typeof r === 'object' && (r as { name?: string }).name === 'stream')
      );
      res.json({
        ok: true,
        baseUrl,
        id: typeof manifest.id === 'string' ? manifest.id : undefined,
        name: typeof manifest.name === 'string' ? manifest.name : undefined,
        version: typeof manifest.version === 'string' ? manifest.version : undefined,
        types: Array.isArray(manifest.types) ? manifest.types : [],
        hasStream,
        ...(hasStream
          ? {}
          : {
              hint:
                'O manifesto respondeu, mas não declara o recurso "stream". Em add-ons agregadores (AIOStreams) use a URL /stremio/<uuid>/<senha>/manifest.json, não a raiz do site.',
            }),
      });
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause;
      const message = (err as Error).message || 'erro desconhecido';
      res.status(502).json({
        ok: false,
        baseUrl,
        error: `Não foi possível alcançar o add-on: ${message}`,
        hint: localAddonHint(message, cause?.code || ''),
      });
    } finally {
      clearTimeout(timer);
    }
  });

  // API: Diagnose primary/secondary add-on streams and generated pairs
  app.get(['/:config/api/diagnose', '/api/diagnose'], async (req: Request, res: Response) => {
    if (!req.params.config && !requireAdmin(req, res, config)) return;
    const type = typeof req.query.type === 'string' ? req.query.type : 'movie';
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!id) {
      res.status(400).json({ error: 'Informe ?type=movie|series&id=tt...' });
      return;
    }

    const decodedConfig =
      typeof req.params.config === 'string'
        ? decodeAddonConfig(req.params.config, {
            audioMode: config.defaultAudioMode,
            format: config.defaultFormat,
          })
        : null;
    const upstreamUrl = decodedConfig?.upstreamManifestUrl || config.upstreamManifestUrl;
    const secondaryUrl = decodedConfig?.audioAddonManifestUrl;

    const [primary, secondary, secondaryRaw] = await Promise.all([
      upstreamUrl ? fetchUpstreamStreams(upstreamUrl, type, id, config, logger) : Promise.resolve([]),
      secondaryUrl ? fetchUpstreamStreams(secondaryUrl, type, id, config, logger) : Promise.resolve(null),
      secondaryUrl ? fetchRawStreamStats(secondaryUrl, type, id, config) : Promise.resolve(null),
    ]);
    // Only make the extra raw request when the primary returned nothing; DMM
    // rate-limits concurrent requests (429).
    const primaryRaw =
      primary.length === 0 && upstreamUrl ? await fetchRawStreamStats(upstreamUrl, type, id, config) : null;

    const requestedMode = decodedConfig?.defaultAudioMode || config.defaultAudioMode;
    const dubbedMode = requestedMode === 'original' ? 'replace' : requestedMode;
    const requestedFormat = decodedConfig?.defaultFormat || config.defaultFormat;
    const badKeywords = [
      ...new Set([...config.badKeywords, ...(decodedConfig?.badKeywords || [])]),
    ];
    const pairs = autoPairStreams(primary, secondary, {
      audioMode: dubbedMode,
      format: requestedFormat,
      audioOffsetMs: decodedConfig?.defaultAudioOffsetMs || 0,
      audioKeywords: decodedConfig?.audioKeywords,
      badKeywords,
      contentId: id,
    });
    res.json({
      type,
      id,
      upstream: {
        configured: Boolean(upstreamUrl),
        host: hostOf(upstreamUrl),
        directStreams: primary.length,
        raw: primaryRaw,
      },
      audioAddon: {
        configured: Boolean(secondaryUrl),
        host: hostOf(secondaryUrl),
        directStreams: secondary?.length ?? 0,
        raw: secondaryRaw,
      },
      keywords: decodedConfig?.audioKeywords || null,
      badKeywords: badKeywords.length > 0 ? badKeywords : null,
      pairs: pairs.map((pair) => ({
        video: pair.videoFilename,
        audio: pair.audioFilename,
        audioSize: pair.audioSize,
        mode: pair.audioMode,
      })),
    });
  });

  // API: Search streams from an upstream Stremio add-on (e.g. AIOStreams)
  app.get('/api/upstream-streams', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const manifestUrl = typeof req.query.manifestUrl === 'string' ? req.query.manifestUrl : '';
    const type = typeof req.query.type === 'string' ? req.query.type : 'movie';
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';

    if (!isValidHttpUrl(manifestUrl) || !id) {
      res.status(400).json({ error: 'Informe manifestUrl válido e id (ex: tt0133093).' });
      return;
    }
    try {
      await assertUrlAllowed(manifestUrl, config);
    } catch (err) {
      res.status(400).json({
        error: err instanceof SsrfBlockedError ? err.message : 'URL bloqueada pela política SSRF.',
      });
      return;
    }

    const streams = await fetchUpstreamStreams(manifestUrl, type, id, config, logger);
    res.json({ streams });
  });

  // API: List / Save / Delete processed pairs in local store
  app.get('/api/pairs', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const pairs = await pairStore.listAll();
    res.json({ pairs });
  });

  app.post('/api/pairs', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const body = req.body as Partial<StreamPairConfig> & { id?: string };
    if (
      !body ||
      typeof body.videoUrl !== 'string' ||
      typeof body.audioUrl !== 'string' ||
      !isValidHttpUrl(body.videoUrl) ||
      !isValidHttpUrl(body.audioUrl)
    ) {
      res.status(400).json({ error: 'videoUrl e audioUrl válidos são obrigatórios.' });
      return;
    }

    try {
      await assertUrlAllowed(body.videoUrl, config);
      await assertUrlAllowed(body.audioUrl, config);
    } catch (err) {
      res.status(400).json({
        error: err instanceof SsrfBlockedError ? err.message : 'URLs bloqueadas pela política SSRF.',
      });
      return;
    }

    const saved = await pairStore.save(typeof body.id === 'string' && body.id.trim() ? body.id : '*', {
      videoUrl: body.videoUrl,
      audioUrl: body.audioUrl,
      audioMode: normalizeAudioMode(body.audioMode, config.defaultAudioMode),
      format: normalizeOutputFormat(body.format, config.defaultFormat),
      audioOffsetMs: normalizeOffsetMs(body.audioOffsetMs),
      title: typeof body.title === 'string' ? body.title.slice(0, 120) : undefined,
      videoFilename: typeof body.videoFilename === 'string' ? body.videoFilename.slice(0, 160) : undefined,
      videoSize: typeof body.videoSize === 'string' ? body.videoSize.slice(0, 32) : undefined,
      audioFilename: typeof body.audioFilename === 'string' ? body.audioFilename.slice(0, 160) : undefined,
      audioSize: typeof body.audioSize === 'string' ? body.audioSize.slice(0, 32) : undefined,
      videoHeaders: sanitizeHeaders(body.videoHeaders),
      audioHeaders: sanitizeHeaders(body.audioHeaders),
    });

    res.status(201).json({ pair: saved });
  });

  app.delete('/api/pairs/:index', async (req: Request, res: Response) => {
    if (!requireAdmin(req, res, config)) return;
    const idx = Number.parseInt(String(req.params.index || ''), 10);
    const removed = await pairStore.removeAt(idx);
    if (!removed) {
      res.status(404).json({ error: 'Par não encontrado.' });
      return;
    }
    res.json({ ok: true });
  });

  // Stremio Stream Resource
  app.get(['/stream/:type/:id.json', '/:config/stream/:type/:id.json'], allowPlayerCors, async (req: Request, res: Response) => {
    const baseUrl = getStreamBaseUrl(req, config);
    const type = String(req.params.type || 'movie');
    const id = String(req.params.id || '');
    const pairs: StreamPairConfig[] = [];

    // 1. Saved / pre-processed pairs matching this content ID (or global '*')
    const savedForId = await pairStore.getForId(id);
    pairs.push(...savedForId);

    // 2. Decode user add-on config if present
    const decodedConfig =
      typeof req.params.config === 'string'
        ? decodeAddonConfig(req.params.config, {
            audioMode: config.defaultAudioMode,
            format: config.defaultFormat,
          })
        : null;

    if (decodedConfig?.pairs && decodedConfig.pairs.length > 0) {
      pairs.push(...decodedConfig.pairs);
    }

    const effectiveBadKeywords = [
      ...new Set([...config.badKeywords, ...(decodedConfig?.badKeywords || [])]),
    ];

    // 3. Query upstream Stremio add-on(s) dynamically when Stremio/Nuvio searches
    const upstreamUrl = decodedConfig?.upstreamManifestUrl || config.upstreamManifestUrl;
    if (upstreamUrl) {
      const secondaryStartedAt = Date.now();
      let [primaryStreams, secondaryAudioStreams] = await Promise.all([
        fetchUpstreamStreams(upstreamUrl, type, id, config, logger),
        decodedConfig?.audioAddonManifestUrl
          ? fetchUpstreamStreams(decodedConfig.audioAddonManifestUrl, type, id, config, logger)
          : Promise.resolve(null),
      ]);

      // AIOStreams/other add-ons can return an empty list transiently. Retry once
      // when it happened quickly, so the configured secondary is not silently
      // ignored and the primary (possibly PT-PT) audio is not used instead.
      if (
        decodedConfig?.audioAddonManifestUrl &&
        (!secondaryAudioStreams || secondaryAudioStreams.length === 0) &&
        Date.now() - secondaryStartedAt < 10_000
      ) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        secondaryAudioStreams = await fetchUpstreamStreams(
          decodedConfig.audioAddonManifestUrl,
          type,
          id,
          config,
          logger
        );
      }

      const requestedMode = decodedConfig?.defaultAudioMode || config.defaultAudioMode;
      // Only dubbed PT-BR options are offered; the original release serves as
      // the video source, not as a separate stream.
      const dubbedMode = requestedMode === 'original' ? 'replace' : requestedMode;
      const requestedFormat = decodedConfig?.defaultFormat || config.defaultFormat;
      const autoPaired = autoPairStreams(primaryStreams, secondaryAudioStreams, {
        audioMode: dubbedMode,
        format: requestedFormat,
        audioOffsetMs: decodedConfig?.defaultAudioOffsetMs || 0,
        audioKeywords: decodedConfig?.audioKeywords,
        badKeywords: effectiveBadKeywords,
        maxPairs: decodedConfig?.maxPairs ?? config.maxDubPairs,
        contentId: id,
      });
      logger.info('Upstream streams fetched', {
        type,
        id,
        primaryHost: hostOf(upstreamUrl),
        secondaryHost: hostOf(decodedConfig?.audioAddonManifestUrl),
        primaryCount: primaryStreams.length,
        secondaryCount: secondaryAudioStreams?.length ?? 0,
        autoPairs: autoPaired.length,
      });
      pairs.push(...autoPaired);
    }

    // 4. Optional direct query param pair
    const queryPair = resolvePairFromRequest(req, config, isAdminRequest(req, config));
    if (queryPair) {
      pairs.push(queryPair);
    }

    // Only PT-BR validated dubbed pairs become stream options. Any saved
    // "original" pair is used as a video source only and is not advertised.
    const dubbedPairs = pairs.filter((pair) => pair.audioMode !== 'original');
    const filteredPairs = dubbedPairs.filter(
      (pair) => !pairHasBadKeyword(pair, effectiveBadKeywords)
    );
    const streams = buildStreamsForPairs(filteredPairs, baseUrl);
    logger.info('Stream list built', {
      type,
      id,
      upstreamConfigured: Boolean(upstreamUrl),
      rawPairs: dubbedPairs.length,
      badPairsFiltered: dubbedPairs.length - filteredPairs.length,
      streams: streams.length,
    });
    res.set('Cache-Control', 'no-store').json({ streams });
  });

  // Diagnostic probe endpoint (checks Range support & stream codecs without full download)
  app.get('/probe', async (req: Request, res: Response) => {
    const pair = resolvePairFromRequest(req, config, isAdminRequest(req, config));
    if (!pair) {
      res.status(400).json({ error: 'Provide valid ?token=... or ?videoUrl=...&audioUrl=...' });
      return;
    }

    try {
      await validatePairUrls({ ...pair, audioMode: 'replace' }, config);
      const [videoRange, audioRange, videoProbe, audioProbe] = await Promise.all([
        checkUpstreamRangeSupport(pair.videoUrl, config, pair.videoHeaders),
        checkUpstreamRangeSupport(pair.audioUrl, config, pair.audioHeaders),
        probeMediaUrl(pair.videoUrl, config, logger, pair.videoHeaders),
        probeMediaUrl(pair.audioUrl, config, logger, pair.audioHeaders),
      ]);
      res.json({
        video: { ...videoRange, ...videoProbe },
        audio: { ...audioRange, ...audioProbe },
      });
    } catch (err) {
      const status = err instanceof SsrfBlockedError ? 403 : 502;
      res.status(status).json({ error: 'Upstream probe failed', detail: (err as Error).message });
    }
  });

  // Progressive / HTTP-Range-buffered Remux Endpoint
  const handleRemux = async (req: Request, res: Response) => {
    const pair = resolvePairFromRequest(req, config, isAdminRequest(req, config));
    if (!pair) {
      res.status(400).json({ error: 'Invalid or missing token / videoUrl / audioUrl' });
      return;
    }

    const rawStart = typeof req.query.start === 'string' ? req.query.start : req.query.t;
    const startSeconds = typeof rawStart === 'string' ? Math.max(0, Number.parseFloat(rawStart) || 0) : 0;

    try {
      await validatePairUrls(pair, config);
      await sessionManager.handleRemuxRequest(req, res, pair, startSeconds);
    } catch (err) {
      logger.error('Remux error', { error: (err as Error).message });
      if (!res.headersSent) {
        const status = err instanceof SsrfBlockedError ? 403 : 500;
        res.status(status).json({ error: 'Internal remux error', detail: (err as Error).message });
      }
    }
  };

  app.head('/remux', allowPlayerCors, handleRemux);
  app.get('/remux', allowPlayerCors, handleRemux);

  // HLS On-Demand Endpoints (native segment-based seek via HTTP Range)
  app.get('/hls/:token/playlist.m3u8', allowPlayerCors, async (req: Request, res: Response) => {
    const token = String(req.params.token || '');
    const pair = decodeStreamPairToken(token, {
      audioMode: config.defaultAudioMode,
      format: config.defaultFormat,
    });
    if (!pair) {
      res.status(400).json({ error: 'Invalid HLS stream token' });
      return;
    }
    try {
      await validatePairUrls(pair, config);
    } catch (err) {
      res.status(403).json({ error: (err as Error).message });
      return;
    }
    await handleHlsPlaylist(req, res, token, pair, getStreamBaseUrl(req, config), config, logger);
  });

  app.get('/hls/:token/seg/:index.ts', allowPlayerCors, async (req: Request, res: Response) => {
    const token = String(req.params.token || '');
    const pair = decodeStreamPairToken(token, {
      audioMode: config.defaultAudioMode,
      format: config.defaultFormat,
    });
    const index = Number.parseInt(String(req.params.index || ''), 10);
    if (!pair || !Number.isFinite(index) || index < 0) {
      res.status(400).json({ error: 'Invalid HLS segment request' });
      return;
    }
    try {
      await validatePairUrls(pair, config);
      await handleHlsSegment(req, res, token, index, pair, config, logger, segmentCache);
    } catch (err) {
      logger.error('HLS segment error', { error: (err as Error).message });
      if (!res.headersSent) {
        const status = err instanceof SsrfBlockedError ? 403 : 500;
        res.status(status).json({ error: 'Internal HLS segment error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  const shutdown = () => {
    sessionManager.destroyAll('server shutdown');
    killAllActiveFfmpeg('server shutdown');
    killAllAudioExtractions('server shutdown');
  };

  return { app, sessionManager, pairStore, segmentCache, shutdown };
}
