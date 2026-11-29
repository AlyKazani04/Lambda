import { seqDiff } from 'shared-types';
import type { ParsedPacket } from 'shared-types';

export type ReassemblyEventKind =
  | 'gap-opened'
  | 'gap-filled'
  | 'gap-abandoned'
  | 'bytes-reassembled'
  | 'sack-gap';

export interface ReassemblyEvent {
  connectionId: string;
  from: string;
  kind: ReassemblyEventKind;
  timestamp: number;
  seq: number;
  end: number;
  bytes: number;
  traceId?: string;
  path?: string;
}

interface Segment {
  seq: number;
  bytes: Uint8Array;
}

interface Emitted {
  seq: number;
  bytes: Uint8Array;
}

interface StreamState {
  next: number;
  buffer: Segment[];
  emitted: Emitted[];
  gap: { start: number; end: number; openedAt: number } | null;
  lastSeen: number;
}

export interface ReassemblyOptions {
  publish?: (event: ReassemblyEvent) => void;
  maxBufferedBytes?: number;
  maxBufferedSegments?: number;
  maxStreamBytes?: number;
  maxStreams?: number;
  streamIdleMs?: number;
}

function endpointKey(ip: string, port: number): string {
  return `${ip}:${port}`;
}

function connectionKey(a: string, b: string): string {
  return a <= b ? `${a}|${b}` : `${b}|${a}`;
}

export class TcpReassembler {
  private readonly streams = new Map<string, StreamState>();
  private readonly publish: (event: ReassemblyEvent) => void;
  private readonly maxBufferedBytes: number;
  private readonly maxBufferedSegments: number;
  private readonly maxStreamBytes: number;
  private readonly maxStreams: number;
  private readonly streamIdleMs: number;

  constructor(options: ReassemblyOptions = {}) {
    this.publish = options.publish ?? (() => {});
    this.maxBufferedBytes = options.maxBufferedBytes ?? 1_000_000;
    this.maxBufferedSegments = options.maxBufferedSegments ?? 1_024;
    this.maxStreamBytes = options.maxStreamBytes ?? 65_536;
    this.maxStreams = options.maxStreams ?? 4_096;
    this.streamIdleMs = options.streamIdleMs ?? 60_000;
  }

  observe(packet: ParsedPacket): void {
    const src = endpointKey(packet.fiveTuple.srcIp, packet.fiveTuple.srcPort);
    const dst = endpointKey(packet.fiveTuple.dstIp, packet.fiveTuple.dstPort);
    const connectionId = connectionKey(src, dst);
    if (packet.tcp.flags.rst) {
      this.streams.delete(`${connectionId}|${src}`);
      this.streams.delete(`${connectionId}|${dst}`);
      return;
    }

    this.publishSackGaps(connectionId, src, packet);

    if (packet.tcp.flags.syn) {
      const state = this.create((packet.tcp.seq + 1) >>> 0);
      state.lastSeen = packet.timestamp;
      this.streams.set(`${connectionId}|${src}`, state);
      this.trimStreams(packet.timestamp);
      return;
    }
    if (packet.payload.length === 0) return;

    const key = `${connectionId}|${src}`;
    const state = this.streams.get(key) ?? this.create(packet.tcp.seq);
    state.lastSeen = packet.timestamp;
    this.streams.set(key, state);
    this.trimStreams(packet.timestamp);

    const segment: Segment = { seq: packet.tcp.seq, bytes: packet.payload };
    const distance = seqDiff(segment.seq, state.next);
    if (distance === 0) {
      this.closeGap(connectionId, src, state, packet.timestamp, state.next + segment.bytes.length);
      this.emitBytes(connectionId, src, state, segment, packet.timestamp);
      this.drain(connectionId, src, state, packet.timestamp);
      return;
    }
    if (distance < 0) {
      const earliest = state.emitted[0]?.seq;
      if (earliest !== undefined && seqDiff(segment.seq, earliest) < 0) {
        this.rebase(connectionId, src, state, segment.seq, packet.timestamp);
        this.emitBytes(connectionId, src, state, segment, packet.timestamp);
        this.drain(connectionId, src, state, packet.timestamp);
        return;
      }
      const overlap = -distance;
      if (overlap >= segment.bytes.length) return;
      const bytes = segment.bytes.subarray(overlap);
      this.closeGap(connectionId, src, state, packet.timestamp, state.next + bytes.length);
      this.emitBytes(connectionId, src, state, { seq: state.next, bytes }, packet.timestamp);
      this.drain(connectionId, src, state, packet.timestamp);
      return;
    }
    state.buffer.push(segment);
    state.buffer.sort((a, b) => seqDiff(a.seq, b.seq));
    this.enforceBufferLimit(connectionId, src, state, packet.timestamp);
    if (state.buffer.length === 0) return;
    if (state.gap === null) {
      const first = state.buffer[0]!;
      if (seqDiff(first.seq, state.next) > 0) {
        state.gap = { start: state.next, end: first.seq, openedAt: packet.timestamp };
        this.publish({
          connectionId,
          from: src,
          kind: 'gap-opened',
          timestamp: packet.timestamp,
          seq: state.next,
          end: first.seq,
          bytes: seqDiff(first.seq, state.next),
        });
      }
    }
    this.drain(connectionId, src, state, packet.timestamp);
  }

