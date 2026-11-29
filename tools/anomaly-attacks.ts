#!/usr/bin/env -S node --import tsx
// B10 verification: generate deterministic pcap traces of three TCP attacks
// and replay each through the same AnomalyAnalyser used by anomaly-replay.ts.
// Frames are built byte-by-byte in memory: no raw sockets and no privileges.

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AnomalyEvent } from '../packages/shared-types/src/anomaly.js';

import { connectAnomalyBus, replayPcap } from './anomaly-replay.js';
import { createEventSink } from './event-sink.js';

type Attack = 'port-scan' | 'syn-flood' | 'rst-flood';
type Subcommand = Attack | 'all';

interface Endpoint {
  ip: string;
  port: number;
}

interface FrameSpec {
  src: Endpoint;
  dst: Endpoint;
  seq: number;
  ack?: number;
  flags: number;
}

interface TimedFrame {
  usec: number;
  bytes: Buffer;
}

const SYN = 0x02;
const RST = 0x04;
const ACK = 0x10;
const SYN_ACK = SYN | ACK;

const CLIENT_IP = '192.0.2.10';
const SERVER_IP = '192.0.2.20';
const SERVER_PORT = 80;
const BASE_USEC = 1_700_000_000_000_000;

const PORT_SCAN_PORTS = 20;
const SYN_FLOOD_COUNT = 20_000;
const RST_FLOOD_CONNECTIONS = 48;

function ipToBytes(ip: string): number[] {
  return ip.split('.').map((part) => Number(part));
}

function checksum(header: Buffer): number {
  let sum = 0;
  for (let offset = 0; offset < header.length; offset += 2) {
    const word =
      offset + 1 < header.length ? header.readUInt16BE(offset) : header[offset]! << 8;
    sum += word;
  }
  while ((sum >> 16) !== 0) sum = (sum & 0xffff) + (sum >> 16);
  return (~sum) & 0xffff;
}

function buildFrame(spec: FrameSpec): Buffer {
  const tcp = Buffer.alloc(20);
  tcp.writeUInt16BE(spec.src.port, 0);
  tcp.writeUInt16BE(spec.dst.port, 2);
  tcp.writeUInt32BE(spec.seq >>> 0, 4);
  tcp.writeUInt32BE((spec.ack ?? 0) >>> 0, 8);
  tcp.writeUInt8(0x50, 12);
  tcp.writeUInt8(spec.flags & 0xff, 13);
  tcp.writeUInt16BE(65_535, 14);
  tcp.writeUInt16BE(0, 16);
  tcp.writeUInt16BE(0, 18);

  const src = ipToBytes(spec.src.ip);
  const dst = ipToBytes(spec.dst.ip);
  const pseudo = Buffer.alloc(12);
  pseudo.writeUInt8(src[0]!, 0);
  pseudo.writeUInt8(src[1]!, 1);
  pseudo.writeUInt8(src[2]!, 2);
  pseudo.writeUInt8(src[3]!, 3);
  pseudo.writeUInt8(dst[0]!, 4);
  pseudo.writeUInt8(dst[1]!, 5);
  pseudo.writeUInt8(dst[2]!, 6);
  pseudo.writeUInt8(dst[3]!, 7);
  pseudo.writeUInt8(0, 8);
  pseudo.writeUInt8(6, 9);
  pseudo.writeUInt16BE(tcp.length, 10);
  tcp.writeUInt16BE(checksum(Buffer.concat([pseudo, tcp])), 16);

  const ip = Buffer.alloc(20);
  ip.writeUInt8(0x45, 0);
  ip.writeUInt16BE(20 + tcp.length, 2);
  ip.writeUInt16BE(0, 4);
  ip.writeUInt16BE(0, 6);
  ip.writeUInt8(64, 8);
  ip.writeUInt8(6, 9);
  ip.writeUInt16BE(0, 10);
  ip.writeUInt8(src[0]!, 12);
  ip.writeUInt8(src[1]!, 13);
  ip.writeUInt8(src[2]!, 14);
  ip.writeUInt8(src[3]!, 15);
  ip.writeUInt8(dst[0]!, 16);
  ip.writeUInt8(dst[1]!, 17);
  ip.writeUInt8(dst[2]!, 18);
  ip.writeUInt8(dst[3]!, 19);
  ip.writeUInt16BE(checksum(ip), 10);

  const eth = Buffer.alloc(14);
  eth.writeUInt16BE(0x0800, 12);
  return Buffer.concat([eth, ip, tcp]);
}

