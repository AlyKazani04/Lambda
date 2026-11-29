import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_ANOMALY_THRESHOLDS } from 'shared-types';
import type { AnomalyEvent, ParsedPacket } from 'shared-types';

import { parsePacket } from './packet-parser.js';
import { AnomalyAnalyser } from './anomaly.js';

const ATTACKER = { ip: '203.0.113.9', port: 51_000 };
const TARGET = { ip: '10.0.0.2', port: 8_080 };

const SYN = 0x02;
const ACK = 0x10;
const RST = 0x04;

function pkt(spec: {
  src?: { ip: string; port: number };
  dst?: { ip: string; port: number };
  seq?: number;
  ack?: number;
  flags: number;
  timestamp?: number;
}): ParsedPacket {
  const src = spec.src ?? ATTACKER;
  const dst = spec.dst ?? TARGET;
  const tcp = Buffer.alloc(20);
  tcp.writeUInt16BE(src.port, 0);
  tcp.writeUInt16BE(dst.port, 2);
  tcp.writeUInt32BE((spec.seq ?? 1_000) >>> 0, 4);
  tcp.writeUInt32BE((spec.ack ?? 0) >>> 0, 8);
  tcp.writeUInt8(5 << 4, 12);
  tcp.writeUInt8(spec.flags, 13);

  const ip = Buffer.alloc(20);
  ip.writeUInt8(0x45, 0);
  ip.writeUInt16BE(40, 2);
  ip.writeUInt8(6, 9);
  src.ip.split('.').forEach((part, index) => ip.writeUInt8(Number(part), 12 + index));
  dst.ip.split('.').forEach((part, index) => ip.writeUInt8(Number(part), 16 + index));

  const eth = Buffer.alloc(14);
  eth.writeUInt16BE(0x0800, 12);
  const bytes = Buffer.concat([eth, ip, tcp]);
  const parsed = parsePacket({
    bytes,
    timestamp: spec.timestamp ?? 1_000,
    capturedLength: bytes.length,
    originalLength: bytes.length,
    linkType: 1,
  });
  assert.notEqual(parsed, null);
  return parsed!;
}

test('a port scan alerts with the probed ports and unanswered ratio', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: { ...DEFAULT_ANOMALY_THRESHOLDS, minDistinctPorts: 10 },
  });

  for (let port = 1_000; port < 1_012; port += 1) {
    analyser.observe(pkt({ seq: port, flags: SYN, dst: { ...TARGET, port }, timestamp: 1_000 }));
  }

  const scan = events.find((event) => event.kind === 'port-scan');
  assert.ok(scan);
  assert.equal(scan.source, ATTACKER.ip);
  assert.equal(scan.destination, TARGET.ip);
  assert.equal(scan.distinctPorts, 10);
  assert.equal(scan.unansweredRatio, 1);
  assert.deepEqual(scan.ports, [1_000, 1_001, 1_002, 1_003, 1_004, 1_005, 1_006, 1_007, 1_008, 1_009]);
});

test('a SYN flood alerts on high SYN rate with a low completion ratio', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 10,
      minDistinctPorts: 1_000,
    },
  });

  for (let index = 0; index < 60; index += 1) {
    analyser.observe(pkt({ seq: 2_000 + index, flags: SYN, timestamp: 1_000 }));
  }

  const flood = events.find((event) => event.kind === 'syn-flood');
  assert.ok(flood);
  assert.equal(flood.scope, 'source');
  assert.equal(flood.synCount, 50);
  assert.equal(flood.synRate, 10);
  assert.equal(flood.completionRatio, 0);
});

