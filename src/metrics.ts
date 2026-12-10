import { VERSION } from './version.js';

type Labels = Record<string, string>;

/**
 * Minimal Prometheus exporter. Counters and gauges reset when the process
 * restarts, which is normal for this class of metric; anything that must
 * survive a restart already lives in the state file.
 */
class Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();
  private observations = new Map<string, { sum: number; count: number }>();
  private startedAt = Date.now();

  inc(name: string, labels: Labels = {}, by = 1): void {
    const key = `${name}|${labelString(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + by);
  }

  set(name: string, labels: Labels, value: number): void {
    this.gauges.set(`${name}|${labelString(labels)}`, value);
  }

  observe(name: string, labels: Labels, value: number): void {
    const key = `${name}|${labelString(labels)}`;
    const o = this.observations.get(key) ?? { sum: 0, count: 0 };
    o.sum += value;
    o.count += 1;
    this.observations.set(key, o);
  }

  render(): string {
    const lines: string[] = [];
    const emit = (kind: 'counter' | 'gauge' | 'summary', key: string, value: string) => {
      const [name, labels] = key.split('|');
      const safe = sanitise(name ?? 'unnamed');
      const labelPart = labels ? `{${labels}}` : '';
      lines.push(`# TYPE ${safe} ${kind}`);
      lines.push(`${safe}${labelPart} ${value}`);
    };

    emit('gauge', 'jobalerts_uptime_seconds|', String(Math.round((Date.now() - this.startedAt) / 1000)));
    emit('gauge', `jobalerts_build_info|version="${VERSION}"`, '1');

    for (const [key, n] of this.counters) emit('counter', key, String(n));
    for (const [key, n] of this.gauges) emit('gauge', key, String(n));
    for (const [key, o] of this.observations) {
      const [name, labels] = key.split('|');
      const base = sanitise(name ?? 'unnamed');
      const withLabel = (extra: string) => (labels ? `{${labels},${extra}}` : `{${extra}}`);
      lines.push(`# TYPE ${base} summary`);
      lines.push(`${base}_sum${withLabel('')} ${o.sum}`);
      lines.push(`${base}_count${withLabel('')} ${o.count}`);
    }

    return `${lines.join('\n')}\n`;
  }

  snapshot(): { counters: number; gauges: number } {
    return { counters: this.counters.size, gauges: this.gauges.size };
  }
}

function labelString(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${sanitise(k)}="${escapeLabel(labels[k] ?? '')}"`)
    .join(',');
}

function sanitise(name: string): string {
  return name.replace(/[^a-zA-Z0-9_:]/g, '_');
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export const metrics = new Metrics();
