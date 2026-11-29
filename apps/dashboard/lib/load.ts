import { LOAD_CHANNEL, LOAD_HISTORY_KEY, type LoadReportEvent } from 'shared-types';

import { parseLoadEvent } from './stream';

export interface LoadStore {
  publish(channel: string, message: string): Promise<void>;
  append(key: string, value: string, limit: number): Promise<void>;
  log(line: string): void;
}

export interface LoadStoreOptions {
  historyLimit: number;
}

export interface RedisLoadClient {
  publish(channel: string, message: string): Promise<unknown>;
  lpush(key: string, value: string): Promise<unknown>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
}

export function createLoadStore(client: RedisLoadClient): LoadStore {
  return {
    publish: async (channel, message) => {
      await client.publish(channel, message);
    },
    append: async (key, value, limit) => {
      await client.lpush(key, value);
      await client.ltrim(key, 0, Math.max(1, limit) - 1);
    },
    log: (line) => console.log(line),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toLoadReportEvent(body: unknown): LoadReportEvent | null {
  if (!isRecord(body)) return null;
  const summary = body['summary'];
  if (!isRecord(summary)) return null;
  const clock = summary['clock'];
  return parseLoadEvent({
    phase: body['phase'],
    label: summary['label'],
    target: summary['target'],
    startedAt: summary['startedAt'],
    requests: summary['requests'],
    ok: summary['ok'],
    errors: summary['errors'],
    errorRate: summary['errorRate'],
    requestsPerSecond: summary['requestsPerSecond'],
    bytesIn: summary['bytesIn'],
    bytesOut: summary['bytesOut'],
    clockOffsetMs: isRecord(clock) ? clock['offsetMs'] : undefined,
    latency: summary['latency'],
  });
}

export function formatLoadLogLine(event: LoadReportEvent): string {
  return (
    `collector: phase=${event.phase} label=${event.label} target=${event.target} ` +
    `requests=${event.requests} req/s=${event.requestsPerSecond.toFixed(1)} ` +
    `p50=${(event.latency.p50Us / 1000).toFixed(1)}ms ` +
    `p99=${(event.latency.p99Us / 1000).toFixed(1)}ms ` +
    `errors=${event.errorRate.toFixed(2)}%`
  );
}

export function formatLoadCard(event: LoadReportEvent): string[] {
  return [
    `${event.label} — ${event.phase}`,
    `${event.requestsPerSecond.toFixed(1)} req/s · ` +
      `p50 ${(event.latency.p50Us / 1000).toFixed(1)}ms · ` +
      `p99 ${(event.latency.p99Us / 1000).toFixed(1)}ms`,
    `${event.requests} requests · ${event.errorRate.toFixed(2)}% errors · ` +
      `${event.startedAt.slice(11, 19)}Z`,
  ];
}

export async function handleLoadReport(
  body: unknown,
  store: LoadStore,
  options: LoadStoreOptions,
): Promise<boolean> {
  const event = toLoadReportEvent(body);
  if (event === null) return false;
  const message = JSON.stringify(event);
  try {
    await store.publish(LOAD_CHANNEL, message);
    await store.append(LOAD_HISTORY_KEY, message, options.historyLimit);
    store.log(formatLoadLogLine(event));
    return true;
  } catch (err) {
    store.log(`collector store failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
