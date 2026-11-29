import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LOAD_CHANNEL, LOAD_HISTORY_KEY } from 'shared-types';

import { createLoadStore, formatLoadCard, formatLoadLogLine, handleLoadReport, toLoadReportEvent } from './load.js';

const summary = {
  label: 'demo-load',
  target: 'http://127.0.0.1:8080',
  startedAt: '2026-11-29T10:17:00.000Z',
  requests: 437,
  ok: 432,
  errors: 5,
  errorRate: 1.14,
  requestsPerSecond: 218.5,
  bytesIn: 12_724_019,
  bytesOut: 113_680,
  clock: { offsetMs: 0.5 },
  latency: {
    count: 437,
    minUs: 5_050,
    meanUs: 66_690,
    p50Us: 27_000,
    p90Us: 265_000,
    p99Us: 295_000,
    maxUs: 470_000,
  },
};

const body = { phase: 'final', summary };

function fakeStore() {
  const calls: string[] = [];
  return {
    calls,
    store: {
      publish: async (channel: string, message: string) => {
        calls.push(`publish:${channel}:${message}`);
      },
      append: async (key: string, value: string, limit: number) => {
        calls.push(`append:${key}:${String(limit)}:${value}`);
      },
      log: (line: string) => {
        calls.push(`log:${line}`);
      },
    },
  };
}

test('maps a stress-test report into a flat load event', () => {
  const event = toLoadReportEvent(body);
  assert.notEqual(event, null);
  assert.equal(event?.phase, 'final');
  assert.equal(event?.label, 'demo-load');
  assert.equal(event?.clockOffsetMs, 0.5);
  assert.equal(event?.latency.p99Us, 295_000);
});

test('rejects a report with no summary', () => {
  assert.equal(toLoadReportEvent({ phase: 'final' }), null);
  assert.equal(toLoadReportEvent({ phase: 'bogus', summary }), null);
});

test('formats one container log line with the headline run numbers', () => {
  const event = toLoadReportEvent(body);
  assert.notEqual(event, null);
  assert.equal(
    formatLoadLogLine(event!),
    'collector: phase=final label=demo-load target=http://127.0.0.1:8080 requests=437 req/s=218.5 p50=27.0ms p99=295.0ms errors=1.14%',
  );
});

test('formats the three Overview card lines', () => {
  const event = toLoadReportEvent(body);
  assert.notEqual(event, null);
  assert.deepEqual(formatLoadCard(event!), [
    'demo-load — final',
    '218.5 req/s · p50 27.0ms · p99 295.0ms',
    '437 requests · 1.14% errors · 10:17:00Z',
  ]);
});

test('publishes, appends to bounded history, and logs the report', async () => {
  const { calls, store } = fakeStore();
  const ok = await handleLoadReport(body, store, { historyLimit: 7 });
  assert.equal(ok, true);
  assert.equal(calls.length, 3);
  assert.ok(calls[0]?.startsWith(`publish:${LOAD_CHANNEL}:`));
  assert.ok(calls[1]?.startsWith(`append:${LOAD_HISTORY_KEY}:7:`));
  assert.ok(calls[2]?.startsWith('log:collector: phase=final label=demo-load'));
});

test('does not touch the store for an invalid report', async () => {
  const { calls, store } = fakeStore();
  assert.equal(await handleLoadReport({ phase: 'final' }, store, { historyLimit: 7 }), false);
  assert.deepEqual(calls, []);
});

test('logs a store failure and reports it to the caller', async () => {
  const { calls, store } = fakeStore();
  store.publish = async () => {
    throw new Error('redis down');
  };
  assert.equal(await handleLoadReport(body, store, { historyLimit: 7 }), false);
  assert.deepEqual(calls, ['log:collector store failed: redis down']);
});

test('Redis adapter publishes once and trims history to the configured cap', async () => {
  const calls: string[] = [];
  const client = {
    publish: async (channel: string, message: string) => {
      calls.push(`publish:${channel}:${message}`);
      return 1;
    },
    lpush: async (key: string, value: string) => {
      calls.push(`lpush:${key}:${value}`);
      return 1;
    },
    ltrim: async (key: string, start: number, stop: number) => {
      calls.push(`ltrim:${key}:${start}:${stop}`);
      return 'OK';
    },
  };
  const store = createLoadStore(client);
  await store.publish(LOAD_CHANNEL, 'payload');
  await store.append(LOAD_HISTORY_KEY, 'payload', 7);
  assert.deepEqual(calls, [
    'publish:load:payload',
    'lpush:load:payload',
    'ltrim:load:0:6',
  ]);
});
