import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AppConfig, OutputFormat } from './config.js';
import type { Logger } from './logger.js';
import { tryAcquireChildProcess } from './processLimit.js';
import { normalizeHttpUrl } from './ssrf.js';
import type { StreamPairConfig } from './types.js';

export interface BuildFfmpegArgsOptions {
  pair: StreamPairConfig;
  config: AppConfig;
  startSeconds?: number;
  /** Seek position to use for both inputs. Defaults to `startSeconds`; HLS
   * passes the video keyframe at/before the segment boundary so the copied
   * video and the transcoded audio start on the same frame. */
  seekSeconds?: number;
  durationSeconds?: number;
  outputFormatOverride?: OutputFormat;
  hlsTimestampOffset?: number;
  /** Absolute stream index of the selected audio track (e.g. 2 -> -map 1:2). */
  audioStreamIndex?: number;
  /** Local extracted audio file. When present, it replaces the remote audio input. */
  localAudioPath?: string;
  /**
   * Start offset of the dubbed track relative to its file timeline. Only
   * applied with localAudioPath: extraction makes the local file's format
   * start equal the track start, so ffmpeg subtracts the offset and the
   * audio plays early by this amount unless it is re-applied via -itsoffset.
   * The remote input already preserves the relative offset, so it must not
   * be applied there.
   */
  localAudioStartOffsetSeconds?: number;
  /**
   * Detected constant timeline offset between the two releases
   * (`audioTime = videoTime + offset`, see avSync.ts). Applied by seeking
   * the audio input to `seek + offset`; when that would be negative the
   * audio starts at 0 and is delayed with -itsoffset instead.
   */
  autoSyncOffsetSeconds?: number;
}

const FFMPEG_FORMAT_WHITELIST =
  'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpegts,mpeg,avi,flv,hls';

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
  const entries = Object.entries(headers).filter(
    ([key, value]) =>
      /^(authorization|cookie|referer|user-agent|origin|x-[a-z0-9-]+)$/i.test(key) &&
      typeof value === 'string' &&
      value.length <= 8192 &&
      !/[\r\n\0]/.test(value)
  );
  if (entries.length === 0) return null;
  return entries.map(([key, value]) => `${key}: ${value}`).join('\r\n') + '\r\n';
}

export function buildInputNetworkArgs(
  url: string,
  config: AppConfig,
  headers?: Record<string, string>
): string[] {
  // Normalize first so HTTP:// (uppercase scheme) gets the same network
  // protections as http://; non-HTTP(S) inputs are rejected outright instead
  // of silently spawning without whitelists/timeouts.
  const normalized = normalizeHttpUrl(url);
  if (!normalized) {
    throw new Error(`URL de mídia inválida ou não HTTP(S): ${url.slice(0, 80)}`);
  }
  const customUa = headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent;
  const args = [
    '-protocol_whitelist', 'http,https,tcp,tls,crypto,httpproxy',
    '-format_whitelist', FFMPEG_FORMAT_WHITELIST,
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-rw_timeout', String(config.upstreamTimeoutMs * 1000),
    '-user_agent', customUa,
    '-seekable', '1',
  ];
  const formattedHeaders = formatHeadersArg(headers);
  if (formattedHeaders) {
    args.push('-headers', formattedHeaders);
  }
  return args;
}

/** Network args for ffprobe: same whitelists/timeout as ffmpeg inputs. */
export function buildFfprobeNetworkArgs(
  url: string,
  config: AppConfig,
  headers?: Record<string, string>,
  timeoutMs: number = config.upstreamTimeoutMs
): string[] {
  const normalized = normalizeHttpUrl(url);
  if (!normalized) {
    throw new Error(`URL de mídia inválida ou não HTTP(S): ${url.slice(0, 80)}`);
  }
  const customUa = headers?.['User-Agent'] || headers?.['user-agent'] || config.userAgent;
  const args = [
    '-protocol_whitelist', 'http,https,tcp,tls,crypto,httpproxy',
    '-format_whitelist', FFMPEG_FORMAT_WHITELIST,
    '-rw_timeout', String(timeoutMs * 1000),
    '-user_agent', customUa,
  ];
  const formattedHeaders = formatHeadersArg(headers);
  if (formattedHeaders) args.push('-headers', formattedHeaders);
  return args;
}

