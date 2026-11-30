import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { selectAudioTrackIndex } from './audioTrack.js';
import type { AppConfig } from './config.js';
import { buildInputNetworkArgs } from './ffmpeg.js';
import type { Logger } from './logger.js';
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

async function startExtraction(
  pair: StreamPairConfig,
  trackIndex: number,
  path: string,
  config: AppConfig,
  logger: Logger
): Promise<string | undefined> {
  if (activeExtractions >= config.maxAudioExtractions) return undefined;
  await mkdir(config.audioCacheDir, { recursive: true });

  const tmp = `${path}.part-${process.pid}-${Date.now()}`;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...buildInputNetworkArgs(pair.audioUrl, config, pair.audioHeaders),
    '-i', pair.audioUrl,
    '-map', `0:${trackIndex}`,
    '-c:a', 'copy',
    '-vn', '-sn', '-dn',
    '-f', 'matroska',
    tmp,
  ];

  activeExtractions += 1;
  const child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  activeProcesses.add(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000);
  });

  const timer = setTimeout(() => {
    child.kill('SIGKILL');
  }, EXTRACTION_TIMEOUT_MS);
  timer.unref();

  const entry: Extraction = { path, ready: false, startedAt: Date.now() };
  extractions.set(path, entry);

  child.on('error', async (err) => {
    clearTimeout(timer);
    activeExtractions -= 1;
    activeProcesses.delete(child);
    extractions.delete(path);
    await unlink(tmp).catch(() => undefined);
    failedUntil.set(path, Date.now() + 5 * 60 * 1000);
    logger.warn('Audio extraction spawn failed', { error: err.message });
  });

  child.on('close', async (code) => {
    clearTimeout(timer);
    activeExtractions -= 1;
    activeProcesses.delete(child);

    if (code !== 0) {
      extractions.delete(path);
      await unlink(tmp).catch(() => undefined);
      failedUntil.set(path, Date.now() + 5 * 60 * 1000);
      logger.warn('Audio extraction failed', { code, detail: stderr.slice(-500) });
      return;
    }

    try {
      const info = await stat(tmp);
      if (info.size <= 0 || info.size > config.audioCacheMaxBytes) {
        await unlink(tmp).catch(() => undefined);
        extractions.delete(path);
        failedUntil.set(path, Date.now() + 5 * 60 * 1000);
        logger.warn('Audio extraction discarded (empty/oversized)', { sizeBytes: info.size });
        return;
      }
      await rename(tmp, path);
      entry.ready = true;
      failedUntil.delete(path);
      logger.info('Audio extracted to local cache', { sizeBytes: info.size });
    } catch (err) {
      extractions.delete(path);
      await unlink(tmp).catch(() => undefined);
      failedUntil.set(path, Date.now() + 5 * 60 * 1000);
      logger.warn('Audio extraction finalize failed', { error: (err as Error).message });
    }
  });

  return undefined;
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

  return startExtraction(pair, trackIndex, path, config, logger);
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
        if (name.includes('.part-') && Date.now() - info.mtimeMs <= config.audioCacheTtlMs) continue;
        files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        // ignore
      }
    }

    const now = Date.now();
    let total = files.reduce((sum, file) => sum + file.size, 0);
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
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