  bytes(connectionId: string, from: string): Uint8Array {
    const state = this.streams.get(`${connectionId}|${from}`);
    if (state === undefined) return new Uint8Array();
    const length = state.emitted.reduce((sum, chunk) => sum + chunk.bytes.length, 0);
    const out = new Uint8Array(length);
    let offset = 0;
    for (const chunk of state.emitted) {
      out.set(chunk.bytes, offset);
      offset += chunk.bytes.length;
    }
    return out;
  }

  private publishSackGaps(
    connectionId: string,
    from: string,
    packet: ParsedPacket,
  ): void {
    const blocks = [...packet.tcp.options.sackBlocks].sort((a, b) => seqDiff(a.left, b.left));
    if (blocks.length === 0) return;
    let left = packet.tcp.ack;
    for (const block of blocks) {
      if (seqDiff(block.left, left) > 0) {
        this.publish({
          connectionId,
          from,
          kind: 'sack-gap',
          timestamp: packet.timestamp,
          seq: left,
          end: block.left,
          bytes: seqDiff(block.left, left),
        });
      }
      if (seqDiff(block.right, left) > 0) left = block.right;
    }
  }

  private enforceBufferLimit(
    connectionId: string,
    from: string,
    state: StreamState,
    timestamp: number,
  ): void {
    let segmentBytes = state.buffer.reduce((sum, segment) => sum + segment.bytes.length, 0);
    while (
      state.buffer.length > 0 &&
      (state.buffer.length > this.maxBufferedSegments || segmentBytes > this.maxBufferedBytes)
    ) {
      const farthest = state.buffer.reduce((previous, current) =>
        seqDiff(current.seq, state.next) > seqDiff(previous.seq, state.next) ? current : previous,
      );
      state.buffer.splice(state.buffer.indexOf(farthest), 1);
      segmentBytes -= farthest.bytes.length;
      if (state.gap !== null && state.buffer.length === 0) {
        this.abandonGap(connectionId, from, state, timestamp);
      }
    }
  }

  private abandonGap(
    connectionId: string,
    from: string,
    state: StreamState,
    timestamp: number,
  ): void {
    const gap = state.gap;
    if (gap === null) return;
    state.gap = null;
    this.publish({
      connectionId,
      from,
      kind: 'gap-abandoned',
      timestamp,
      seq: gap.start,
      end: gap.end,
      bytes: seqDiff(gap.end, gap.start),
    });
  }