test('completed handshakes suppress a SYN flood alert under legitimate load', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 10,
      minDistinctPorts: 1_000,
    },
  });

  for (let index = 0; index < 60; index += 1) {
    const seq = 3_000 + index;
    const clientPort = 50_000 + index;
    analyser.observe(pkt({ seq, flags: SYN, timestamp: 1_000, src: { ...ATTACKER, port: clientPort } }));
    analyser.observe(pkt({
      seq: 9_000 + index,
      ack: (seq + 1) >>> 0,
      flags: SYN | ACK,
      timestamp: 1_000,
      src: TARGET,
      dst: { ...ATTACKER, port: clientPort },
    }));
    analyser.observe(pkt({
      seq: (seq + 1) >>> 0,
      ack: 9_001 + index,
      flags: ACK,
      timestamp: 1_000,
      src: { ...ATTACKER, port: clientPort },
    }));
  }

  assert.equal(events.filter((event) => event.kind === 'syn-flood').length, 0);
});

test('an RST flood alerts on resets sent on established connections', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minRstCount: 5,
      minRstRate: 1,
      minDistinctPorts: 1_000,
      minSynRate: 1_000,
    },
  });

  for (let index = 0; index < 6; index += 1) {
    const seq = 4_000 + index;
    const clientPort = 52_000 + index;
    const client = { ...ATTACKER, port: clientPort };
    analyser.observe(pkt({ seq, flags: SYN, timestamp: 1_000, src: client }));
    analyser.observe(pkt({
      seq: 8_000 + index,
      ack: (seq + 1) >>> 0,
      flags: SYN | ACK,
      timestamp: 1_000,
      src: TARGET,
      dst: client,
    }));
    analyser.observe(pkt({
      seq: (seq + 1) >>> 0,
      ack: 8_001 + index,
      flags: ACK,
      timestamp: 1_000,
      src: client,
    }));
    analyser.observe(pkt({ seq: (seq + 2) >>> 0, flags: RST, timestamp: 1_000, src: client }));
  }

  const flood = events.find((event) => event.kind === 'rst-flood');
  assert.ok(flood);
  assert.equal(flood.scope, 'source');
  assert.equal(flood.establishedRsts, 5);
  assert.equal(flood.rstCount, 5);
  assert.equal(flood.rstRate, 1);
});

test('distributed SYN sources trigger the aggregate rate detector', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 10_000,
      minAggregateSynRate: 10,
      minDistinctPorts: 1_000,
    },
  });

  for (let index = 0; index < 60; index += 1) {
    analyser.observe(pkt({
      seq: 5_000 + index,
      flags: SYN,
      timestamp: 1_000,
      src: { ip: `198.51.100.${index + 1}`, port: 51_000 },
    }));
  }

  const flood = events.find((event) => event.kind === 'syn-flood' && event.scope === 'aggregate');
  assert.ok(flood);
  assert.equal(flood.synCount, 50);
  assert.equal(flood.synRate, 10);
  assert.equal(flood.source, '*');
});

test('retransmitted SYNs do not inflate the SYN counter', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 2,
      minDistinctPorts: 1_000,
    },
  });

  for (let index = 0; index < 10; index += 1) {
    analyser.observe(pkt({ seq: 6_000, flags: SYN, timestamp: 1_000 }));
  }

  assert.equal(analyser.snapshot().syns, 1);
  assert.equal(events.filter((event) => event.kind === 'syn-flood').length, 0);
});

test('per-source state and sliding-window counters stay bounded', () => {
  const analyser = new AnomalyAnalyser({ maxSources: 3 });
  for (let index = 0; index < 10; index += 1) {
    analyser.observe(pkt({
      seq: 7_000 + index,
      flags: SYN,
      timestamp: 1_000,
      src: { ip: `192.0.2.${index + 1}`, port: 51_000 },
    }));
  }
  assert.equal(analyser.size, 3);

  const single = new AnomalyAnalyser();
  single.observe(pkt({ seq: 8_000, flags: SYN, timestamp: 1_000 }));
  single.observe(pkt({ seq: 8_001, flags: SYN, timestamp: 20_000 }));
  assert.equal(single.snapshot().syns, 1);
});

test('RSTs on connections that never completed do not alert', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minRstCount: 1,
      minRstRate: 0.1,
    },
  });

  for (let index = 0; index < 5; index += 1) {
    analyser.observe(pkt({ seq: 9_000 + index, flags: RST, timestamp: 1_000 }));
  }

  assert.equal(events.filter((event) => event.kind === 'rst-flood').length, 0);
});

