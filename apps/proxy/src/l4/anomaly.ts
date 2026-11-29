import { DEFAULT_ANOMALY_THRESHOLDS } from 'shared-types';
import type {
  AnomalyEvent,
  AnomalyKind,
  AnomalyThresholds,
  ParsedPacket,
} from 'shared-types';

interface RateCounter {
  bucketMs: number;
  buckets: Array<{ at: number; count: number }>;
  total: number;
}

interface SynRecord {
  at: number;
  seq: number;
  key: string;
  dstPort: number;
  completed: boolean;
}

interface Handshake {
  at: number;
  synAck: boolean;
  completed: boolean;
  clientPort: number;
  dstIp: string;
  dstPort: number;
  serverSeq: number | null;
}

interface SourceState {
  source: string;
  destination: string;
  syns: SynRecord[];
  synIndex: Map<string, SynRecord>;
  ports: Map<number, number>;
  synRate: RateCounter;
  unansweredRate: RateCounter;
  rstRate: RateCounter;
  establishedRstRate: RateCounter;
  handshakes: Map<string, Handshake>;
  ackIndex: Map<string, string>;
  established: Set<string>;
  lastSeen: number;
  alertedAt: Map<AnomalyKind, number>;
}

interface AggregateState {
  synRate: RateCounter;
  completedRate: RateCounter;
  rstRate: RateCounter;
  establishedRstRate: RateCounter;
  alertedAt: Map<AnomalyKind, number>;
}

export interface AnomalyAnalyserOptions {
  publish?: (event: AnomalyEvent) => void;
  thresholds?: AnomalyThresholds;
  maxSources?: number;
  maxTrackedHandshakes?: number;
  maxTrackedSyns?: number;
  staleAfterMs?: number;
  cooldownMs?: number;
  now?: () => number;
}

function handshakeKey(port: number, dstIp: string, dstPort: number, seq: number): string {
  return `${port}|${dstIp}|${dstPort}|${seq}`;
}

function ackKey(port: number, dstIp: string, dstPort: number, ack: number): string {
  return `${port}|${dstIp}|${dstPort}|${ack}`;
}

function rateCounter(bucketMs: number): RateCounter {
  return { bucketMs, buckets: [], total: 0 };
}

function addRate(counter: RateCounter, at: number, delta: number): void {
  const bucket = Math.floor(at / counter.bucketMs);
  const last = counter.buckets.at(-1);
  if (last !== undefined && last.at === bucket) last.count += delta;
  else counter.buckets.push({ at: bucket, count: delta });
  counter.total += delta;
}

function pruneRate(counter: RateCounter, cutoff: number): void {
  while (
    counter.buckets.length > 0 &&
    counter.buckets[0]!.at * counter.bucketMs + counter.bucketMs <= cutoff
  ) {
    counter.total -= counter.buckets.shift()!.count;
  }
}

