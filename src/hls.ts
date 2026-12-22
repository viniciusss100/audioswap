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

  // EXTINF is nominal: actual segments run keyframe-to-keyframe around the
  // nominal boundaries (see resolveSegmentWindow), so durations vary by up
  // to one GOP while content stays contiguous and non-overlapping.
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

export interface SegmentWindow {
  seekSeconds: number;
  durationSeconds: number;
}

/**
 * Resolves the content window of one HLS segment.
 *
 * Stream-copied video can only start at a keyframe, so a segment nominally
 * covering [start, start+segDur) actually starts at the keyframe at/before
 * `start`. Ending it at the nominal end (the previous behavior) made
 * consecutive segments overlap by the keyframe pre-roll: players that append
 * segments by playlist timeline replayed that overlap at every boundary
 * (EXTINF declared segDur while the segment carried segDur+pre-roll), and
 * players honoring PTS received non-monotonic timestamps.
 *
 * Instead, the segment ends where the next segment begins — the keyframe
 * at/before the next nominal boundary — so segments partition the timeline
 * with no overlap and no gap, at the cost of actual durations varying around
 * segDur by up to one GOP (EXTINF stays nominal; probing every boundary at
 * playlist time would mean hundreds of index reads for a feature film).
 *
 * Fallbacks keep the old nominal-end window when the next keyframe is
 * unknown or not after this segment's start (GOP longer than segDur cannot
 * be partitioned into this many non-empty keyframe-aligned segments).
 */
export function resolveSegmentWindow(
  startSeconds: number,
  segDur: number,
  keyframe: number,
  nextKeyframe: number,
  totalDurationSeconds?: number
): SegmentWindow {
  let seekSeconds = startSeconds;
  if (startSeconds > 0 && keyframe >= 0 && startSeconds - keyframe <= segDur) {
    seekSeconds = keyframe;
  }
  let endSeconds = startSeconds + segDur;
  if (nextKeyframe > seekSeconds && nextKeyframe <= startSeconds + 2 * segDur) {
    endSeconds = nextKeyframe;
  }
  if (
    totalDurationSeconds !== undefined &&
    totalDurationSeconds > seekSeconds &&
    endSeconds > totalDurationSeconds
  ) {
    endSeconds = totalDurationSeconds;
  }
  return {
    seekSeconds,
    durationSeconds: Math.max(0.1, endSeconds - seekSeconds),
  };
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
  const [
    audioTrack,
    localAudioPath,
    keyframe,
    nextKeyframe,
    autoSyncOffsetSeconds,
    totalDurationSeconds,
  ] = await Promise.all([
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
    // Where the next segment starts; cached, so it is reused as that
    // segment's own keyframe lookup.
    findVideoKeyframeAtOrBefore(
      pair.videoUrl,
      startSeconds + segDur,
      config,
      logger,
      pair.videoHeaders
    ),
    originalAudio
      ? Promise.resolve(0)
      : resolveAutoSyncOffsetSeconds(pair, config, logger),
    // Cached from the playlist probe; caps the last segment so donor audio
    // does not run past the end of the video.
    probeMediaUrl(pair.videoUrl, config, logger, pair.videoHeaders)
      .then((probe) => (probe.durationSeconds > 0 ? probe.durationSeconds : undefined))
      .catch(() => undefined),
  ]);

  if (startSeconds > 0 && !(keyframe >= 0 && startSeconds - keyframe <= segDur)) {
    logger.debug('Ignoring distant keyframe for HLS segment', {
      segment: segmentIndex,
      startSeconds,
      keyframe,
    });
  }
  const { seekSeconds, durationSeconds } = resolveSegmentWindow(
    startSeconds,
    segDur,
    keyframe,
    nextKeyframe,
    totalDurationSeconds
  );

  const args = buildFfmpegArgs({
    pair,
    config,
    startSeconds,
    seekSeconds,
    // Keyframe-to-keyframe window: no overlap with the previous segment and
    // no gap before the next one (see resolveSegmentWindow). Timestamps stay
    // truthful (offset = actual seek point).
    durationSeconds,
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
