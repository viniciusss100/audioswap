import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, stat, truncate, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { selectAudioTrackIndex } from './audioTrack.js';
import type { AppConfig } from './config.js';
import { buildInputNetworkArgs } from './ffmpeg.js';
import type { Logger } from './logger.js';
import { tryAcquireChildProcess } from './processLimit.js';
import { assertUrlAllowed, normalizeHttpUrl } from './ssrf.js';
import type { StreamPairConfig } from './types.js';

interface Extraction {
  path: string;
  ready: boolean;
  startedAt: number;
}

const extractions = new Map<string, Extraction>();
const failedUntil = new Map<string, number>();
const activeProcesses = new Set<ChildProcess>();
let activeExtractions = 0;
let sweepTimer: NodeJS.Timeout | null = null;
const EXTRACTION_TIMEOUT_MS = 10 * 60 * 1000;

function cacheKey(pair: StreamPairConfig, trackIndex: number): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        pair.audioUrl,
        pair.audioHeaders || {},
        trackIndex,
      ])
    )
    .digest('hex')
    .slice(0, 32);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.size > 0;
  } catch {
    return false;
  }
}

/**
 * Starts extraction synchronously reserving the slot and registering the
 * placeholder entry before any await, so concurrent callers for the same
 * audio share one extraction and the concurrency cap cannot be raced.
 * The output is hard-capped with `-fs` at the cache budget so a hostile or
 * endless upstream cannot fill the disk before the post-download check.
 */
function startExtraction(
  pair: StreamPairConfig,
  trackIndex: number,
  path: string,
  config: AppConfig,
  logger: Logger
): void {
  if (extractions.has(path)) return;
  if (activeExtractions >= config.maxAudioExtractions) return;
  const releaseSlot = tryAcquireChildProcess(config.maxChildProcesses);
  if (!releaseSlot) return;

  const entry: Extraction = { path, ready: false, startedAt: Date.now() };
  extractions.set(path, entry);
  activeExtractions += 1;

  const tmp = `${path}.part-${process.pid}-${randomBytes(6).toString('hex')}`;
  let settled = false;
  let child: ChildProcess | null = null;
  let timer: NodeJS.Timeout | null = null;

  const finalize = async (ok: boolean, detail?: string): Promise<void> => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    activeExtractions = Math.max(0, activeExtractions - 1);
    if (child) activeProcesses.delete(child);
    releaseSlot();
    if (!ok) {
      if (extractions.get(path) === entry) extractions.delete(path);
      await unlink(tmp).catch(() => undefined);
      failedUntil.set(path, Date.now() + 5 * 60 * 1000);
      if (detail) logger.warn('Audio extraction failed', { detail: detail.slice(-500) });
      return;
    }
    try {
      const info = await stat(tmp);
      // -fs is approximate (checked per packet); hard-truncate any overshoot
      // so the cache budget is never exceeded on disk.
      if (info.size > config.audioCacheMaxBytes) {
        await truncate(tmp, config.audioCacheMaxBytes);
      }
      if (info.size <= 0) {
        if (extractions.get(path) === entry) extractions.delete(path);
        await unlink(tmp).catch(() => undefined);
        failedUntil.set(path, Date.now() + 5 * 60 * 1000);
        logger.warn('Audio extraction discarded (empty)', { sizeBytes: info.size });
        return;
      }
      await rename(tmp, path);
      entry.ready = true;
      failedUntil.delete(path);
      logger.info('Audio extracted to local cache', { sizeBytes: info.size });
    } catch (err) {
      if (extractions.get(path) === entry) extractions.delete(path);
      await unlink(tmp).catch(() => undefined);
      failedUntil.set(path, Date.now() + 5 * 60 * 1000);
      logger.warn('Audio extraction finalize failed', { error: (err as Error).message });
    }
  };

  void (async () => {
    try {
      await mkdir(config.audioCacheDir, { recursive: true });
      const target = await assertUrlAllowed(pair.audioUrl, config);
      const args = [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        ...buildInputNetworkArgs(target.href, config, pair.audioHeaders),
        '-i', target.href,
        '-map', `0:${trackIndex}`,
        '-c:a', 'copy',
        '-vn', '-sn', '-dn',
        '-fs',
        String(
          config.audioCacheMaxBytes > 131_072
            ? config.audioCacheMaxBytes - 65_536
            : Math.max(1024, Math.floor(config.audioCacheMaxBytes / 2))
        ),
        '-f', 'matroska',
        tmp,
      ];
      child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      activeProcesses.add(child);
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-2000);
      });
      timer = setTimeout(() => child?.kill('SIGKILL'), EXTRACTION_TIMEOUT_MS);
      timer.unref();
      child.on('error', (err) => void finalize(false, err.message));
      child.on('close', (code) =>
        void finalize(code === 0, code === 0 ? undefined : stderr || `exit code ${code}`)
      );
    } catch (err) {
      void finalize(false, (err as Error).message);
    }
  })();
}

