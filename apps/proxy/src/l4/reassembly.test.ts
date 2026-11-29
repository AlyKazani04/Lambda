import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { ParsedPacket, SackBlock } from 'shared-types';

import { parsePacket } from './packet-parser.js';
import { TcpReassembler, type ReassemblyEvent } from './reassembly.js';

const CLIENT = { ip: '10.0.0.1', port: 51_000 };
const SERVER = { ip: '10.0.0.2', port: 8080 };
const CLIENT_KEY = '10.0.0.1:51000';
const KEY = `${CLIENT_KEY}|10.0.0.2:8080`;

const PSH_ACK = 0x18;
const ACK = 0x10;
const SYN = 0x02;

function pkt(spec: {
  from?: 'client' | 'server';
  src?: { ip: string; port: number };
  dst?: { ip: string; port: number };
  seq: number;
  payload?: string | Uint8Array;
  flags?: number;
  ack?: number;
  sackBlocks?: SackBlock[];
  timestamp?: number;
}): ParsedPacket {
  const src = spec.src ?? (spec.from === 'server' ? SERVER : CLIENT);
  const dst = spec.dst ?? (spec.from === 'server' ? CLIENT : SERVER);
  const payload = typeof spec.payload === 'string'
    ? Buffer.from(spec.payload)
    : Buffer.from(spec.payload ?? []);

  let options = Buffer.alloc(0);
  if (spec.sackBlocks !== undefined && spec.sackBlocks.length > 0) {
    options = Buffer.alloc(2 + 2 + spec.sackBlocks.length * 8);
    options[0] = 1;
    options[1] = 1;
    options[2] = 5;
    options[3] = 2 + spec.sackBlocks.length * 8;
    spec.sackBlocks.forEach((block, index) => {
      options.writeUInt32BE(block.left >>> 0, 4 + index * 8);
      options.writeUInt32BE(block.right >>> 0, 8 + index * 8);
    });
  }

  const tcpHeaderLen = 20 + options.length;
  const tcp = Buffer.alloc(tcpHeaderLen);
  tcp.writeUInt16BE(src.port, 0);
  tcp.writeUInt16BE(dst.port, 2);
  tcp.writeUInt32BE(spec.seq >>> 0, 4);
  tcp.writeUInt32BE((spec.ack ?? 0) >>> 0, 8);
  tcp.writeUInt8((tcpHeaderLen / 4) << 4, 12);
  tcp.writeUInt8(spec.flags ?? PSH_ACK, 13);
  options.copy(tcp, 20);

  const ip = Buffer.alloc(20);
  ip.writeUInt8(0x45, 0);
  ip.writeUInt16BE((20 + tcpHeaderLen + payload.length) & 0xffff, 2);
  ip.writeUInt8(6, 9);
  for (let i = 0; i < 4; i += 1) {
    ip.writeUInt8(Number(src.ip.split('.')[i]), 12 + i);
    ip.writeUInt8(Number(dst.ip.split('.')[i]), 16 + i);
  }

  const eth = Buffer.alloc(14);
  eth.writeUInt16BE(0x0800, 12);
  const bytes = Buffer.concat([eth, ip, tcp, payload]);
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

test('in-order segments produce the original byte stream', () => {
  const reassembler = new TcpReassembler();
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'abc', timestamp: 1_000 }));
  reassembler.observe(pkt({ from: 'client', seq: 1_003, payload: 'def', timestamp: 1_010 }));

  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcdef');
});

test('overlapping segments merge by sequence position', () => {
  const reassembler = new TcpReassembler();
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'abcde' }));
  reassembler.observe(pkt({ from: 'client', seq: 1_003, payload: 'defgh' }));

  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcdefgh');
});

test('out-of-order segments rebase when capture starts mid-stream', () => {
  const reassembler = new TcpReassembler();
  reassembler.observe(pkt({ from: 'client', seq: 1_003, payload: 'def' }));
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'abc' }));

  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcdef');
});

