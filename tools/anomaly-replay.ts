#!/usr/bin/env -S node --import tsx
// B10 replay: feed a capture through the anomaly analyser without capture
// privileges. With REDIS_URL set, publish events to the dashboard channel.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parsePacket } from '../apps/proxy/src/l4/packet-parser.js';
import { createFrameBus } from '../apps/proxy/src/bus/redis.js';
import { AnomalyAnalyser } from '../apps/proxy/src/l4/anomaly.js';
import type { AnomalyEvent } from '../packages/shared-types/src/anomaly.js';
import { createEventSink } from './event-sink.js';
import { discoverRedis } from './discover-redis.js';

export interface PcapPacket {
  bytes: Buffer;
  timestamp: number;
  capturedLength: number;
  originalLength: number;
  linkType: number;
}

export interface ReplayOptions {
  path: string;
  publish?: (event: AnomalyEvent) => void;
  log?: (line: string) => void;
}

export interface ReplayResult {
  parsed: number;
  skipped: number;
  events: AnomalyEvent[];
  snapshot: { sources: number; syns: number };
}

export function parsePcap(buffer: Buffer, path: string): PcapPacket[] {
  if (buffer.length < 24) throw new Error(`${path}: too short to be a pcap file`);
  const rawMagic = buffer.readUInt32LE(0);
  const isLittleEndian = rawMagic === 0xa1b2c3d4 || rawMagic === 0xa1b23c4d;
  const isNanosecond = rawMagic === 0xa1b23c4d || rawMagic === 0x4d3cb2a1;
  if (!isLittleEndian && rawMagic !== 0xd4c3b2a1 && rawMagic !== 0x4d3cb2a1) {
    throw new Error(`${path}: not a pcap file`);
  }
  const readU32 = (offset: number): number =>
    isLittleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
  const unitsPerSecond = isNanosecond ? 1_000_000_000 : 1_000_000;
  const linkType = readU32(20);

  const packets: PcapPacket[] = [];
  let offset = 24;
  while (offset + 16 <= buffer.length) {
    const tsSec = readU32(offset);
    const tsFrac = readU32(offset + 4);
    const inclLen = readU32(offset + 8);
    const origLen = readU32(offset + 12);
    offset += 16;
    if (offset + inclLen > buffer.length) throw new Error(`${path}: truncated packet`);
    const bytes = buffer.subarray(offset, offset + inclLen);
    offset += inclLen;
    const timeEpoch = tsSec + tsFrac / unitsPerSecond;
    packets.push({
      bytes,
      timestamp: Math.floor(timeEpoch * 1_000),
      capturedLength: inclLen,
      originalLength: origLen,
      linkType,
    });
  }
  return packets;
}

export function formatEvent(event: AnomalyEvent): string {
  return (
    `${event.kind} ${event.scope} ${event.source}->${event.destination} ` +
    `t=${event.timestamp} windowMs=${event.windowMs} ` +
    `synCount=${event.synCount} synRate=${event.synRate.toFixed(1)}/s ` +
    `completed=${event.completedCount} unanswered=${event.unansweredCount} ` +
    `unansweredRatio=${(event.unansweredRatio * 100).toFixed(1)}% ` +
    `completionRatio=${(event.completionRatio * 100).toFixed(1)}% ` +
    `distinctPorts=${event.distinctPorts} ports=[${event.ports.join(',')}] ` +
    `rstCount=${event.rstCount} rstRate=${event.rstRate.toFixed(1)}/s ` +
    `establishedRsts=${event.establishedRsts}`
  );
}

export function replayPcap(buffer: Buffer, options: ReplayOptions): ReplayResult {
  const log = options.log ?? ((line: string) => console.log(line));
  const packets = parsePcap(buffer, options.path);
  const events: AnomalyEvent[] = [];
  const analyser = new AnomalyAnalyser({
    publish: (event) => {
      events.push(event);
      log(formatEvent(event));
      options.publish?.(event);
    },
  });

  let parsed = 0;
  let skipped = 0;
  for (const p of packets) {
    const packet = parsePacket({
      bytes: p.bytes,
      timestamp: p.timestamp,
      capturedLength: p.capturedLength,
      originalLength: p.originalLength,
      linkType: p.linkType,
    });
    if (packet === null) {
      skipped += 1;
      continue;
    }
    parsed += 1;
    analyser.observe(packet);
  }

  const snapshot = analyser.snapshot();
  log(
    `replay ${options.path}: parsed=${parsed} skipped=${skipped} ` +
      `sources=${snapshot.sources} syns=${snapshot.syns} events=${events.length}`,
  );
  return { parsed, skipped, events, snapshot };
}

export async function connectAnomalyBus() {
  const configuredRedis = (process.env.REDIS_URL ?? '').trim();
  const redisUrl = configuredRedis === '' ? await discoverRedis() : configuredRedis;
  if (redisUrl === '') return null;
  const bus = createFrameBus({ url: redisUrl, historyLimit: 10_000 });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`redis not ready at ${redisUrl}`)), 5_000);
  });
  try {
    await Promise.race([bus.ready(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return bus;
}

const invoked = process.argv[1] === undefined ? '' : pathToFileURL(resolve(process.argv[1])).href;
if (import.meta.url === invoked) {
  const path = process.argv[2];
  if (path === undefined) {
    console.error('usage: anomaly-replay.ts <file.pcap>');
    process.exit(2);
  }
  const buffer = readFileSync(path);
  const bus = await connectAnomalyBus();
  const sink = createEventSink();
  replayPcap(buffer, {
    path,
    publish: (event) => {
      bus?.publishAnomaly(event);
      sink.publish('anomaly', event);
    },
  });
  await sink.close();
  await bus?.close();
}
