import { createHash } from 'node:crypto';
import type { LogLevel } from './config.js';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function redactString(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]');
}

function redactValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (key === 'sessionKey') {
    return `session:${createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
  }
  return redactString(value);
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(context: Record<string, unknown>): Logger;
}

export function createLogger(minLevel: LogLevel = 'info', baseContext: Record<string, unknown> = {}): Logger {
  const minWeight = LEVEL_WEIGHT[minLevel];

  function emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < minWeight) return;
    const context: Record<string, unknown> = { ...baseContext, ...(meta || {}) };
    for (const [key, value] of Object.entries(context)) {
      context[key] = redactValue(key, value);
    }
    const payload = {
      ts: new Date().toISOString(),
      level,
      msg: redactString(message),
      ...context,
    };
    const line = JSON.stringify(payload);
    if (level === 'error' || level === 'warn') {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  return {
    debug: (message, meta) => emit('debug', message, meta),
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
    child: (context) => createLogger(minLevel, { ...baseContext, ...context }),
  };
}
