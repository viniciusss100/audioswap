import type { Request, Response } from 'express';
import { getLocalAudioPath } from './audioExtractor.js';
import { selectAudioTrackIndex } from './audioTrack.js';
import type { AppConfig } from './config.js';
import { findVideoKeyframeAtOrBefore } from './keyframes.js';
import {
  buildFfmpegArgs,
  getContentTypeForFormat,
  spawnManagedFfmpeg,
  type ManagedFfmpegProcess,
} from './ffmpeg.js';
import type { Logger } from './logger.js';
import type { StreamPairConfig } from './types.js';

interface ParsedRange {
  start: number;
  end: number | null;
}

export function parseRangeHeader(header: string | undefined): ParsedRange | null {
  if (!header) return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number.parseInt(match[1], 10);
  const end = match[2] ? Number.parseInt(match[2], 10) : null;
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== null && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

/**
 * Maintains an active FFmpeg pipe with a bounded sliding-window byte buffer
 * so chunked HTTP Range requests (e.g. ExoPlayer / Stremio) can read
 * sequentially without restarting FFmpeg on every chunk.
 */
class RemuxSession {
  readonly key: string;
  private readonly maxBufferBytes: number;
  private readonly idleMs: number;
  private readonly logger: Logger;
  private readonly managed: ManagedFfmpegProcess;

  private chunks: Buffer[] = [];
  private bufferStartOffset = 0;
  private totalBytesProduced = 0;
  private eof = false;
  private failedError: string | null = null;
  private activeReaders = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private waiters: Array<() => void> = [];
  private destroyed = false;

  constructor(
    key: string,
    pair: StreamPairConfig,
    startSeconds: number,
    seekSeconds: number,
    config: AppConfig,
    logger: Logger,
    audioStreamIndex: number | undefined,
    localAudioPath: string | undefined,
    private readonly onDestroy: (key: string) => void
  ) {
    this.key = key;
    this.maxBufferBytes = config.bufferMaxBytes;
    this.idleMs = config.sessionIdleMs;
    this.logger = logger.child({ sessionKey: key });

    const args = buildFfmpegArgs({
      pair,
      config,
      startSeconds,
      seekSeconds,
      audioStreamIndex,
      localAudioPath,
    });
    this.managed = spawnManagedFfmpeg(args, config, this.logger);

    const stdout = this.managed.process.stdout;

    stdout.on('data', (chunk: Buffer) => {
      if (this.destroyed) return;
      this.chunks.push(chunk);
      this.totalBytesProduced += chunk.length;
      this.trimBufferIfNeeded();
      this.notifyWaiters();
    });

    stdout.on('end', () => {
      this.eof = true;
      this.notifyWaiters();
    });

    this.managed.process.on('close', (code) => {
      if (code !== 0 && !this.managed.isKilled() && this.totalBytesProduced === 0) {
        this.failedError = this.managed.getRecentStderr() || `ffmpeg exited with code ${code}`;
      }
      this.eof = true;
      this.notifyWaiters();
    });

    this.resetIdleTimer();
  }

  private trimBufferIfNeeded(): void {
    let bufferedSize = this.totalBytesProduced - this.bufferStartOffset;
    while (bufferedSize > this.maxBufferBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.bufferStartOffset += removed.length;
      bufferedSize -= removed.length;
    }
    // Apply backpressure if buffer is full and nobody is draining fast enough
    if (bufferedSize >= this.maxBufferBytes) {
      this.managed.process.stdout.pause();
    }
  }

  private maybeResumeUpstream(): void {
    const bufferedSize = this.totalBytesProduced - this.bufferStartOffset;
    if (!this.destroyed && !this.eof && bufferedSize < this.maxBufferBytes * 0.75) {
      this.managed.process.stdout.resume();
    }
  }

  private notifyWaiters(): void {
    const current = this.waiters;
    this.waiters = [];
    for (const wake of current) {
      wake();
    }
  }

  private waitForData(): Promise<void> {
    if (this.eof || this.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.activeReaders === 0 && !this.destroyed) {
      this.idleTimer = setTimeout(() => {
        this.destroy('session idle timeout');
      }, this.idleMs);
      this.idleTimer.unref();
    }
  }

  hasByteZero(): boolean {
    return !this.destroyed && this.bufferStartOffset === 0;
  }

  destroy(reason: string): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.managed.kill(reason);
    this.chunks = [];
    this.notifyWaiters();
    this.onDestroy(this.key);
  }

  private readSlice(offset: number, maxLength: number): Buffer {
    if (offset < this.bufferStartOffset || offset >= this.totalBytesProduced) {
      return Buffer.alloc(0);
    }

    const parts: Buffer[] = [];
    let cursor = this.bufferStartOffset;
    let remaining = maxLength;

    for (const chunk of this.chunks) {
      const chunkEnd = cursor + chunk.length;
      if (chunkEnd <= offset) {
        cursor = chunkEnd;
        continue;
      }
      const startInChunk = Math.max(0, offset - cursor);
      const take = Math.min(chunk.length - startInChunk, remaining);
      if (take > 0) {
        parts.push(chunk.subarray(startInChunk, startInChunk + take));
        remaining -= take;
      }
      cursor = chunkEnd;
      if (remaining <= 0) break;
    }

    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }

  async serveRequest(req: Request, res: Response, range: ParsedRange | null, contentType: string): Promise<void> {
    this.activeReaders += 1;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const isBoundedRange = range !== null && range.end !== null;
    const requestedStart = range ? range.start : 0;
    let cursor = requestedStart;
    let clientClosed = false;

    const onClose = () => {
      clientClosed = true;
      this.activeReaders = Math.max(0, this.activeReaders - 1);
      // If it was an unbounded stream (200 OK or open-ended Range), kill immediately on disconnect.
      // If it was a bounded chunked Range request, keep alive briefly for the next sequential chunk.
      if (!isBoundedRange) {
        this.destroy('client disconnected from continuous stream');
      } else {
        this.resetIdleTimer();
      }
    };

    req.on('close', onClose);
    res.on('close', onClose);

    try {
      // Wait for initial bytes or EOF
      while (!clientClosed && !this.destroyed && this.totalBytesProduced <= requestedStart && !this.eof) {
        await this.waitForData();
      }

      if (clientClosed || this.destroyed) return;

      if (this.failedError) {
        if (!res.headersSent) {
          res.status(502).json({ error: 'Upstream remux failed', detail: this.failedError });
        }
        return;
      }

      if (requestedStart < this.bufferStartOffset || (this.eof && requestedStart >= this.totalBytesProduced && requestedStart > 0)) {
        if (!res.headersSent) {
          res.status(416).set('Content-Range', `bytes */${this.eof ? this.totalBytesProduced : '*'}`).end();
        }
        return;
      }

      if (isBoundedRange && range) {
        // Wait until we have up to range.end + 1 or EOF (capped to avoid deadlock)
        const targetOffset = range.end! + 1;
        while (!clientClosed && !this.destroyed && this.totalBytesProduced < targetOffset && !this.eof) {
          await this.waitForData();
        }
        if (clientClosed || this.destroyed) return;

        const availableEnd = Math.min(range.end!, this.totalBytesProduced - 1);
        const length = Math.max(0, availableEnd - requestedStart + 1);
        const payload = this.readSlice(requestedStart, length);
        const totalLabel = this.eof ? String(this.totalBytesProduced) : '*';

        res.status(206);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${requestedStart}-${requestedStart + payload.length - 1}/${totalLabel}`,
          'Content-Length': String(payload.length),
          'Cache-Control': 'no-store',
        });
        res.end(payload);
        this.maybeResumeUpstream();
        return;
      }

      // Continuous streaming response (200 OK for start=0, or 206 for start>0)
      if (requestedStart === 0) {
        res.status(200);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Transfer-Encoding': 'chunked',
        });
      } else {
        // Serve available + streaming bytes from requestedStart
        res.status(206);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${requestedStart}-${Math.max(requestedStart, this.totalBytesProduced - 1)}/*`,
          'Cache-Control': 'no-store',
        });
      }

      while (!clientClosed && !this.destroyed) {
        if (cursor < this.totalBytesProduced) {
          const chunk = this.readSlice(cursor, 256 * 1024);
          if (chunk.length > 0) {
            cursor += chunk.length;
            const ok = res.write(chunk);
            this.maybeResumeUpstream();
            if (!ok) {
              await new Promise<void>((resolve) => res.once('drain', resolve));
            }
            continue;
          }
        }
        if (this.eof) break;
        await this.waitForData();
      }

      if (!clientClosed && !res.writableEnded) {
        res.end();
      }
    } finally {
      req.off('close', onClose);
      res.off('close', onClose);
    }
  }
}

