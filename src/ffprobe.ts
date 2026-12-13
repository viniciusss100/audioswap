import { spawn } from 'node:child_process';
import type { AppConfig } from './config.js';
import { acquireChildProcess } from './processLimit.js';

export interface FfprobeRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

/**
 * Runs ffprobe under the global child-process budget with hard caps on
 * stdout/stderr (kills the child when exceeded) and a wall-clock timeout.
 */
export async function runFfprobe(
  args: string[],
  config: AppConfig,
  timeoutMs: number = config.upstreamTimeoutMs
): Promise<FfprobeRunResult> {
  const release = await acquireChildProcess(config.maxChildProcesses, timeoutMs + 2000);
  try {
    return await new Promise<FfprobeRunResult>((resolve, reject) => {
      const child = spawn(config.ffprobePath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderr = '';
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(() => reject(new Error(`ffprobe timeout after ${timeoutMs}ms`)));
      }, timeoutMs + 2000);
      timer.unref();

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          child.kill('SIGKILL');
          finish(() =>
            reject(new Error(`ffprobe output exceeded ${MAX_STDOUT_BYTES} bytes`))
          );
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) {
          stderr = (stderr + chunk.toString('utf8')).slice(0, MAX_STDERR_BYTES);
        }
      });
      child.on('error', (err) => finish(() => reject(err)));
      child.on('close', (code) =>
        finish(() =>
          resolve({
            code,
            stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
            stderr,
          })
        )
      );
    });
  } finally {
    release();
  }
}