  private create(next: number): StreamState {
    return { next, buffer: [], emitted: [], gap: null, lastSeen: 0 };
  }

  private rebase(
    connectionId: string,
    from: string,
    state: StreamState,
    seq: number,
    timestamp: number,
  ): void {
    this.abandonGap(connectionId, from, state, timestamp);
    for (const chunk of state.emitted) {
      state.buffer.push({ seq: chunk.seq, bytes: chunk.bytes });
    }
    state.emitted = [];
    state.next = seq;
    state.buffer.sort((a, b) => seqDiff(a.seq, b.seq));
    this.enforceBufferLimit(connectionId, from, state, timestamp);
  }

  private closeGap(
    connectionId: string,
    from: string,
    state: StreamState,
    timestamp: number,
    filledThrough: number,
  ): void {
    const gap = state.gap;
    const filled = filledThrough >>> 0;
    if (gap === null || seqDiff(filled, gap.start) <= 0) return;
    const through = seqDiff(filled, gap.end) >= 0 ? gap.end : filled;
    this.publish({
      connectionId,
      from,
      kind: 'gap-filled',
      timestamp,
      seq: gap.start,
      end: through,
      bytes: seqDiff(through, gap.start),
    });
    if (seqDiff(through, gap.end) === 0) {
      state.gap = null;
      return;
    }
    state.gap = { start: through, end: gap.end, openedAt: timestamp };
    this.publish({
      connectionId,
      from,
      kind: 'gap-opened',
      timestamp,
      seq: through,
      end: gap.end,
      bytes: seqDiff(gap.end, through),
    });
  }

  private trimStreams(now: number): void {
    for (const [key, state] of this.streams) {
      if (now - state.lastSeen > this.streamIdleMs) this.streams.delete(key);
    }
    while (this.streams.size > this.maxStreams) {
      let oldestKey: string | undefined;
      let oldestSeen = Infinity;
      for (const [key, state] of this.streams) {
        if (state.lastSeen < oldestSeen) {
          oldestKey = key;
          oldestSeen = state.lastSeen;
        }
      }
      if (oldestKey === undefined) return;
      this.streams.delete(oldestKey);
    }
  }

  sweep(now: number): void {
    this.trimStreams(now);
  }

  stats(): { bufferedBytes: number; bufferedSegments: number; streams: number } {
    const bufBytes = Array.from(this.streams.values())
      .reduce((sum, s) => sum + s.buffer.reduce((a, b) => a + b.bytes.length, 0), 0);
    const bufSegments = Array.from(this.streams.values())
      .reduce((sum, s) => sum + s.buffer.length, 0);
    return {
      bufferedBytes: bufBytes,
      bufferedSegments: bufSegments,
      streams: this.streams.size,
    };
  }

  private drain(connectionId: string, from: string, state: StreamState, timestamp: number): void {
    while (state.buffer.length > 0) {
      const first = state.buffer[0]!;
      if (seqDiff(first.seq, state.next) !== 0) break;
      state.buffer.shift();
      this.closeGap(connectionId, from, state, timestamp, state.next + first.bytes.length);
      this.emitBytes(connectionId, from, state, first, timestamp);
    }
  }

  private emitBytes(
    connectionId: string,
    from: string,
    state: StreamState,
    segment: Segment,
    timestamp: number,
  ): void {
    const start = state.next;
    state.emitted.push({ seq: start, bytes: segment.bytes });
    state.next = (state.next + segment.bytes.length) >>> 0;
    let total = state.emitted.reduce((sum, chunk) => sum + chunk.bytes.length, 0);
    while (total > this.maxStreamBytes && state.emitted.length > 0) {
      total -= state.emitted[0]!.bytes.length;
      state.emitted.shift();
    }
    this.publish({
      connectionId,
      from,
      kind: 'bytes-reassembled',
      timestamp,
      seq: start,
      end: state.next,
      bytes: segment.bytes.length,
    });
  }
}