/**
 * Builds FFmpeg arguments for on-demand remuxing / audio replacement.
 * Places -ss before each -i so FFmpeg uses HTTP Range requests to seek
 * directly to the target timestamp without downloading the entire file.
 */
export function buildFfmpegArgs(options: BuildFfmpegArgsOptions): string[] {
  const { pair, config, startSeconds, seekSeconds, durationSeconds, outputFormatOverride, hlsTimestampOffset, audioStreamIndex, localAudioPath, localAudioStartOffsetSeconds, autoSyncOffsetSeconds } = options;
  const format = outputFormatOverride || pair.format;
  const seekTarget = typeof seekSeconds === 'number' ? seekSeconds : startSeconds;
  const audioMap = localAudioPath
    ? '1:a:0'
    : typeof audioStreamIndex === 'number'
      ? `1:${audioStreamIndex}`
      : '1:a:0';
  const args: string[] = ['-hide_banner', '-loglevel', 'warning'];

  const videoInputArgs = buildInputNetworkArgs(pair.videoUrl, config, pair.videoHeaders);
  args.push(...videoInputArgs);
  if (seekTarget && seekTarget > 0) {
    args.push('-ss', seekTarget.toFixed(3));
  }
  args.push('-i', normalizeHttpUrl(pair.videoUrl) || pair.videoUrl);

  const originalAudio = pair.audioMode === 'original';
  if (!originalAudio) {
    if (localAudioPath) {
      args.push(
        '-protocol_whitelist', 'file,pipe',
        '-format_whitelist', 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2'
      );
      const audioSeekTarget = (seekTarget || 0) + (autoSyncOffsetSeconds || 0);
      const audioSeek = Math.max(0, audioSeekTarget);
      if (audioSeek > 0) {
        args.push('-ss', audioSeek.toFixed(3));
      }
      const localOffsetSeconds =
        pair.audioOffsetMs / 1000 +
        (localAudioStartOffsetSeconds || 0) +
        (audioSeek - audioSeekTarget);
      if (localOffsetSeconds !== 0) {
        args.push('-itsoffset', localOffsetSeconds.toFixed(3));
      }
      args.push('-i', localAudioPath);
    } else {
      const audioInputArgs = buildInputNetworkArgs(pair.audioUrl, config, pair.audioHeaders);
      args.push(...audioInputArgs);
      const audioSeekTarget = (seekTarget || 0) + (autoSyncOffsetSeconds || 0);
      const audioSeek = Math.max(0, audioSeekTarget);
      if (audioSeek > 0) {
        args.push('-ss', audioSeek.toFixed(3));
      }
      const remoteOffsetSeconds =
        pair.audioOffsetMs / 1000 + (audioSeek - audioSeekTarget);
      if (remoteOffsetSeconds !== 0) {
        args.push('-itsoffset', remoteOffsetSeconds.toFixed(3));
      }
      args.push('-i', normalizeHttpUrl(pair.audioUrl) || pair.audioUrl);
    }
  }

  if (durationSeconds && durationSeconds > 0) {
    args.push('-t', durationSeconds.toFixed(3));
  }

  // Stream mapping according to selected audio mode
  args.push('-map', '0:v:0');
  if (originalAudio) {
    // Keep the release's own audio (first track) and only remux it to HLS/AAC.
    args.push('-map', '0:a:0?');
  } else if (pair.audioMode === 'replace') {
    args.push('-map', audioMap);
  } else if (pair.audioMode === 'add') {
    args.push('-map', audioMap, '-map', '0:a?');
  } else {
    // add-keep-original: keep original audio as primary, secondary as second track
    args.push('-map', '0:a?', '-map', audioMap);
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
  if (activeProcesses.size >= config.maxFfmpegProcesses) {
    throw new Error(`FFmpeg concurrency limit reached (${config.maxFfmpegProcesses})`);
  }
  const releaseSlot = tryAcquireChildProcess(config.maxChildProcesses);
  if (!releaseSlot) {
    throw new Error(`Limite global de processos filhos atingido (${config.maxChildProcesses})`);
  }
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
    releaseSlot();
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
    releaseSlot();
    logger.error('ffmpeg spawn error', { error: err.message });
  });

  return managed;
}
