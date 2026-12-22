import type { Request, Response } from 'express';
import { getLocalAudioPath } from './audioExtractor.js';
import { resolveAutoSyncOffsetSeconds } from './avSync.js';
import { selectAudioTrackInfo } from './audioTrack.js';
import type { AppConfig } from './config.js';
import { buildFfmpegArgs, spawnManagedFfmpeg } from './ffmpeg.js';
import { findVideoKeyframeAtOrBefore } from './keyframes.js';
import type { Logger } from './logger.js';
import { probeMediaUrl } from './probe.js';
import type { SegmentCache } from './segmentCache.js';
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

  // Warm the audio-track selection, the local audio extraction and the
  // auto-sync offset detection so the first segment does not pay for them.
  // Original-audio sessions do not use a second source.
  if (pair.audioMode !== 'original') {
    void getLocalAudioPath(pair, config, logger);
    void resolveAutoSyncOffsetSeconds(pair, config, logger);
  }

  res.status(200).set({
    'Content-Type': 'application/vnd.apple.mpegurl',
    'Cache-Control': 'no-store',
  }).send(lines.join('\n') + '\n');
}

/**
 * Streams a single HLS .ts segment on-demand using FFmpeg -ss/-t on both
 * videoUrl and audioUrl (HTTP Range seeking, zero full-file download).
 */
export async function handleHlsSegment(
  req: Request,
  res: Response,
  token: string,
  segmentIndex: number,
  pair: StreamPairConfig,
  config: AppConfig,
  logger: Logger,
  segmentCache: SegmentCache
): Promise<void> {
  const segDur = config.hlsSegmentDuration;
  const startSeconds = segmentIndex * segDur;
  const cacheKey = `${token}|${segmentIndex}`;

  const cached = segmentCache.get(cacheKey);
  if (cached) {
    res.status(200).set({
      'Content-Type': 'video/mp2t',
      'Content-Length': String(cached.length),
      'Cache-Control': 'no-store',
      'X-Segment-Cache': 'hit',
    }).end(cached);
    return;
  }

  // With stream-copied video, `-ss` can only start at a keyframe. Seek the
  // audio to that same keyframe so both streams begin on the same frame; using
  // the nominal boundary for audio leaves a keyframe-sized A/V gap per segment.
  // Run the keyframe lookup together with the audio probe/extraction so a slow
  // index read does not delay the segment on top of them.
  const originalAudio = pair.audioMode === 'original';
  const [audioTrack, localAudioPath, keyframe, autoSyncOffsetSeconds] = await Promise.all([
    originalAudio
      ? Promise.resolve(undefined)
      : selectAudioTrackInfo(pair.audioUrl, config, logger, pair.audioHeaders),
    originalAudio ? Promise.resolve(undefined) : getLocalAudioPath(pair, config, logger),
    startSeconds > 0
      ? findVideoKeyframeAtOrBefore(
          pair.videoUrl,
          startSeconds,
          config,
          logger,
          pair.videoHeaders
        )
      : Promise.resolve(startSeconds),
    originalAudio
      ? Promise.resolve(0)
      : resolveAutoSyncOffsetSeconds(pair, config, logger),
  ]);

  let seekSeconds = startSeconds;
  if (startSeconds > 0 && keyframe >= 0 && startSeconds - keyframe <= segDur) {
    seekSeconds = keyframe;
  } else if (startSeconds > 0) {
    logger.debug('Ignoring distant keyframe for HLS segment', {
      segment: segmentIndex,
      startSeconds,
      keyframe,
    });
  }

  const args = buildFfmpegArgs({
    pair,
    config,
    startSeconds,
    seekSeconds,
    // Cover the full nominal segment [startSeconds, startSeconds+segDur):
    // seeking to the keyframe before the boundary with only segDur of output
    // ended the segment early and the next segment started after a gap, so
    // seconds of content were missing at every boundary. Timestamps stay
    // truthful (offset = actual seek point); the pre-roll overlap with the
    // previous segment is trimmed by the player via PTS.
    durationSeconds: segDur + Math.max(0, startSeconds - seekSeconds),
    outputFormatOverride: 'ts',
    hlsTimestampOffset: seekSeconds,
    audioStreamIndex: audioTrack?.index,
    localAudioPath,
    localAudioStartOffsetSeconds: audioTrack?.relativeStartSeconds,
    autoSyncOffsetSeconds,
  });

  const managed = spawnManagedFfmpeg(args, config, logger.child({ hlsSegment: segmentIndex }));
  // Send headers immediately. Cloudflare Tunnel aborts slow origins that do not
  // send response headers within ~15s, which happens with slow debrid 4K seeks.
  res.status(200).set({
    'Content-Type': 'video/mp2t',
    // Keep Cloudflare/NPM from caching partial or failed segments.
    'Cache-Control': 'no-store',
    'X-Segment-Cache': 'miss',
  });
  res.flushHeaders();

  let headersSent = true;
  let clientClosed = false;
  let generationCompleted = false;
  let cacheable = true;
  let cachedBytes = 0;
  const chunks: Buffer[] = [];
  let detachTimer: NodeJS.Timeout | null = null;

  // If the player gives up waiting, let FFmpeg finish the segment in the
  // background and cache it. The next retry becomes a cache hit instead of
  // starting another FFmpeg and repeating the same timeout loop.
  const onClientClose = () => {
    if (clientClosed) return;
    clientClosed = true;
    if (!generationCompleted && !detachTimer) {
      detachTimer = setTimeout(() => {
        if (!generationCompleted) {
          managed.kill('HLS client closed; segment generation timed out');
        }
      }, 45_000);
      detachTimer.unref();
    }
  };

  req.on('close', onClientClose);
  res.on('close', onClientClose);

  managed.process.stdout.on('data', (chunk: Buffer) => {
    if (generationCompleted) return;
    if (cacheable) {
      if (cachedBytes + chunk.length <= config.hlsSegmentCacheBytes) {
        chunks.push(chunk);
        cachedBytes += chunk.length;
      } else {
        cacheable = false;
        chunks.length = 0;
        cachedBytes = 0;
      }
    }
    if (clientClosed || res.writableEnded) return;
    const ok = res.write(chunk);
    if (!ok) {
      managed.process.stdout.pause();
      res.once('drain', () => {
        if (!clientClosed) managed.process.stdout.resume();
      });
    }
  });

  managed.process.stdout.on('end', () => {
    generationCompleted = true;
    if (detachTimer) {
      clearTimeout(detachTimer);
      detachTimer = null;
    }
    if (!clientClosed && !res.writableEnded) {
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
    if (detachTimer) {
      clearTimeout(detachTimer);
      detachTimer = null;
    }
    if (code === 0 && generationCompleted && cacheable && chunks.length > 0) {
      segmentCache.set(cacheKey, Buffer.concat(chunks, cachedBytes));
    }
    if (code !== 0 && !clientClosed && !headersSent && !res.headersSent) {
      res.status(502).json({
        error: 'HLS segment remux failed',
        detail: managed.getRecentStderr(),
      });
    }
  });
}
