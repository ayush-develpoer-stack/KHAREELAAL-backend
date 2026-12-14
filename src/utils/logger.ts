/* Minimal structured logger. Swap for pino/winston later without touching call sites. */
type Level = 'debug' | 'info' | 'warn' | 'error';

function write(level: Level, message: string, meta?: unknown) {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
  const extra = meta instanceof Error ? meta.stack || meta.message : meta;
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  if (extra !== undefined) out(line, extra);
  else out(line);
}

export const logger = {
  debug: (m: string, meta?: unknown) => {
    if (process.env.NODE_ENV !== 'production') write('debug', m, meta);
  },
  info: (m: string, meta?: unknown) => write('info', m, meta),
  warn: (m: string, meta?: unknown) => write('warn', m, meta),
  error: (m: string, meta?: unknown) => write('error', m, meta),
};