test('a gap is reported when opened and when the missing bytes arrive', () => {
  const events: ReassemblyEvent[] = [];
  const reassembler = new TcpReassembler({ publish: (event) => events.push(event) });
  reassembler.observe(pkt({ from: 'client', seq: 999, flags: SYN }));
  reassembler.observe(pkt({ from: 'client', seq: 1_003, payload: 'def' }));

  assert.deepEqual(
    events.map((event) => [event.kind, event.seq, event.end]),
    [['gap-opened', 1_000, 1_003]],
  );

  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'abc' }));
  assert.deepEqual(
    events.map((event) => event.kind),
    ['gap-opened', 'gap-filled', 'bytes-reassembled', 'bytes-reassembled'],
  );
  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcdef');
});

test('SACK blocks identify the missing ranges between acknowledged and reported bytes', () => {
  const events: ReassemblyEvent[] = [];
  const reassembler = new TcpReassembler({ publish: (event) => events.push(event) });
  reassembler.observe(pkt({
    from: 'server',
    seq: 5_000,
    ack: 1_000,
    flags: ACK,
    sackBlocks: [
      { left: 1_003, right: 1_006 },
      { left: 1_009, right: 1_012 },
    ],
    timestamp: 2_000,
  }));

  assert.deepEqual(
    events.map((event) => [event.kind, event.seq, event.end]),
    [
      ['sack-gap', 1_000, 1_003],
      ['sack-gap', 1_006, 1_009],
    ],
  );
});

test('a reorder buffer stays bounded when the gap never fills', () => {
  const reassembler = new TcpReassembler({ maxBufferedBytes: 12, maxBufferedSegments: 2 });
  reassembler.observe(pkt({ from: 'client', seq: 999, flags: SYN }));
  for (let index = 0; index < 20; index += 1) {
    reassembler.observe(pkt({
      from: 'client',
      seq: 1_000 + index * 10,
      payload: 'abcd',
      timestamp: 1_000 + index,
    }));
  }

  const stats = reassembler.stats();
  assert.ok(stats.bufferedSegments <= 2);
  assert.ok(stats.bufferedBytes <= 12);
});

test('byte-limit eviction drops only as many segments as needed', () => {
  const reassembler = new TcpReassembler({ maxBufferedBytes: 12, maxBufferedSegments: 1_000 });
  reassembler.observe(pkt({ from: 'client', seq: 999, flags: SYN }));
  for (const seq of [1_010, 1_020, 1_030, 1_040, 1_050]) {
    reassembler.observe(pkt({ from: 'client', seq, payload: 'abcd' }));
  }

  const stats = reassembler.stats();
  assert.equal(stats.bufferedSegments, 3);
  assert.ok(stats.bufferedBytes <= 12);
});

test('a zero segment cap discards out-of-order data without throwing', () => {
  const reassembler = new TcpReassembler({ maxBufferedSegments: 0 });
  reassembler.observe(pkt({ from: 'client', seq: 999, flags: SYN }));

  assert.doesNotThrow(() => {
    reassembler.observe(pkt({ from: 'client', seq: 1_010, payload: 'abcd' }));
  });
  assert.equal(reassembler.stats().bufferedSegments, 0);
});

test('a partially filled gap reports only the covered bytes and reopens the remainder', () => {
  const events: ReassemblyEvent[] = [];
  const reassembler = new TcpReassembler({ publish: (event) => events.push(event) });
  reassembler.observe(pkt({ from: 'client', seq: 999, flags: SYN }));
  reassembler.observe(pkt({ from: 'client', seq: 1_010, payload: 'jkl' }));
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'abcdefghi' }));

  assert.deepEqual(
    events.map((event) => [event.kind, event.seq, event.end]),
    [
      ['gap-opened', 1_000, 1_010],
      ['gap-filled', 1_000, 1_009],
      ['gap-opened', 1_009, 1_010],
      ['bytes-reassembled', 1_000, 1_009],
    ],
  );
  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcdefghi');

  reassembler.observe(pkt({ from: 'client', seq: 1_009, payload: 'Z' }));
  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcdefghiZjkl');
});

