import { DEFAULT_BAD_KEYWORDS } from './keywords.js';

export type AudioMode = 'replace' | 'add' | 'add-keep-original' | 'original';
export type OutputFormat = 'fmp4' | 'mkv' | 'ts';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  port: number;
  host: string;
  publicUrl: string;
  /** Optional direct URL for media endpoints (remux/HLS), e.g. an NPM domain. */
  streamBaseUrl?: string;
  logLevel: LogLevel;
  ffmpegPath: string;
  ffprobePath: string;
  upstreamTimeoutMs: number;
  sessionIdleMs: number;
  bufferMaxBytes: number;
  hlsSegmentDuration: number;
  hlsSegmentCacheBytes: number;
  hlsSegmentCacheTtlMs: number;
  defaultFormat: OutputFormat;
  defaultAudioMode: AudioMode;
  /** Uploader/release terms that indicate ads or unsafe audio sync. */
  badKeywords: string[];
  /** Maximum number of dubbed PT-BR stream options. */
  maxDubPairs: number;
  userAgent: string;
  storePath: string;
  upstreamManifestUrl?: string;
  adminToken?: string;
  /** Legacy global opt-in: allow any private/LAN upstream or media host. Prefer allowPrivateHosts. */
  allowPrivateNetwork: boolean;
  /** Explicit private host allowlist entries: `host` or `host:port` (ALLOW_PRIVATE_HOSTS). */
  allowPrivateHosts: string[];
  /** Optional Host header allowlist for admin/configure routes (ALLOWED_HOSTS). */
  allowedHosts: string[];
  tokenSecret?: string;
  /** Bump to revoke every previously issued token (TOKEN_VERSION). */
  tokenVersion: number;
  playbackTokenTtlMs: number;
  configTokenTtlMs: number;
  /** Global cap for ffmpeg + ffprobe + extraction child processes. */
  maxChildProcesses: number;
  upstreamMaxBytes: number;
  upstreamMaxStreams: number;
  maxActiveSessions: number;
  maxFfmpegProcesses: number;
  audioCacheDir: string;
  audioCacheMaxBytes: number;
  audioCacheTtlMs: number;
  maxAudioExtractions: number;
  /** Detect constant A/V offset between different cuts (AUTO_SYNC_OFFSET). */
  autoSyncEnabled: boolean;
  /** Overall budget for one auto-sync detection (AUTO_SYNC_TIMEOUT_MS). */
  autoSyncTimeoutMs: number;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseKeywordList(value: string | undefined, fallback: string[]): string[] {
  if (!value) return fallback;
  const list = value
    .split(/[,;]/)
    .map((item) => item.trim().toLowerCase().replace(/["<>]/g, ''))
    .filter(Boolean);
  return list.length > 0 ? list : fallback;
}

function parseHostList(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/[,;\s]+/).map((v) => v.trim().toLowerCase()).filter(Boolean);
}

function parseLogLevel(value: string | undefined): LogLevel {
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') {
    return value;
  }
  return 'info';
}

function parseOutputFormat(value: string | undefined): OutputFormat {
  if (value === 'fmp4' || value === 'mkv' || value === 'ts') {
    return value;
  }
  return 'fmp4';
}

function parseAudioMode(value: string | undefined): AudioMode {
  if (value === 'replace' || value === 'add' || value === 'add-keep-original' || value === 'original') {
    return value;
  }
  return 'replace';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // AUDIOSWAP_PORT wins over the generic PORT so a shared .env/stack where
  // another add-on owns PORT (e.g. 7000) cannot move this server.
  const rawPort = parsePositiveInt(env.AUDIOSWAP_PORT ?? env.PORT, 7004);
  const port = rawPort <= 65535 ? rawPort : 7004;
  const host = env.HOST || '0.0.0.0';
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const streamBaseUrl = (env.STREAM_BASE_URL || '').replace(/\/+$/, '') || undefined;

  return {
    port,
    host,
    publicUrl,
    streamBaseUrl,
    logLevel: parseLogLevel(env.LOG_LEVEL),
    ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: env.FFPROBE_PATH || 'ffprobe',
    upstreamTimeoutMs: parsePositiveInt(env.UPSTREAM_TIMEOUT_MS, 15000),
    sessionIdleMs: parsePositiveInt(env.SESSION_IDLE_MS, 30000),
    bufferMaxBytes: parsePositiveInt(env.BUFFER_MAX_BYTES, 16 * 1024 * 1024),
    hlsSegmentDuration: parsePositiveInt(env.HLS_SEGMENT_DURATION, 10),
    hlsSegmentCacheBytes: parsePositiveInt(env.HLS_SEGMENT_CACHE_BYTES, 256 * 1024 * 1024),
    hlsSegmentCacheTtlMs: parsePositiveInt(env.HLS_SEGMENT_CACHE_TTL_MS, 600000),
    defaultFormat: parseOutputFormat(env.DEFAULT_FORMAT),
    defaultAudioMode: parseAudioMode(env.DEFAULT_AUDIO_MODE),
    badKeywords: parseKeywordList(env.BAD_KEYWORDS, DEFAULT_BAD_KEYWORDS),
    maxDubPairs: parsePositiveInt(env.MAX_DUB_PAIRS, 12),
    userAgent:
      env.USER_AGENT ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    storePath: env.STORE_PATH || './data/pairs.json',
    upstreamManifestUrl: env.UPSTREAM_MANIFEST_URL || undefined,
    adminToken: env.ADMIN_TOKEN || undefined,
    allowPrivateNetwork: env.ALLOW_PRIVATE_NETWORK === 'true',
    allowPrivateHosts: parseHostList(env.ALLOW_PRIVATE_HOSTS),
    allowedHosts: parseHostList(env.ALLOWED_HOSTS),
    tokenSecret: env.TOKEN_SECRET || undefined,
    tokenVersion: parsePositiveInt(env.TOKEN_VERSION, 1),
    playbackTokenTtlMs: parsePositiveInt(env.PLAYBACK_TOKEN_TTL_HOURS, 12) * 60 * 60 * 1000,
    configTokenTtlMs: parsePositiveInt(env.CONFIG_TOKEN_TTL_DAYS, 365) * 24 * 60 * 60 * 1000,
    maxChildProcesses: parsePositiveInt(
      env.MAX_CHILD_PROCESSES,
      parsePositiveInt(env.MAX_FFMPEG_PROCESSES, 24)
    ),
    upstreamMaxBytes: parsePositiveInt(env.UPSTREAM_MAX_BYTES, 5 * 1024 * 1024),
    upstreamMaxStreams: parsePositiveInt(env.UPSTREAM_MAX_STREAMS, 500),
    maxActiveSessions: parsePositiveInt(env.MAX_ACTIVE_SESSIONS, 16),
    maxFfmpegProcesses: parsePositiveInt(env.MAX_FFMPEG_PROCESSES, 24),
    audioCacheDir: env.AUDIO_CACHE_DIR || './data/audio-cache',
    audioCacheMaxBytes: parsePositiveInt(env.AUDIO_CACHE_MAX_BYTES, 2 * 1024 ** 3),
    audioCacheTtlMs: parsePositiveInt(env.AUDIO_CACHE_TTL_MS, 6 * 60 * 60 * 1000),
    maxAudioExtractions: parsePositiveInt(env.MAX_AUDIO_EXTRACTIONS, 2),
    autoSyncEnabled: env.AUTO_SYNC_OFFSET !== 'false',
    autoSyncTimeoutMs: Math.min(
      30_000,
      Math.max(1_000, parsePositiveInt(env.AUTO_SYNC_TIMEOUT_MS, 12_000))
    ),
  };
}