export class RemuxSessionManager {
  private readonly sessions = new Map<string, RemuxSession>();

  constructor(private readonly config: AppConfig, private readonly logger: Logger) {}

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  destroyAll(reason = 'shutdown'): void {
    for (const session of [...this.sessions.values()]) {
      session.destroy(reason);
    }
  }

  async handleRemuxRequest(
    req: Request,
    res: Response,
    pair: StreamPairConfig,
    startSeconds: number
  ): Promise<void> {
    const contentType = getContentTypeForFormat(pair.format);

    if (req.method === 'HEAD') {
      res.status(200).set({
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      }).end();
      return;
    }

    const range = parseRangeHeader(req.headers.range);
    const sessionKey = `${pair.videoUrl}|${pair.audioUrl}|${pair.audioMode}|${pair.format}|${pair.audioOffsetMs}|${startSeconds}`;

    let session = this.sessions.get(sessionKey);
    // Reuse active session if it still holds byte 0 in its sliding window; otherwise restart cleanly
    if (session && (!range || range.start === 0) && !session.hasByteZero()) {
      session.destroy('restarting stream from byte 0');
      session = undefined;
    }

    if (!session) {
      if (this.sessions.size >= this.config.maxActiveSessions) {
        res.status(429).json({ error: 'Too many active remux sessions' });
        return;
      }
      // Same keyframe alignment as HLS: stream-copied video can only start at a
      // keyframe, so seek the audio there too instead of the nominal offset.
      // Run it alongside the audio probe/extraction to avoid extra latency.
      const originalAudio = pair.audioMode === 'original';
      const [audioStreamIndex, localAudioPath, keyframe] = await Promise.all([
        originalAudio
          ? Promise.resolve(undefined)
          : selectAudioTrackIndex(pair.audioUrl, this.config, this.logger, pair.audioHeaders),
        originalAudio
          ? Promise.resolve(undefined)
          : getLocalAudioPath(pair, this.config, this.logger),
        startSeconds > 0
          ? findVideoKeyframeAtOrBefore(
              pair.videoUrl,
              startSeconds,
              this.config,
              this.logger,
              pair.videoHeaders
            )
          : Promise.resolve(startSeconds),
      ]);
      let seekSeconds = startSeconds;
      if (startSeconds > 0 && keyframe >= 0 && startSeconds - keyframe <= 15) {
        seekSeconds = keyframe;
      }
      session = new RemuxSession(
        sessionKey,
        pair,
        startSeconds,
        seekSeconds,
        this.config,
        this.logger,
        audioStreamIndex,
        localAudioPath,
        (key) => {
          if (this.sessions.get(key) === session) {
            this.sessions.delete(key);
          }
        }
      );
      this.sessions.set(sessionKey, session);
    }

    await session.serveRequest(req, res, range, contentType);
  }
}