export class AnomalyAnalyser {
  private readonly sources = new Map<string, SourceState>();
  private readonly aggregate: AggregateState;
  private readonly publish: (event: AnomalyEvent) => void;
  private readonly thresholds: AnomalyThresholds;
  private readonly bucketMs: number;
  private readonly maxSources: number;
  private readonly maxTrackedHandshakes: number;
  private readonly maxTrackedSyns: number;
  private readonly staleAfterMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: AnomalyAnalyserOptions = {}) {
    this.publish = options.publish ?? (() => {});
    this.thresholds = options.thresholds ?? DEFAULT_ANOMALY_THRESHOLDS;
    this.bucketMs = Math.max(1, Math.floor(this.thresholds.windowMs / 10));
    this.maxSources = options.maxSources ?? 4_096;
    this.maxTrackedHandshakes = options.maxTrackedHandshakes ?? 2_048;
    this.maxTrackedSyns = options.maxTrackedSyns ?? this.maxTrackedHandshakes;
    this.staleAfterMs = options.staleAfterMs ?? 30_000;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.now = options.now ?? (() => Date.now());
    this.aggregate = {
      synRate: rateCounter(this.bucketMs),
      completedRate: rateCounter(this.bucketMs),
      rstRate: rateCounter(this.bucketMs),
      establishedRstRate: rateCounter(this.bucketMs),
      alertedAt: new Map(),
    };
  }

  observe(packet: ParsedPacket): void {
    const { fiveTuple, tcp, timestamp } = packet;
    const state = this.sourceState(fiveTuple.srcIp, fiveTuple.dstIp, timestamp);
    const cutoff = timestamp - this.thresholds.windowMs;
    while (state.syns.length > 0 && state.syns[0]!.at <= cutoff) this.dropOldestSyn(state);
    pruneRate(state.synRate, cutoff);
    pruneRate(state.unansweredRate, cutoff);
    pruneRate(state.rstRate, cutoff);
    pruneRate(state.establishedRstRate, cutoff);
    pruneRate(this.aggregate.synRate, cutoff);
    pruneRate(this.aggregate.completedRate, cutoff);
    pruneRate(this.aggregate.rstRate, cutoff);
    pruneRate(this.aggregate.establishedRstRate, cutoff);

    if (tcp.flags.rst) {
      const connection = `${fiveTuple.srcPort}|${fiveTuple.dstIp}|${fiveTuple.dstPort}`;
      addRate(state.rstRate, timestamp, 1);
      addRate(this.aggregate.rstRate, timestamp, 1);
      if (state.established.has(connection)) {
        addRate(state.establishedRstRate, timestamp, 1);
        addRate(this.aggregate.establishedRstRate, timestamp, 1);
      }
      this.checkRstFlood(state, timestamp);
      this.checkAggregateRst(timestamp, fiveTuple.dstIp);
      return;
    }

    if (tcp.flags.syn && !tcp.flags.ack) {
      const key = handshakeKey(fiveTuple.srcPort, fiveTuple.dstIp, fiveTuple.dstPort, tcp.seq);
      if (!state.handshakes.has(key)) {
        state.handshakes.set(key, {
          at: timestamp,
          synAck: false,
          completed: false,
          clientPort: fiveTuple.srcPort,
          dstIp: fiveTuple.dstIp,
          dstPort: fiveTuple.dstPort,
          serverSeq: null,
        });
        const syn: SynRecord = {
          at: timestamp,
          seq: tcp.seq,
          key,
          dstPort: fiveTuple.dstPort,
          completed: false,
        };
        state.syns.push(syn);
        state.synIndex.set(key, syn);
        state.ports.set(syn.dstPort, (state.ports.get(syn.dstPort) ?? 0) + 1);
        addRate(state.synRate, timestamp, 1);
        addRate(state.unansweredRate, timestamp, 1);
        addRate(this.aggregate.synRate, timestamp, 1);
        while (state.syns.length > this.maxTrackedSyns) this.dropOldestSyn(state);
        if (state.handshakes.size > this.maxTrackedHandshakes) {
          const oldest = state.handshakes.keys().next().value;
          if (oldest !== undefined) {
            const evicted = state.handshakes.get(oldest);
            if (evicted?.serverSeq !== null && evicted?.serverSeq !== undefined) {
              state.ackIndex.delete(
                ackKey(evicted.clientPort, evicted.dstIp, evicted.dstPort, (evicted.serverSeq + 1) >>> 0),
              );
            }
            state.handshakes.delete(oldest);
          }
        }
      }
    } else if (tcp.flags.syn && tcp.flags.ack) {
      const peer = this.sources.get(`${fiveTuple.dstIp}|${fiveTuple.srcIp}`);
      if (peer !== undefined) {
        const synSeq = (tcp.ack - 1) >>> 0;
        const key = handshakeKey(fiveTuple.dstPort, fiveTuple.srcIp, fiveTuple.srcPort, synSeq);
        const handshake = peer.handshakes.get(key);
        if (handshake !== undefined) {
          handshake.synAck = true;
          handshake.serverSeq = tcp.seq;
          peer.ackIndex.set(
            ackKey(handshake.clientPort, handshake.dstIp, handshake.dstPort, (tcp.seq + 1) >>> 0),
            key,
          );
        }
      }
    } else if (tcp.flags.ack && packet.payload.length === 0) {
      const ack = ackKey(fiveTuple.srcPort, fiveTuple.dstIp, fiveTuple.dstPort, tcp.ack);
      const key = state.ackIndex.get(ack);
      const handshake = key === undefined ? undefined : state.handshakes.get(key);
      if (key !== undefined && handshake !== undefined) {
        state.ackIndex.delete(ack);
        handshake.completed = true;
        addRate(state.unansweredRate, timestamp, -1);
        addRate(this.aggregate.completedRate, timestamp, 1);
        const syn = state.synIndex.get(key);
        if (syn !== undefined) syn.completed = true;
        const connection = `${fiveTuple.srcPort}|${fiveTuple.dstIp}|${fiveTuple.dstPort}`;
        state.established.add(connection);
        if (state.established.size > this.maxTrackedHandshakes) {
          const oldest = state.established.values().next().value;
          if (oldest !== undefined) state.established.delete(oldest);
        }
      }
    }

    this.checkPortScan(state, timestamp);
    this.checkSynFlood(state, timestamp);
    this.checkAggregateSyn(timestamp, fiveTuple.dstIp);
  }

  sweep(now: number = this.now()): number {
    const cutoff = now - this.thresholds.windowMs;
    let removed = 0;
    for (const [key, state] of this.sources) {
      if (now - state.lastSeen > this.staleAfterMs) {
        this.sources.delete(key);
        removed += 1;
      }
    }
    pruneRate(this.aggregate.synRate, cutoff);
    pruneRate(this.aggregate.completedRate, cutoff);
    pruneRate(this.aggregate.rstRate, cutoff);
    pruneRate(this.aggregate.establishedRstRate, cutoff);
    return removed;
  }

  snapshot(): { sources: number; syns: number } {
    let syns = 0;
    for (const state of this.sources.values()) syns += state.syns.length;
    return { sources: this.sources.size, syns };
  }

  get size(): number {
    return this.sources.size;
  }

  private dropOldestSyn(state: SourceState): void {
    const syn = state.syns.shift();
    if (syn === undefined) return;
    state.synIndex.delete(syn.key);
    const remaining = (state.ports.get(syn.dstPort) ?? 1) - 1;
    if (remaining <= 0) state.ports.delete(syn.dstPort);
    else state.ports.set(syn.dstPort, remaining);
  }

  private sourceState(source: string, destination: string, timestamp: number): SourceState {
    const key = `${source}|${destination}`;
    const existing = this.sources.get(key);
    if (existing !== undefined) {
      existing.lastSeen = timestamp;
      return existing;
    }
    if (this.sources.size >= this.maxSources) {
      const oldest = this.sources.keys().next().value;
      if (oldest !== undefined) this.sources.delete(oldest);
    }
    const state: SourceState = {
      source,
      destination,
      syns: [],
      synIndex: new Map(),
      ports: new Map(),
      synRate: rateCounter(this.bucketMs),
      unansweredRate: rateCounter(this.bucketMs),
      rstRate: rateCounter(this.bucketMs),
      establishedRstRate: rateCounter(this.bucketMs),
      handshakes: new Map(),
      ackIndex: new Map(),
      established: new Set(),
      lastSeen: timestamp,
      alertedAt: new Map(),
    };
    this.sources.set(key, state);
    return state;
  }

  private canAlert(state: SourceState, kind: AnomalyKind, timestamp: number): boolean {
    const last = state.alertedAt.get(kind);
    if (last !== undefined && timestamp - last < this.cooldownMs) return false;
    state.alertedAt.set(kind, timestamp);
    return true;
  }

  private canAggregateAlert(kind: AnomalyKind, timestamp: number): boolean {
    const last = this.aggregate.alertedAt.get(kind);
    if (last !== undefined && timestamp - last < this.cooldownMs) return false;
    this.aggregate.alertedAt.set(kind, timestamp);
    return true;
  }

  private event(
    state: SourceState,
    kind: AnomalyKind,
    scope: 'source' | 'aggregate',
    timestamp: number,
  ): AnomalyEvent {
    const synCount = state.synRate.total;
    const unansweredCount = state.unansweredRate.total;
    const completedCount = synCount - unansweredCount;
    const ports = [...state.ports.keys()].sort((a, b) => a - b);
    const windowSeconds = this.thresholds.windowMs / 1_000;
    return {
      kind,
      scope,
      source: state.source,
      destination: state.destination,
      timestamp,
      windowMs: this.thresholds.windowMs,
      synCount,
      synRate: synCount / windowSeconds,
      completedCount,
      unansweredCount,
      unansweredRatio: synCount === 0 ? 0 : unansweredCount / synCount,
      completionRatio: synCount === 0 ? 0 : completedCount / synCount,
      distinctPorts: ports.length,
      ports,
      rstCount: state.rstRate.total,
      rstRate: state.rstRate.total / windowSeconds,
      establishedRsts: state.establishedRstRate.total,
    };
  }

  private aggregateEvent(
    kind: AnomalyKind,
    timestamp: number,
    destination: string,
  ): AnomalyEvent {
    const synCount = this.aggregate.synRate.total;
    const completedCount = this.aggregate.completedRate.total;
    const unansweredCount = synCount - completedCount;
    const windowSeconds = this.thresholds.windowMs / 1_000;
    return {
      kind,
      scope: 'aggregate',
      source: '*',
      destination,
      timestamp,
      windowMs: this.thresholds.windowMs,
      synCount,
      synRate: synCount / windowSeconds,
      completedCount,
      unansweredCount,
      unansweredRatio: synCount === 0 ? 0 : unansweredCount / synCount,
      completionRatio: synCount === 0 ? 0 : completedCount / synCount,
      distinctPorts: 0,
      ports: [],
      rstCount: this.aggregate.rstRate.total,
      rstRate: this.aggregate.rstRate.total / windowSeconds,
      establishedRsts: this.aggregate.establishedRstRate.total,
    };
  }

  private checkPortScan(state: SourceState, timestamp: number): void {
    const synCount = state.synRate.total;
    if (synCount === 0) return;
    if (
      state.ports.size < this.thresholds.minDistinctPorts ||
      state.unansweredRate.total / synCount < this.thresholds.minUnansweredRatio
    ) {
      return;
    }
    if (!this.canAlert(state, 'port-scan', timestamp)) return;
    this.publish(this.event(state, 'port-scan', 'source', timestamp));
  }

  private checkSynFlood(state: SourceState, timestamp: number): void {
    const synCount = state.synRate.total;
    if (synCount === 0) return;
    const rate = synCount / (this.thresholds.windowMs / 1_000);
    const completedCount = synCount - state.unansweredRate.total;
    const completionRatio = completedCount / synCount;
    if (rate < this.thresholds.minSynRate || completionRatio > this.thresholds.maxCompletionRatio) {
      return;
    }
    if (!this.canAlert(state, 'syn-flood', timestamp)) return;
    this.publish(this.event(state, 'syn-flood', 'source', timestamp));
  }

  private checkRstFlood(state: SourceState, timestamp: number): void {
    const rstCount = state.establishedRstRate.total;
    if (rstCount < this.thresholds.minRstCount) return;
    const rate = rstCount / (this.thresholds.windowMs / 1_000);
    if (rate < this.thresholds.minRstRate) return;
    if (!this.canAlert(state, 'rst-flood', timestamp)) return;
    this.publish(this.event(state, 'rst-flood', 'source', timestamp));
  }

  private checkAggregateSyn(timestamp: number, destination: string): void {
    const synCount = this.aggregate.synRate.total;
    if (synCount === 0) return;
    const rate = synCount / (this.thresholds.windowMs / 1_000);
    const completionRatio = this.aggregate.completedRate.total / synCount;
    if (rate < this.thresholds.minAggregateSynRate || completionRatio > this.thresholds.maxCompletionRatio) return;
    if (!this.canAggregateAlert('syn-flood', timestamp)) return;
    this.publish(this.aggregateEvent('syn-flood', timestamp, destination));
  }

  private checkAggregateRst(timestamp: number, destination: string): void {
    const rstCount = this.aggregate.establishedRstRate.total;
    if (rstCount < this.thresholds.minRstCount) return;
    const rate = rstCount / (this.thresholds.windowMs / 1_000);
    if (rate < this.thresholds.minAggregateRstRate) return;
    if (!this.canAggregateAlert('rst-flood', timestamp)) return;
    this.publish(this.aggregateEvent('rst-flood', timestamp, destination));
  }
}