test('legitimate load at the measured peak produces no alerts', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({ publish: (event) => events.push(event) });

  for (let index = 0; index < 6_000; index += 1) {
    const seq = 10_000 + index * 3;
    const port = 51_000 + (index % 20_000);
    const client = { ...ATTACKER, port };
    const timestamp = 1_000 + Math.floor(index / 1_200);
    analyser.observe(pkt({ seq, flags: SYN, timestamp, src: client }));
    analyser.observe(pkt({
      seq: 500_000 + index,
      ack: (seq + 1) >>> 0,
      flags: SYN | ACK,
      timestamp,
      src: TARGET,
      dst: client,
    }));
    analyser.observe(pkt({
      seq: (seq + 1) >>> 0,
      ack: 500_001 + index,
      flags: ACK,
      timestamp,
      src: client,
    }));
  }

  assert.deepEqual(events, []);
});

test('concurrent SYNs sharing a client sequence number complete independently', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    cooldownMs: 0,
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 0.4,
      maxCompletionRatio: 1,
      minAggregateSynRate: 100_000,
      minDistinctPorts: 1_000,
    },
  });

  for (const port of [51_000, 51_001]) {
    analyser.observe(pkt({ seq: 1_000, flags: SYN, timestamp: 1_000, src: { ...ATTACKER, port } }));
  }
  for (const [index, port] of [51_000, 51_001].entries()) {
    const client = { ...ATTACKER, port };
    analyser.observe(pkt({
      seq: 9_000 + index,
      ack: 1_001,
      flags: SYN | ACK,
      timestamp: 1_000,
      src: TARGET,
      dst: client,
    }));
    analyser.observe(pkt({
      seq: 1_001,
      ack: 9_001 + index,
      flags: ACK,
      timestamp: 1_000,
      src: client,
    }));
  }

  const last = events.filter((event) => event.kind === 'syn-flood' && event.scope === 'source').at(-1);
  assert.ok(last);
  assert.equal(last.completionRatio, 1);
  assert.equal(last.unansweredCount, 0);
});

test('connections sharing a server ISN complete independently', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    cooldownMs: 0,
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 0.4,
      maxCompletionRatio: 1,
      minAggregateSynRate: 100_000,
      minDistinctPorts: 1_000,
    },
  });

  for (const [index, port] of [51_000, 51_001].entries()) {
    const client = { ...ATTACKER, port };
    const seq = 2_000 + index;
    analyser.observe(pkt({ seq, flags: SYN, timestamp: 1_000, src: client }));
    analyser.observe(pkt({
      seq: 9_000,
      ack: (seq + 1) >>> 0,
      flags: SYN | ACK,
      timestamp: 1_000,
      src: TARGET,
      dst: client,
    }));
    analyser.observe(pkt({
      seq: (seq + 1) >>> 0,
      ack: 9_001,
      flags: ACK,
      timestamp: 1_000,
      src: client,
    }));
  }

  const last = events.filter((event) => event.kind === 'syn-flood' && event.scope === 'source').at(-1);
  assert.ok(last);
  assert.equal(last.completionRatio, 1);
  assert.equal(last.unansweredCount, 0);
});

test('SYN tracking is bounded by count under a high-rate flood', () => {
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => events.push(event),
    maxTrackedSyns: 100,
    cooldownMs: 0,
    thresholds: {
      ...DEFAULT_ANOMALY_THRESHOLDS,
      minSynRate: 100,
      maxCompletionRatio: 1,
      minAggregateSynRate: 100_000,
      minDistinctPorts: 1_000,
    },
  });
  for (let index = 0; index < 1_000; index += 1) {
    analyser.observe(pkt({ seq: 20_000 + index, flags: SYN, timestamp: 1_000 }));
  }

  assert.equal(analyser.snapshot().syns, 100);
  const last = events.filter((event) => event.kind === 'syn-flood' && event.scope === 'source').at(-1);
  assert.ok(last);
  assert.equal(last.synCount, 1_000);
  assert.equal(last.synRate, 200);
});