/**
 * Returns a ready local .mka path for the selected audio track. On a miss it
 * starts a background extraction and returns undefined immediately; the caller
 * keeps using the remote audio until the local file is ready.
 */
export async function getLocalAudioPath(
  pair: StreamPairConfig,
  config: AppConfig,
  logger: Logger
): Promise<string | undefined> {
  const trackIndex = await selectAudioTrackIndex(
    pair.audioUrl,
    config,
    logger,
    pair.audioHeaders
  );
  if (trackIndex === undefined) return undefined;

  const key = cacheKey(pair, trackIndex);
  const path = join(config.audioCacheDir, `${key}.mka`);

  const failedAt = failedUntil.get(path);
  if (failedAt && failedAt > Date.now()) return undefined;

  const entry = extractions.get(path);
  if (entry) return entry.ready ? path : undefined;

  if (await fileExists(path)) {
    extractions.set(path, { path, ready: true, startedAt: Date.now() });
    return path;
  }

  // Validate before reserving anything; a blocked URL must not spawn ffmpeg.
  try {
    await assertUrlAllowed(pair.audioUrl, config);
  } catch {
    return undefined;
  }
  startExtraction(pair, trackIndex, path, config, logger);
  return undefined;
}

export function killAllAudioExtractions(reason = 'shutdown'): void {
  for (const child of activeProcesses) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  activeProcesses.clear();
  extractions.clear();
  activeExtractions = 0;
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  void reason;
}

async function sweepAudioCache(config: AppConfig, logger: Logger): Promise<void> {
  try {
    await mkdir(config.audioCacheDir, { recursive: true });
    const names = await readdir(config.audioCacheDir);
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith('.mka') && !name.includes('.part-')) continue;
      const path = join(config.audioCacheDir, name);
      try {
        const info = await stat(path);
        files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    let total = files.reduce((sum, file) => sum + file.size, 0);
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      // Recent .part files may belong to an in-flight extraction: they count
      // toward the total but are only removed once stale.
      if (file.path.includes('.part-') && now - file.mtimeMs <= config.audioCacheTtlMs) continue;
      const expired = now - file.mtimeMs > config.audioCacheTtlMs;
      const overLimit = total > config.audioCacheMaxBytes;
      if (!expired && !overLimit) continue;
      await unlink(file.path).catch(() => undefined);
      total -= file.size;
      const entry = extractions.get(file.path);
      if (entry) extractions.delete(file.path);
    }
  } catch (err) {
    logger.debug('Audio cache sweep failed', { error: (err as Error).message });
  }
}

export function startAudioCacheSweeper(config: AppConfig, logger: Logger): void {
  void sweepAudioCache(config, logger);
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = setInterval(() => {
    void sweepAudioCache(config, logger);
  }, 30 * 60 * 1000);
  sweepTimer.unref();
}

/** Kills active extractions and deletes all cached .mka/.part files. */
export async function clearAudioCache(
  config: AppConfig,
  logger: Logger
): Promise<{ files: number; bytes: number }> {
  for (const child of activeProcesses) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  activeProcesses.clear();
  extractions.clear();
  failedUntil.clear();

  let files = 0;
  let bytes = 0;
  try {
    await mkdir(config.audioCacheDir, { recursive: true });
    const names = await readdir(config.audioCacheDir);
    for (const name of names) {
      if (!name.endsWith('.mka') && !name.includes('.part-')) continue;
      const path = join(config.audioCacheDir, name);
      try {
        const info = await stat(path);
        bytes += info.size;
        await unlink(path);
        files += 1;
      } catch {
        // ignore
      }
    }
  } catch (err) {
    logger.debug('Audio cache clear failed', { error: (err as Error).message });
  }
  logger.info('Audio cache cleared', { files, bytes });
  return { files, bytes };
}