function makePcap(frames: TimedFrame[]): Buffer {
  const global = Buffer.alloc(24);
  global.writeUInt32LE(0xa1b2c3d4, 0);
  global.writeUInt16LE(2, 4);
  global.writeUInt16LE(4, 6);
  global.writeUInt32LE(0, 8);
  global.writeUInt32LE(0, 12);
  global.writeUInt32LE(65_535, 16);
  global.writeUInt32LE(1, 20);

  const parts: Buffer[] = [global];
  for (const { usec, bytes } of frames) {
    const header = Buffer.alloc(16);
    header.writeUInt32LE(Math.floor(usec / 1_000_000), 0);
    header.writeUInt32LE(usec % 1_000_000, 4);
    header.writeUInt32LE(bytes.length, 8);
    header.writeUInt32LE(bytes.length, 12);
    parts.push(header, bytes);
  }
  return Buffer.concat(parts);
}

function portScanFrames(): TimedFrame[] {
  const frames: TimedFrame[] = [];
  for (let i = 0; i < PORT_SCAN_PORTS; i += 1) {
    frames.push({
      usec: BASE_USEC + i * 5_000,
      bytes: buildFrame({
        src: { ip: CLIENT_IP, port: 51_000 },
        dst: { ip: SERVER_IP, port: 10_000 + i },
        seq: 1_000 + i,
        flags: SYN,
      }),
    });
  }
  return frames;
}

function synFloodFrames(): TimedFrame[] {
  const frames: TimedFrame[] = [];
  for (let i = 0; i < SYN_FLOOD_COUNT; i += 1) {
    frames.push({
      usec: BASE_USEC + i * 200,
      bytes: buildFrame({
        src: { ip: CLIENT_IP, port: 51_001 },
        dst: { ip: SERVER_IP, port: SERVER_PORT },
        seq: (1_000 + i) >>> 0,
        flags: SYN,
      }),
    });
  }
  return frames;
}

function rstFloodFrames(): TimedFrame[] {
  const frames: TimedFrame[] = [];
  let step = 0;
  const nextUsec = (): number => BASE_USEC + step++ * 2_000;
  for (let i = 0; i < RST_FLOOD_CONNECTIONS; i += 1) {
    const client: Endpoint = { ip: CLIENT_IP, port: 52_000 + i };
    const server: Endpoint = { ip: SERVER_IP, port: SERVER_PORT };
    const clientIsn = 10_000 + i * 10;
    const serverIsn = 90_000 + i * 10;
    frames.push({
      usec: nextUsec(),
      bytes: buildFrame({ src: client, dst: server, seq: clientIsn, flags: SYN }),
    });
    frames.push({
      usec: nextUsec(),
      bytes: buildFrame({
        src: server,
        dst: client,
        seq: serverIsn,
        ack: (clientIsn + 1) >>> 0,
        flags: SYN_ACK,
      }),
    });
    frames.push({
      usec: nextUsec(),
      bytes: buildFrame({
        src: client,
        dst: server,
        seq: (clientIsn + 1) >>> 0,
        ack: (serverIsn + 1) >>> 0,
        flags: ACK,
      }),
    });
    frames.push({
      usec: nextUsec(),
      bytes: buildFrame({
        src: client,
        dst: server,
        seq: (clientIsn + 2) >>> 0,
        ack: (serverIsn + 1) >>> 0,
        flags: RST | ACK,
      }),
    });
  }
  return frames;
}

const generators: Record<Attack, () => TimedFrame[]> = {
  'port-scan': portScanFrames,
  'syn-flood': synFloodFrames,
  'rst-flood': rstFloodFrames,
};

const subcommand = (process.argv[2] ?? 'all') as Subcommand;
const valid: Subcommand[] = ['port-scan', 'syn-flood', 'rst-flood', 'all'];
if (!valid.includes(subcommand)) {
  console.error(`usage: anomaly-attacks.ts <${valid.join('|')}>`);
  process.exit(2);
}

const selected: Attack[] =
  subcommand === 'all' ? ['port-scan', 'syn-flood', 'rst-flood'] : [subcommand];

const outDir = join(tmpdir(), 'lambda-anomaly-attacks');
mkdirSync(outDir, { recursive: true });
const bus = await connectAnomalyBus();
let ok = true;
const sink = createEventSink();

for (const attack of selected) {
  const frames = generators[attack]();
  const pcap = makePcap(frames);
  const pcapPath = join(outDir, `${attack}.pcap`);
  writeFileSync(pcapPath, pcap);
  console.log(`--- ${attack}: ${frames.length} frames -> ${pcapPath} ---`);

  const result = replayPcap(pcap, {
    path: pcapPath,
    publish: (event: AnomalyEvent) => {
      bus?.publishAnomaly(event);
      sink.publish('anomaly', event);
    },
  });
  const detected = result.events.filter((event) => event.kind === attack);
  if (detected.length === 0) {
    const kinds = result.events.map((event) => event.kind).join(',') || 'none';
    console.log(`FAIL ${attack}: expected ${attack}, detected ${kinds}`);
    ok = false;
  } else {
    console.log(`PASS ${attack}: ${detected.length} ${attack} event(s) detected`);
  }
}

await sink.close();
await bus?.close();
process.exit(ok ? 0 : 1);
