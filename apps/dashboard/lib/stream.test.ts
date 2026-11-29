// Unit tests for defensive parsing of WebSocket payloads. A proxy running a
// different version must degrade to a skipped row, never a runtime crash.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseAnomalyEvent, parseFrameEvent, parseLoadEvent, parseReassemblyEvent, parseRetransmitEvent, parseRttEvent, parseSlowlorisEvent, parseSniRouteEvent, parseTcpEvent } from './stream.js';

const frame = {
  traceId: 'abc',
  hop: 'client→proxy',
  method: 'GET',
  path: '/',
  status: 200,
  requestBytes: 12,
  responseBytes: 34,
  durationMs: 1.5,
  internalMs: 0.4,
  timestamp: 1_700_000_000_000,
};

const tcp = {
  timestamp: 1_700_000_000_000,
  src: '192.168.1.10',
  dst: '192.168.1.20',
  srcPort: 51_000,
  dstPort: 8080,
  flags: 'SYN',
  seq: 100,
  ack: 0,
  window: 64_240,
};

test('accepts well-formed frames and TCP events', () => {
  assert.deepEqual(parseFrameEvent(frame), {
    ...frame,
    group: undefined,
    upstream: undefined,
    tlsMode: undefined,
    sni: undefined,
    headers: undefined,
  });
  assert.deepEqual(parseTcpEvent(tcp), { ...tcp, options: undefined });
});

test('rejects null, primitives and malformed shapes without throwing', () => {
  assert.equal(parseFrameEvent(null), null);
  assert.equal(parseTcpEvent('SYN'), null);
  assert.equal(parseFrameEvent({ ...frame, durationMs: undefined }), null);
  assert.equal(parseFrameEvent({ ...frame, traceId: 42 }), null);
  assert.equal(parseTcpEvent({ ...tcp, window: 'large' }), null);
  assert.equal(parseTcpEvent({ ...tcp, src: null }), null);
});

test('preserves TLS mode, SNI and decrypted headers on a frame', () => {
  const tlsFrame = {
    ...frame,
    tlsMode: 'decrypt',
    sni: 'secure.example',
    headers: { host: 'secure.example', authorization: '[REDACTED]' },
  };
  assert.deepEqual(parseFrameEvent(tlsFrame), {
    ...tlsFrame,
    group: undefined,
    upstream: undefined,
  });
  assert.equal(parseFrameEvent({ ...frame, tlsMode: 'bogus' })?.tlsMode, undefined);
  assert.equal(parseFrameEvent({ ...frame, headers: { host: 42 } })?.headers?.['host'], undefined);
});

const sniRoute = {
  host: 'tunnel.example',
  mode: 'passthrough',
  upstream: '127.0.0.1:8444',
  requestBytes: 312,
  timestamp: 1_700_000_000_000,
};

test('accepts SNI route events and rejects malformed ones', () => {
  assert.deepEqual(parseSniRouteEvent(sniRoute), sniRoute);
  assert.equal(parseSniRouteEvent(null), null);
  assert.equal(parseSniRouteEvent({ ...sniRoute, mode: 'decrypt' })?.mode, 'decrypt');
  assert.equal(parseSniRouteEvent({ ...sniRoute, mode: 'bogus' }), null);
  assert.equal(parseSniRouteEvent({ ...sniRoute, requestBytes: '312' }), null);
  assert.equal(parseSniRouteEvent({ ...sniRoute, upstream: undefined }), null);
});

const rtt = {
  kind: 'sample',
  connectionId: '10.0.0.1:51000|10.0.0.2:8080',
  client: '10.0.0.1:51000',
  server: '10.0.0.2:8080',
  timestamp: 1_700_000_000_000,
  sample: { timestamp: 1_700_000_000_000, rttMs: 20, method: 'timestamp', from: '10.0.0.1:51000' },
  srttMs: 20,
  rttvarMs: 10,
  baseRtoMs: 60,
  rtoMs: 1_000,
  backedOff: false,
};

test('accepts well-formed RTT events and rejects malformed ones', () => {
  assert.deepEqual(parseRttEvent(rtt), rtt);
  assert.equal(parseRttEvent(null), null);
  assert.equal(parseRttEvent({ ...rtt, rtoMs: undefined }), null);
  assert.equal(parseRttEvent({ ...rtt, kind: 'bogus' }), null);
  assert.deepEqual(parseRttEvent({ ...rtt, srttMs: null, rttvarMs: null, baseRtoMs: null }), {
    ...rtt,
    srttMs: null,
    rttvarMs: null,
    baseRtoMs: null,
  });
});

const retransmit = {
  kind: 'partial',
  cause: 'fast',
  connectionId: '10.0.0.1:51000|10.0.0.2:8080',
  client: '10.0.0.1:51000',
  server: '10.0.0.2:8080',
  from: '10.0.0.1:51000',
  timestamp: 1_700_000_000_000,
  seq: 1_100,
  length: 100,
  overlapBytes: 50,
  delayMs: 13,
  observedRtoMs: null,
  dupAcks: 3,
  rate: 0.1,
  globalRate: 0.05,
  truncated: false,
};

