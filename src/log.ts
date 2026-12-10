type Level = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const env: Record<string, string | undefined> =
  typeof process !== 'undefined' && process.env ? (process.env as Record<string, string | undefined>) : {};

const configured = (env.LOG_LEVEL ?? 'info').toLowerCase() as Level;
const threshold = ORDER[configured] ?? ORDER.info;

/** JSON in containers (where logs are shipped), readable text in a terminal. */
const jsonMode =
  env.LOG_FORMAT === 'json' || (env.LOG_FORMAT !== 'pretty' && env.NODE_ENV === 'production');

export type Fields = Record<string, unknown>;

/** Bot tokens leak into error strings; never let one reach a log line. */
export function redact(input: string): string {
  return input
    .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot<redacted>')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, 'bot<redacted>')
    .replace(/TELEGRAM_BOT_TOKEN=\S+/g, 'TELEGRAM_BOT_TOKEN=<redacted>');
}

function serialise(err: unknown): Fields {
  if (!(err instanceof Error)) return { err: redact(String(err)) };
  return {
    err: redact(err.message),
    ...(err.stack ? { stack: redact(err.stack.split('\n').slice(0, 4).join('\n')) } : {}),
  };
}

function emit(level: Level, msg: string, fields: Fields): void {
  if (ORDER[level] < threshold) return;

  const safe: Fields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    safe[k] = typeof v === 'string' ? redact(v) : v;
  }

  // console.* is used on purpose so tests can silence output by replacing it.
  if (jsonMode) {
    console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...safe }));
    return;
  }

  const extra = Object.entries(safe)
    .filter(([k]) => k !== 'stack')
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' ');
  const time = new Date().toISOString().slice(11, 19);
  const line = `${time} ${level.toUpperCase().padEnd(5)} ${msg}${extra ? ` ${extra}` : ''}`;

  if (level === 'error') console.log(line);
  else console.log(line);

  if (safe.stack) console.log(String(safe.stack));
}

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields | unknown): void;
  child(fields: Fields): Logger;
}

function make(base: Fields): Logger {
  return {
    debug: (m, f) => emit('debug', m, { ...base, ...f }),
    info: (m, f) => emit('info', m, { ...base, ...f }),
    warn: (m, f) => emit('warn', m, { ...base, ...f }),
    error: (m, f) =>
      emit(
        'error',
        m,
        f instanceof Error || typeof f === 'string' ? { ...base, ...serialise(f) } : { ...base, ...(f as Fields) },
      ),
    child: (f) => make({ ...base, ...f }),
  };
}

export const log: Logger = make({});

export function setLogLevel(level: Level): void {
  // Only used by tests and the CLI --verbose flag.
  (threshold as number) = ORDER[level] ?? ORDER.info;
}
