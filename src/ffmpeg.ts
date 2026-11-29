import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AppConfig, OutputFormat } from './config.js';
import type { Logger } from './logger.js';
import type { StreamPairConfig } from './types.js';

export interface BuildFfmpegArgsOptions {
  pair: StreamPairConfig;
  config: AppConfig;
  startSeconds?: number;
  durationSeconds?: number;
  outputFormatOverride?: OutputFormat;
  hlsTimestampOffset?: number;
}

export function getContentTypeForFormat(format: OutputFormat): string {
  switch (format) {
    case 'fmp4':
      return 'video/mp4';
    case 'mkv':
      return 'video/x-matroska';
    case 'ts':
      return 'video/mp2t';
  }
}

function formatHeadersArg(headers?: Record<string, string>): string | null {
  if (!headers) return null;
  const entries = Object.entries(headers).filter(([k, v]) => k.trim() && v !== undefined);
  if (entries.length === 0) return null;
  return entries.map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
}

function buildInputNetworkArgs(
  url: string,
  config: AppConfig,
  headers?: Record<string, string>
): string[] {
  const args: string[] = [];
  if (url.startsWith('http://') || url.startsWith('https://')) {
    const customUa = headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent;
    args.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-rw_timeout', String(config.upstreamTimeoutMs * 1000),
      '-user_agent', customUa,
      '-seekable', '1'
    );
    const formattedHeaders = formatHeadersArg(headers);
    if (formattedHeaders) {
      args.push('-headers', formattedHeaders);
    }
  }
  return args;
}

/**
 * Builds FFmpeg arguments for on-demand remuxing / audio replacement.
 * Places -ss before each -i so FFmpeg uses HTTP Range requests to seek
 * directly to the target timestamp without downloading the entire file.
 */
export function buildFfmpegArgs(options: BuildFfmpegArgsOptions): string[] {
  const { pair, config, startSeconds, durationSeconds, outputFormatOverride, hlsTimestampOffset } = options;
  const format = outputFormatOverride || pair.format;
  const args: string[] = ['-hide_banner', '-loglevel', 'warning'];

  const videoInputArgs = buildInputNetworkArgs(pair.videoUrl, config, pair.videoHeaders);
  args.push(...videoInputArgs);
  if (startSeconds && startSeconds > 0) {
    args.push('-ss', startSeconds.toFixed(3));
  }
  args.push('-i', pair.videoUrl);

  const audioInputArgs = buildInputNetworkArgs(pair.audioUrl, config, pair.audioHeaders);
  args.push(...audioInputArgs);
  if (startSeconds && startSeconds > 0) {
    args.push('-ss', startSeconds.toFixed(3));
  }
  if (pair.audioOffsetMs !== 0) {
    args.push('-itsoffset', (pair.audioOffsetMs / 1000).toFixed(3));
  }
  args.push('-i', pair.audioUrl);

  if (durationSeconds && durationSeconds > 0) {
    args.push('-t', durationSeconds.toFixed(3));
  }

  // Stream mapping according to selected audio mode
  args.push('-map', '0:v:0');
  if (pair.audioMode === 'replace') {
    args.push('-map', '1:a:0');
  } else if (pair.audioMode === 'add') {
    args.push('-map', '1:a:0', '-map', '0:a?');
  } else {
    // add-keep-original: keep original audio as primary, secondary as second track
    args.push('-map', '0:a?', '-map', '1:a:0');
  }

  // Copy video without re-encoding; transcode audio to AAC for broad player compatibility
  args.push('-c:v', 'copy');
  args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');

  if (!durationSeconds) {
    args.push('-shortest');
  }

  if (format === 'fmp4') {
    args.push('-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof');
  } else if (format === 'mkv') {
    args.push('-f', 'matroska');
  } else {
    args.push('-mpegts_flags', '+resend_headers', '-f', 'mpegts');
    if (typeof hlsTimestampOffset === 'number' && hlsTimestampOffset >= 0) {
      args.push('-output_ts_offset', hlsTimestampOffset.toFixed(3));
    }
  }

  args.push('pipe:1');
  return args;
}

export interface ManagedFfmpegProcess {
  process: ChildProcessByStdio<null, Readable, Readable>;
  getRecentStderr: () => string;
  kill: (reason: string) => void;
  isKilled: () => boolean;
}

const activeProcesses = new Set<ManagedFfmpegProcess>();

export function getActiveFfmpegCount(): number {
  return activeProcesses.size;
}

export function killAllActiveFfmpeg(reason = 'server shutdown'): void {
  for (const proc of activeProcesses) {
    proc.kill(reason);
  }
}

export function spawnManagedFfmpeg(
  args: string[],
  config: AppConfig,
  logger: Logger
): ManagedFfmpegProcess {
  logger.debug('Spawning ffmpeg', { args: args.join(' ') });
  const child = spawn(config.ffmpegPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuffer = '';
  let killed = false;
  let forceKillTimer: NodeJS.Timeout | null = null;

  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuffer += chunk.toString('utf8');
    if (stderrBuffer.length > 8192) {
      stderrBuffer = stderrBuffer.slice(-8192);
    }
  });

  const managed: ManagedFfmpegProcess = {
    process: child,
    getRecentStderr: () => stderrBuffer.trim(),
    isKilled: () => killed,
    kill: (reason: string) => {
      if (killed) return;
      killed = true;
      logger.info('Terminating ffmpeg process', { pid: child.pid, reason });
      if (!child.killed) {
        child.kill('SIGTERM');
      }
      forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          logger.warn('Force-killing ffmpeg with SIGKILL', { pid: child.pid });
          child.kill('SIGKILL');
        }
      }, 2000);
      forceKillTimer.unref();
    },
  };

  activeProcesses.add(managed);

  child.on('close', (code, signal) => {
    activeProcesses.delete(managed);
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    if (code !== 0 && !killed) {
      logger.warn('ffmpeg exited unexpectedly', {
        pid: child.pid,
        code,
        signal,
        stderr: stderrBuffer.trim().slice(-500),
      });
    } else {
      logger.debug('ffmpeg closed', { pid: child.pid, code, signal, killed });
    }
  });

  child.on('error', (err) => {
    activeProcesses.delete(managed);
    logger.error('ffmpeg spawn error', { error: err.message });
  });

  return managed;
}