test('accepts well-formed retransmit events and rejects malformed ones', () => {
  assert.deepEqual(parseRetransmitEvent(retransmit), retransmit);
  assert.equal(parseRetransmitEvent(null), null);
  assert.equal(parseRetransmitEvent({ ...retransmit, observedRtoMs: undefined }), null);
  assert.equal(parseRetransmitEvent({ ...retransmit, cause: 'weird' }), null);
  const timeout = { ...retransmit, kind: 'full', cause: 'timeout', observedRtoMs: 240 };
  assert.deepEqual(parseRetransmitEvent(timeout), timeout);
});

const slowloris = {
  phase: 'headers',
  reason: 'headers_idle',
  client: '127.0.0.1:4321',
  elapsedMs: 15_000,
  bytesReceived: 12,
  timestamp: 1_700_000_000_000,
};

test('accepts slowloris events and rejects an unknown phase', () => {
  assert.deepEqual(parseSlowlorisEvent(slowloris), {
    ...slowloris,
    traceId: undefined,
    path: undefined,
  });
  assert.deepEqual(parseSlowlorisEvent({ ...slowloris, traceId: 'trace-1', path: '/api/slow' }), {
    ...slowloris,
    traceId: 'trace-1',
    path: '/api/slow',
  });
  assert.equal(parseSlowlorisEvent({ ...slowloris, phase: 'bogus' }), null);
  assert.equal(parseSlowlorisEvent({ ...slowloris, elapsedMs: '15' }), null);
});

const anomaly = {
  kind: 'port-scan',
  scope: 'source',
  source: '10.0.0.1:51000',
  destination: '10.0.0.2',
  timestamp: 1_700_000_000_000,
  windowMs: 5_000,
  synCount: 64,
  synRate: 12_800,
  completedCount: 2,
  unansweredCount: 62,
  unansweredRatio: 0.97,
  completionRatio: 0.03,
  distinctPorts: 32,
  ports: [22, 80, 443],
  rstCount: 4,
  rstRate: 0.8,
  establishedRsts: 1,
};

test('accepts well-formed anomaly events and rejects malformed ones', () => {
  assert.deepEqual(parseAnomalyEvent(anomaly), anomaly);
  assert.equal(parseAnomalyEvent(null), null);
  assert.equal(parseAnomalyEvent({ ...anomaly, kind: 'bogus' }), null);
  assert.equal(parseAnomalyEvent({ ...anomaly, scope: 'global' }), null);
  assert.equal(parseAnomalyEvent({ ...anomaly, synRate: undefined }), null);
  assert.equal(parseAnomalyEvent({ ...anomaly, ports: [22, '443'] }), null);
  assert.equal(parseAnomalyEvent({ ...anomaly, ports: '22,443' }), null);
  const aggregate = { ...anomaly, kind: 'syn-flood', scope: 'aggregate', rstCount: 0 };
  assert.deepEqual(parseAnomalyEvent(aggregate), aggregate);
});

const reassembly = {
  connectionId: '10.0.0.2:8080|10.0.0.1:51000',
  from: '10.0.0.1:51000',
  kind: 'gap-opened',
  timestamp: 1_700_000_000_000,
  seq: 1_000,
  end: 1_010,
  bytes: 10,
};

test('accepts well-formed reassembly events and rejects malformed ones', () => {
  assert.deepEqual(parseReassemblyEvent(reassembly), {
    ...reassembly,
    traceId: undefined,
    path: undefined,
  });
  assert.deepEqual(parseReassemblyEvent({ ...reassembly, traceId: 'trace-1', path: '/api/small' }), {
    ...reassembly,
    traceId: 'trace-1',
    path: '/api/small',
  });
  assert.equal(parseReassemblyEvent(null), null);
  assert.equal(parseReassemblyEvent({ ...reassembly, kind: 'bogus' }), null);
  assert.equal(parseReassemblyEvent({ ...reassembly, seq: '1000' }), null);
  assert.equal(parseReassemblyEvent({ ...reassembly, bytes: undefined }), null);
});

const loadReport = {
  phase: 'final',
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
  clockOffsetMs: 0.5,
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

test('accepts well-formed load reports and rejects malformed ones', () => {
  assert.deepEqual(parseLoadEvent(loadReport), loadReport);
  assert.deepEqual(parseLoadEvent({ ...loadReport, phase: 'progress' }), {
    ...loadReport,
    phase: 'progress',
  });
  assert.equal(parseLoadEvent(null), null);
  assert.equal(parseLoadEvent({ ...loadReport, phase: 'bogus' }), null);
  assert.equal(parseLoadEvent({ ...loadReport, label: 42 }), null);
  assert.equal(parseLoadEvent({ ...loadReport, clockOffsetMs: undefined }), null);
  assert.equal(parseLoadEvent({ ...loadReport, latency: { ...loadReport.latency, p99Us: '295000' } }), null);
  assert.equal(parseLoadEvent({ ...loadReport, latency: undefined }), null);
});
