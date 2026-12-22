import type { Request, Response } from 'express';
import { getLocalAudioPath } from './audioExtractor.js';
import { resolveAutoSyncOffsetSeconds } from './avSync.js';
import { selectAudioTrackInfo } from './audioTrack.js';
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
  // One entry per in-flight response; cursor is the next byte it still needs,
  // which also bounds how far the sliding window may trim.
  private readonly readers = new Set<{ cursor: number }>();
  private idleTimer: NodeJS.Timeout | null = null;
  private waiters: Array<() => void> = [];
  private readonly drainWaiters = new Set<() => void>();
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
    localAudioStartOffsetSeconds: number | undefined,
    autoSyncOffsetSeconds: number,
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
      localAudioStartOffsetSeconds,
      autoSyncOffsetSeconds,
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
    // Never trim bytes an active reader still needs; the slowest reader
    // bounds the window. With no readers, keep only the newest chunk.
    let minReaderCursor = Number.POSITIVE_INFINITY;
    for (const reader of this.readers) {
      minReaderCursor = Math.min(minReaderCursor, reader.cursor);
    }
    let bufferedSize = this.totalBytesProduced - this.bufferStartOffset;
    while (
      bufferedSize > this.maxBufferBytes &&
      this.chunks.length > 1 &&
      this.bufferStartOffset + this.chunks[0].length <= minReaderCursor
    ) {
      const removed = this.chunks.shift()!;
      this.bufferStartOffset += removed.length;
      bufferedSize -= removed.length;
    }
    // Backpressure is based on bytes the slowest reader has not consumed
    // yet, not on the retained window behind it.
    if (this.unreadBytes() >= this.maxBufferBytes) {
      this.managed.process.stdout.pause();
    }
  }

  private unreadBytes(): number {
    let minReaderCursor = Number.POSITIVE_INFINITY;
    for (const reader of this.readers) {
      minReaderCursor = Math.min(minReaderCursor, reader.cursor);
    }
    return minReaderCursor === Number.POSITIVE_INFINITY
      ? 0
      : this.totalBytesProduced - minReaderCursor;
  }

  private maybeResumeUpstream(): void {
    // Trim first: while stdout is paused no 'data' events fire, so reader
    // progress is the only chance to drop consumed chunks and unpause.
    this.trimBufferIfNeeded();
    if (!this.destroyed && !this.eof && this.unreadBytes() < this.maxBufferBytes * 0.75) {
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

  private wakeDrainWaiters(): void {
    const current = [...this.drainWaiters];
    this.drainWaiters.clear();
    for (const wake of current) {
      wake();
    }
  }

  /** Resolves on socket drain, client close or session destroy. */
  private waitForDrain(res: Response): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        this.drainWaiters.delete(wake);
        res.off('drain', wake);
        resolve();
      };
      this.drainWaiters.add(wake);
      res.once('drain', wake);
    });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.readers.size === 0 && !this.destroyed) {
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
    this.wakeDrainWaiters();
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
    const isBoundedRange = range !== null && range.end !== null;
    const requestedStart = range ? range.start : 0;
    const reader = { cursor: requestedStart };
    this.readers.add(reader);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    let clientClosed = false;
    // Set once we intentionally end the response, so the resulting 'close'
    // events are not mistaken for a premature client disconnect.
    let finished = false;

    const onClose = () => {
      if (finished || clientClosed) return;
      clientClosed = true;
      // Wake every waiter so no loop stays parked on data/drain forever.
      // Reader accounting happens exactly once, in the finally below.
      this.notifyWaiters();
      this.wakeDrainWaiters();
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
          finished = true;
          res.status(502).json({ error: 'Upstream remux failed', detail: this.failedError });
        }
        return;
      }

      if (requestedStart < this.bufferStartOffset || (this.eof && requestedStart >= this.totalBytesProduced && requestedStart > 0)) {
        if (!res.headersSent) {
          finished = true;
          res.status(416).set('Content-Range', `bytes */${this.eof ? this.totalBytesProduced : '*'}`).end();
        }
        return;
      }

      const targetOffset = isBoundedRange && range ? range.end! + 1 : Number.POSITIVE_INFINITY;
      // A bounded range can be buffered whole only if it fits the sliding
      // window; anything larger must stream, otherwise the buffer fills,
      // stdout pauses and the reader waits for bytes that never arrive.
      const canBufferWholeRange =
        isBoundedRange && targetOffset - this.bufferStartOffset <= this.maxBufferBytes;

      let endExclusive = targetOffset;
      if (isBoundedRange && range && (this.eof || canBufferWholeRange)) {
        // Wait until we have up to range.end + 1 or EOF, then answer exactly.
        while (!clientClosed && !this.destroyed && this.totalBytesProduced < targetOffset && !this.eof) {
          await this.waitForData();
        }
        if (clientClosed || this.destroyed) return;

        endExclusive = Math.min(targetOffset, this.totalBytesProduced);
        const length = Math.max(0, endExclusive - requestedStart);
        const totalLabel = this.eof ? String(this.totalBytesProduced) : '*';
        res.status(206);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${requestedStart}-${requestedStart + length - 1}/${totalLabel}`,
          'Content-Length': String(length),
          'Cache-Control': 'no-store',
        });
      } else if (isBoundedRange && range) {
        // Large bounded range: stream it chunked instead of buffering it all.
        // No Content-Length: if EOF arrives before range.end, the chunked
        // terminator ends the body cleanly.
        res.status(206);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${requestedStart}-${range.end}/*`,
          'Cache-Control': 'no-store',
        });
      } else if (requestedStart === 0) {
        // Continuous streaming response (200 OK for start=0, or 206 for start>0)
        res.status(200);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          'Transfer-Encoding': 'chunked',
        });
      } else {
        res.status(206);
        res.set({
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${requestedStart}-${Math.max(requestedStart, this.totalBytesProduced - 1)}/*`,
          'Cache-Control': 'no-store',
        });
      }

      while (!clientClosed && !this.destroyed && reader.cursor < endExclusive) {
        if (reader.cursor < this.totalBytesProduced) {
          const chunk = this.readSlice(
            reader.cursor,
            Math.min(256 * 1024, endExclusive - reader.cursor)
          );
          if (chunk.length > 0) {
            reader.cursor += chunk.length;
            const ok = res.write(chunk);
            this.maybeResumeUpstream();
            if (!ok && !clientClosed) {
              await this.waitForDrain(res);
            }
            continue;
          }
        }
        if (this.eof) break;
        await this.waitForData();
      }

      if (!clientClosed && !res.writableEnded) {
        finished = true;
        res.end();
        this.maybeResumeUpstream();
      }
    } finally {
      req.off('close', onClose);
      res.off('close', onClose);
      // Exactly-once reader accounting, regardless of how many 'close'
      // events fired or whether the response ended normally.
      this.readers.delete(reader);
      if (!finished && clientClosed && !isBoundedRange) {
        // Unbounded stream abandoned by the client: stop FFmpeg now.
        // Bounded chunked Ranges keep the session briefly for the next chunk.
        this.destroy('client disconnected from continuous stream');
      } else if (!this.destroyed) {
        this.maybeResumeUpstream();
        this.resetIdleTimer();
      }
    }
  }
}

export class RemuxSessionManager {
  private readonly sessions = new Map<string, RemuxSession>();
  // In-flight creations, registered synchronously so concurrent requests for
  // the same key share one session and distinct keys reserve their slot
  // before any probe await (no limit bypass, no orphan FFmpegs).
  private readonly pendingSessions = new Map<string, Promise<RemuxSession>>();
  private shuttingDown = false;

  constructor(private readonly config: AppConfig, private readonly logger: Logger) {}

  getActiveSessionCount(): number {
    return this.sessions.size + this.pendingSessions.size;
  }

  destroyAll(reason = 'shutdown'): void {
    this.shuttingDown = true;
    for (const session of [...this.sessions.values()]) {
      session.destroy(reason);
    }
  }

  /**
   * Returns the existing/pending session for the key, creates one while
   * reserving its slot synchronously, or null when the session limit is hit.
   */
  private getOrCreateSession(
    sessionKey: string,
    pair: StreamPairConfig,
    startSeconds: number
  ): Promise<RemuxSession | null> {
    const existing = this.sessions.get(sessionKey);
    if (existing) return Promise.resolve(existing);
    const pending = this.pendingSessions.get(sessionKey);
    if (pending) return pending;
    if (this.sessions.size + this.pendingSessions.size >= this.config.maxActiveSessions) {
      return Promise.resolve(null);
    }

    const creation = (async (): Promise<RemuxSession> => {
      // Same keyframe alignment as HLS: stream-copied video can only start at a
      // keyframe, so seek the audio there too instead of the nominal offset.
      // Run it alongside the audio probe/extraction to avoid extra latency.
      const originalAudio = pair.audioMode === 'original';
      const [audioTrack, localAudioPath, keyframe, autoSyncOffsetSeconds] = await Promise.all([
        originalAudio
          ? Promise.resolve(undefined)
          : selectAudioTrackInfo(pair.audioUrl, this.config, this.logger, pair.audioHeaders),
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
        originalAudio
          ? Promise.resolve(0)
          : resolveAutoSyncOffsetSeconds(pair, this.config, this.logger),
      ]);
      if (this.shuttingDown) {
        throw new Error('Remux session manager is shutting down');
      }
      let seekSeconds = startSeconds;
      if (startSeconds > 0 && keyframe >= 0 && startSeconds - keyframe <= 15) {
        seekSeconds = keyframe;
      }
      let session: RemuxSession;
      session = new RemuxSession(
        sessionKey,
        pair,
        startSeconds,
        seekSeconds,
        this.config,
        this.logger,
        audioTrack?.index,
        localAudioPath,
        audioTrack?.relativeStartSeconds,
        autoSyncOffsetSeconds,
        (key) => {
          if (this.sessions.get(key) === session) {
            this.sessions.delete(key);
          }
        }
      );
      this.sessions.set(sessionKey, session);
      return session;
    })();

    // Registered in the same synchronous tick as the limit check above, so
    // the slot is reserved before any other request handler can run.
    this.pendingSessions.set(sessionKey, creation);
    const clearPending = () => {
      if (this.pendingSessions.get(sessionKey) === creation) {
        this.pendingSessions.delete(sessionKey);
      }
    };
    creation.then(clearPending, clearPending);
    return creation;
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
    if (!session && this.pendingSessions.has(sessionKey)) {
      // Join the in-flight creation, then re-evaluate reuse/restart below.
      session = (await this.getOrCreateSession(sessionKey, pair, startSeconds)) ?? undefined;
    }
    // Reuse active session if it still holds byte 0 in its sliding window; otherwise restart cleanly
    if (session && (!range || range.start === 0) && !session.hasByteZero()) {
      session.destroy('restarting stream from byte 0');
      session = undefined;
    }

    if (!session) {
      session = (await this.getOrCreateSession(sessionKey, pair, startSeconds)) ?? undefined;
      if (!session) {
        res.status(429).json({ error: 'Too many active remux sessions' });
        return;
      }
    }

    await session.serveRequest(req, res, range, contentType);
  }
}
