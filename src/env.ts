import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Minimal `.env` loader.
 *
 * Deliberately not a dependency: no interpolation, no multiline, no surprises.
 * It never overrides a variable that is already set, so real environment
 * variables (containers, CI, systemd) always win over the file.
 *
 * Imported first by the entry points, before anything reads
 * `process.env` at module scope (the logger does).
 */
export function loadEnvFile(file = process.env.ENV_FILE ?? '.env'): { loaded: number; file: string } {
  let raw: string;
  try {
    raw = readFileSync(resolve(file), 'utf8');
  } catch {
    return { loaded: 0, file };
  }

  let loaded = 0;
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;

    const key = match[1] as string;
    let value = (match[2] ?? '').trim();

    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, '\n');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      // Trailing "  # comment" is a comment, not part of the value.
      value = value.replace(/\s+#.*$/, '').trim();
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded++;
    }
  }

  return { loaded, file };
}

loadEnvFile();
