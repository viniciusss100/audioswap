import type { Request, Response } from 'express';
import type { AppConfig } from './config.js';
import { buildFfmpegArgs, spawnManagedFfmpeg } from './ffmpeg.js';
import type { Logger } from './logger.js';
import { probeMediaUrl } from './probe.js';
import type { StreamPairConfig } from './types.js';

/**
 * Generates a VOD HLS (.m3u8) playlist on-demand by probing only the duration
 * of the primary video URL (via ffprobe Range reads, without downloading the file).
 */
export async function handleHlsPlaylist(
  _req: Request,
  res: Response,
  token: string,
  pair: StreamPairConfig,
  baseUrl: string,
  config: AppConfig,
  logger: Logger
): Promise<void> {
  let duration = 7200;
  try {
    const probe = await probeMediaUrl(pair.videoUrl, config, logger, pair.videoHeaders);
    if (probe.durationSeconds > 0) {
      duration = probe.durationSeconds;
    }
  } catch (err) {
    logger.warn('ffprobe failed for HLS playlist; falling back to default duration', {
      error: (err as Error).message,
    });
  }

  const segDur = config.hlsSegmentDuration;
  const count = Math.max(1, Math.ceil(duration / segDur));

  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${segDur}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];

  for (let i = 0; i < count; i += 1) {
    const remaining = duration - i * segDur;
    const thisDur = Math.min(segDur, Math.max(0.5, remaining));
    lines.push(`#EXTINF:${thisDur.toFixed(3)},`);
    lines.push(`${baseUrl}/hls/${encodeURIComponent(token)}/seg/${i}.ts`);
  }

  lines.push('#EXT-X-ENDLIST');

  res.status(200).set({
    'Content-Type': 'application/vnd.apple.mpegurl',
    'Cache-Control': 'no-store',
  }).send(lines.join('\n') + '\n');
}

/**
 * Streams a single HLS .ts segment on-demand using FFmpeg -ss/-t on both
 * videoUrl and audioUrl (HTTP Range seeking, zero full-file download).
 */
export function handleHlsSegment(
  req: Request,
  res: Response,
  segmentIndex: number,
  pair: StreamPairConfig,
  config: AppConfig,
  logger: Logger
): void {
  const segDur = config.hlsSegmentDuration;
  const startSeconds = segmentIndex * segDur;

  const args = buildFfmpegArgs({
    pair,
    config,
    startSeconds,
    durationSeconds: segDur,
    outputFormatOverride: 'ts',
    hlsTimestampOffset: startSeconds,
  });

  const managed = spawnManagedFfmpeg(args, config, logger.child({ hlsSegment: segmentIndex }));
  let headersSent = false;
  let closed = false;

  const cleanup = (reason: string) => {
    if (closed) return;
    closed = true;
    managed.kill(reason);
  };

  req.on('close', () => cleanup('HLS client disconnected'));
  res.on('close', () => cleanup('HLS response closed'));

  managed.process.stdout.on('data', (chunk: Buffer) => {
    if (closed) return;
    if (!headersSent) {
      headersSent = true;
      res.status(200).set({
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'public, max-age=60',
      });
    }
    const ok = res.write(chunk);
    if (!ok) {
      managed.process.stdout.pause();
      res.once('drain', () => {
        if (!closed) managed.process.stdout.resume();
      });
    }
  });

  managed.process.stdout.on('end', () => {
    if (!closed && !res.writableEnded) {
      if (!headersSent) {
        res.status(502).json({
          error: 'Empty HLS segment from ffmpeg',
          detail: managed.getRecentStderr(),
        });
      } else {
        res.end();
      }
    }
  });

  managed.process.on('close', (code) => {
    if (code !== 0 && !closed && !headersSent && !res.headersSent) {
      res.status(502).json({
        error: 'HLS segment remux failed',
        detail: managed.getRecentStderr(),
      });
    }
  });
}