test('the stream map evicts the least recently seen connection', () => {
  const dst = { ip: '10.0.0.2', port: 8_080 };
  const sources = [
    { ip: '10.0.0.1', port: 51_000 },
    { ip: '10.0.0.3', port: 51_002 },
    { ip: '10.0.0.5', port: 51_004 },
  ];
  const reassembler = new TcpReassembler({ maxStreams: 2 });
  sources.forEach((src, index) => {
    reassembler.observe(pkt({
      src,
      dst,
      seq: 1_000,
      payload: String.fromCharCode(97 + index),
      timestamp: 1_000 + index,
    }));
  });

  assert.equal(reassembler.stats().streams, 2);
  assert.equal(
    Buffer.from(reassembler.bytes('10.0.0.2:8080|10.0.0.5:51004', '10.0.0.5:51004')).toString(),
    'c',
  );
});

test('idle streams expire when swept past the idle window', () => {
  const reassembler = new TcpReassembler({ streamIdleMs: 100 });
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'a', timestamp: 1_000 }));

  assert.equal(reassembler.stats().streams, 1);
  reassembler.sweep(1_101);
  assert.equal(reassembler.stats().streams, 0);
});

test('bytes returns a large reassembled stream without exceeding the argument limit', () => {
  const payload = 'x'.repeat(200_000);
  const reassembler = new TcpReassembler({ maxStreamBytes: 300_000 });
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload }));

  assert.equal(reassembler.bytes(KEY, CLIENT_KEY).length, 200_000);
});

test('rebase abandons an open gap and honors the buffer cap', () => {
  const events: ReassemblyEvent[] = [];
  const reassembler = new TcpReassembler({ publish: (event) => events.push(event), maxBufferedSegments: 1 });
  reassembler.observe(pkt({ from: 'client', seq: 999, flags: SYN }));
  reassembler.observe(pkt({ from: 'client', seq: 1_010, payload: 'jkl' }));
  reassembler.observe(pkt({ from: 'client', seq: 1_000, payload: 'abc' }));
  reassembler.observe(pkt({ from: 'client', seq: 999, payload: 'Z' }));

  assert.ok(events.some((event) =>
    event.kind === 'gap-abandoned' && event.seq === 1_003 && event.end === 1_010,
  ));
  assert.equal(reassembler.stats().bufferedSegments, 0);
});

test('gap events use wrap-around sequence numbers', () => {
  const events: ReassemblyEvent[] = [];
  const reassembler = new TcpReassembler({ publish: (event) => events.push(event) });
  reassembler.observe(pkt({ from: 'client', seq: 0xffff_fffe, flags: SYN }));
  reassembler.observe(pkt({ from: 'client', seq: 1, payload: 'cd' }));
  reassembler.observe(pkt({ from: 'client', seq: 0xffff_ffff, payload: 'a' }));

  const filled = events.find((event) => event.kind === 'gap-filled');
  assert.equal(filled?.seq, 0xffff_ffff);
  assert.equal(filled?.end, 0);
  assert.equal(filled?.bytes, 1);
  assert.ok(events.some((event) => event.kind === 'gap-opened' && event.seq === 0 && event.end === 1));
});

test('byte stream continues across the 32-bit sequence wrap', () => {
  const reassembler = new TcpReassembler();
  reassembler.observe(pkt({ from: 'client', seq: 0xffff_fffe, flags: SYN }));
  reassembler.observe(pkt({ from: 'client', seq: 0xffff_ffff, payload: 'ab' }));
  reassembler.observe(pkt({ from: 'client', seq: 1, payload: 'cd' }));

  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'abcd');
});

test('overlap emission drains buffered bytes that become contiguous', () => {
  const reassembler = new TcpReassembler();
  reassembler.observe(pkt({ from: 'client', seq: 1_000, flags: SYN }));
  reassembler.observe(pkt({ from: 'client', seq: 1_010, payload: 'xyz' }));
  reassembler.observe(pkt({ from: 'client', seq: 999, payload: 'abcdefghijk' }));

  assert.equal(Buffer.from(reassembler.bytes(KEY, CLIENT_KEY)).toString(), 'cdefghijkxyz');
});
