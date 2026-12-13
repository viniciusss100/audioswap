/**
 * Global child-process budget shared by managed ffmpeg, every ffprobe
 * (probe/audio-track/keyframes) and audio extraction, so a burst of HLS
 * segment requests cannot spawn unbounded processes. The cap comes from
 * MAX_CHILD_PROCESSES (defaults to MAX_FFMPEG_PROCESSES for compatibility).
 */

let active = 0;
const waiters: Array<{ resolve: (release: () => void) => void; timer: NodeJS.Timeout }> = [];

export function getActiveChildProcessCount(): number {
  return active;
}

function makeRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
    // Hand the slot to the oldest waiter, if any.
    while (waiters.length > 0) {
      const waiter = waiters.shift()!;
      clearTimeout(waiter.timer);
      active += 1;
      waiter.resolve(makeRelease());
      break;
    }
  };
}

/** Synchronous slot for spawn paths that cannot wait (managed ffmpeg). */
export function tryAcquireChildProcess(cap: number): (() => void) | null {
  if (active >= Math.max(1, cap)) return null;
  active += 1;
  return makeRelease();
}

/** Queued slot for probes; rejects when no slot frees up within timeoutMs. */
export function acquireChildProcess(cap: number, timeoutMs: number): Promise<() => void> {
  const immediate = tryAcquireChildProcess(cap);
  if (immediate) return Promise.resolve(immediate);
  return new Promise((resolve, reject) => {
    const entry = {
      resolve,
      timer: setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Limite global de processos filhos atingido (${cap}); tente novamente.`));
      }, Math.max(1, timeoutMs)),
    };
    // No unref(): the queued promise must keep the event loop alive until it
    // resolves or times out (Node 22 cancels pending tests otherwise).
    waiters.push(entry);
  });
}
