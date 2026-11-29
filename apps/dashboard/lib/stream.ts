import type { AnomalyEvent, FrameEvent, FrameTlsMode, LoadReportEvent, ReassemblyEvent, RetransmitEvent, SlowlorisEvent, RttEstimateEvent, SniRouteEvent, TcpMetadataEvent, TcpStateEvent } from 'shared-types';

/**
 * WebSocket payloads cross the wire as JSON and may come from a proxy running
 * a different version. Validate the fields the UI actually renders instead of
 * casting blindly, so a shape mismatch degrades to "skip this row" rather than
 * crashing the dashboard with a `toFixed()` on undefined.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function hasString(record: Record<string, unknown>, key: string): boolean {
  return typeof record[key] === 'string';
}

export function parseFrameEvent(payload: unknown): FrameEvent | null {
  if (!isRecord(payload)) return null;
  if (
    !hasString(payload, 'traceId') ||
    !hasString(payload, 'hop') ||
    !hasString(payload, 'method') ||
    !hasString(payload, 'path') ||
    !isFiniteNumber(payload['status']) ||
    !isFiniteNumber(payload['requestBytes']) ||
    !isFiniteNumber(payload['responseBytes']) ||
    !isFiniteNumber(payload['durationMs']) ||
    !isFiniteNumber(payload['internalMs'])
  ) {
    return null;
  }
  return {
    traceId: payload['traceId'] as string,
    hop: payload['hop'] as FrameEvent['hop'],
    method: payload['method'] as string,
    path: payload['path'] as string,
    status: payload['status'] as number,
    requestBytes: payload['requestBytes'] as number,
    responseBytes: payload['responseBytes'] as number,
    durationMs: payload['durationMs'] as number,
    internalMs: payload['internalMs'] as number,
    timestamp: isFiniteNumber(payload['timestamp']) ? payload['timestamp'] : 0,
    group: hasString(payload, 'group') ? (payload['group'] as string) : undefined,
    upstream: hasString(payload, 'upstream') ? (payload['upstream'] as string) : undefined,
    tlsMode: isTlsMode(payload['tlsMode']) ? payload['tlsMode'] : undefined,
    sni: hasString(payload, 'sni') ? (payload['sni'] as string) : undefined,
    headers: parseHeaders(payload['headers']),
  };
}

function isTlsMode(value: unknown): value is FrameTlsMode {
  return value === 'decrypt' || value === 'passthrough';
}

function parseHeaders(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== 'string') continue;
    headers[name] = headerValue;
  }
  return headers;
}

export function parseSniRouteEvent(payload: unknown): SniRouteEvent | null {
  if (!isRecord(payload)) return null;
  if (
    !hasString(payload, 'host') ||
    !isTlsMode(payload['mode']) ||
    !hasString(payload, 'upstream') ||
    !isFiniteNumber(payload['requestBytes']) ||
    !isFiniteNumber(payload['timestamp'])
  ) {
    return null;
  }
  return {
    host: payload['host'] as string,
    mode: payload['mode'],
    upstream: payload['upstream'] as string,
    requestBytes: payload['requestBytes'] as number,
    timestamp: payload['timestamp'] as number,
  };
}

export function parseTcpEvent(payload: unknown): TcpMetadataEvent | null {
  if (!isRecord(payload)) return null;
  if (
    !hasString(payload, 'src') ||
    !hasString(payload, 'dst') ||
    !hasString(payload, 'flags') ||
    !isFiniteNumber(payload['srcPort']) ||
    !isFiniteNumber(payload['dstPort']) ||
    !isFiniteNumber(payload['seq']) ||
    !isFiniteNumber(payload['ack']) ||
    !isFiniteNumber(payload['window'])
  ) {
    return null;
  }
  return {
    timestamp: isFiniteNumber(payload['timestamp']) ? payload['timestamp'] : 0,
    src: payload['src'] as string,
    dst: payload['dst'] as string,
    srcPort: payload['srcPort'] as number,
    dstPort: payload['dstPort'] as number,
    flags: payload['flags'] as string,
    seq: payload['seq'] as number,
    ack: payload['ack'] as number,
    window: payload['window'] as number,
    options: isRecord(payload['options'])
      ? (payload['options'] as TcpMetadataEvent['options'])
      : undefined,
  };
}

export function parseRetransmitEvent(payload: unknown): RetransmitEvent | null {
  if (!isRecord(payload)) return null;
  const kind = payload['kind'];
  const cause = payload['cause'];
  if (
    (kind !== 'full' && kind !== 'partial') ||
    (cause !== 'fast' && cause !== 'timeout') ||
    !hasString(payload, 'connectionId') ||
    !hasString(payload, 'client') ||
    !hasString(payload, 'server') ||
    !hasString(payload, 'from') ||
    !isFiniteNumber(payload['timestamp']) ||
    !isFiniteNumber(payload['seq']) ||
    !isFiniteNumber(payload['length']) ||
    !isFiniteNumber(payload['overlapBytes']) ||
    !isFiniteNumber(payload['delayMs']) ||
    !isNullableFiniteNumber(payload['observedRtoMs']) ||
    !isFiniteNumber(payload['dupAcks']) ||
    !isFiniteNumber(payload['rate']) ||
    !isFiniteNumber(payload['globalRate']) ||
    typeof payload['truncated'] !== 'boolean'
  ) {
    return null;
  }
  return {
    kind: kind as RetransmitEvent['kind'],
    cause: cause as RetransmitEvent['cause'],
    connectionId: payload['connectionId'] as string,
    client: payload['client'] as string,
    server: payload['server'] as string,
    from: payload['from'] as string,
    timestamp: payload['timestamp'] as number,
    seq: payload['seq'] as number,
    length: payload['length'] as number,
    overlapBytes: payload['overlapBytes'] as number,
    delayMs: payload['delayMs'] as number,
    observedRtoMs: payload['observedRtoMs'] as number | null,
    dupAcks: payload['dupAcks'] as number,
    rate: payload['rate'] as number,
    globalRate: payload['globalRate'] as number,
    truncated: payload['truncated'] as boolean,
  };
}

function isNullableFiniteNumber(value: unknown): boolean {
  return value === null || isFiniteNumber(value);
}

export function parseRttEvent(payload: unknown): RttEstimateEvent | null {
  if (!isRecord(payload)) return null;
  const kind = payload['kind'];
  if (
    (kind !== 'sample' && kind !== 'backoff' && kind !== 'ack') ||
    !hasString(payload, 'connectionId') ||
    !hasString(payload, 'client') ||
    !hasString(payload, 'server') ||
    !isFiniteNumber(payload['timestamp']) ||
    !isNullableFiniteNumber(payload['srttMs']) ||
    !isNullableFiniteNumber(payload['rttvarMs']) ||
    !isNullableFiniteNumber(payload['baseRtoMs']) ||
    !isFiniteNumber(payload['rtoMs']) ||
    typeof payload['backedOff'] !== 'boolean'
  ) {
    return null;
  }

  const rawSample = payload['sample'];
  let sample: RttEstimateEvent['sample'];
  if (rawSample !== undefined) {
    if (
      !isRecord(rawSample) ||
      !isFiniteNumber(rawSample['timestamp']) ||
      !isFiniteNumber(rawSample['rttMs']) ||
      (rawSample['method'] !== 'timestamp' && rawSample['method'] !== 'seq-ack') ||
      !hasString(rawSample, 'from')
    ) {
      return null;
    }
    sample = {
      timestamp: rawSample['timestamp'] as number,
      rttMs: rawSample['rttMs'] as number,
      method: rawSample['method'] as 'timestamp' | 'seq-ack',
      from: rawSample['from'] as string,
    };
  }

  return {
    kind: kind as RttEstimateEvent['kind'],
    connectionId: payload['connectionId'] as string,
    client: payload['client'] as string,
    server: payload['server'] as string,
    timestamp: payload['timestamp'] as number,
    ...(sample === undefined ? {} : { sample }),
    srttMs: payload['srttMs'] as number | null,
    rttvarMs: payload['rttvarMs'] as number | null,
    baseRtoMs: payload['baseRtoMs'] as number | null,
    rtoMs: payload['rtoMs'] as number,
    backedOff: payload['backedOff'] as boolean,
  };
}

export function parseTcpStateEvent(payload: unknown): TcpStateEvent | null {
  if (!isRecord(payload)) return null;
  if (
    !hasString(payload, 'connectionId') ||
    !hasString(payload, 'client') ||
    !hasString(payload, 'server') ||
    !hasString(payload, 'side') ||
    !hasString(payload, 'state') ||
    !isFiniteNumber(payload['timestamp']) ||
    !isFiniteNumber(payload['rstCount'])
  ) {
    return null;
  }
  return {
    connectionId: payload['connectionId'] as string,
    client: payload['client'] as string,
    server: payload['server'] as string,
    side: payload['side'] as string,
    state: payload['state'] as string,
    timestamp: payload['timestamp'] as number,
    rstCount: payload['rstCount'] as number,
    traceId: hasString(payload, 'traceId') ? (payload['traceId'] as string) : undefined,
    path: hasString(payload, 'path') ? (payload['path'] as string) : undefined,
    illegal: payload['illegal'] === true,
  };
}

export function parseSlowlorisEvent(payload: unknown): SlowlorisEvent | null {
  if (!isRecord(payload)) return null;
  const phase = payload['phase'];
  if (
    (phase !== 'ttfb' && phase !== 'headers' && phase !== 'body' && phase !== 'idle') ||
    !hasString(payload, 'reason') ||
    !hasString(payload, 'client') ||
    !isFiniteNumber(payload['elapsedMs']) ||
    !isFiniteNumber(payload['bytesReceived']) ||
    !isFiniteNumber(payload['timestamp'])
  ) {
    return null;
  }
  return {
    phase,
    reason: payload['reason'] as string,
    client: payload['client'] as string,
    elapsedMs: payload['elapsedMs'] as number,
    bytesReceived: payload['bytesReceived'] as number,
    timestamp: payload['timestamp'] as number,
    traceId: hasString(payload, 'traceId') ? (payload['traceId'] as string) : undefined,
    path: hasString(payload, 'path') ? (payload['path'] as string) : undefined,
  };
}

function isFiniteNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isFiniteNumber);
}

export function parseAnomalyEvent(payload: unknown): AnomalyEvent | null {
  if (!isRecord(payload)) return null;
  const kind = payload['kind'];
  const scope = payload['scope'];
  if (
    (kind !== 'port-scan' && kind !== 'syn-flood' && kind !== 'rst-flood') ||
    (scope !== 'source' && scope !== 'aggregate') ||
    !hasString(payload, 'source') ||
    !hasString(payload, 'destination') ||
    !isFiniteNumber(payload['timestamp']) ||
    !isFiniteNumber(payload['windowMs']) ||
    !isFiniteNumber(payload['synCount']) ||
    !isFiniteNumber(payload['synRate']) ||
    !isFiniteNumber(payload['completedCount']) ||
    !isFiniteNumber(payload['unansweredCount']) ||
    !isFiniteNumber(payload['unansweredRatio']) ||
    !isFiniteNumber(payload['completionRatio']) ||
    !isFiniteNumber(payload['distinctPorts']) ||
    !isFiniteNumberArray(payload['ports']) ||
    !isFiniteNumber(payload['rstCount']) ||
    !isFiniteNumber(payload['rstRate']) ||
    !isFiniteNumber(payload['establishedRsts'])
  ) {
    return null;
  }
  return {
    kind,
    scope,
    source: payload['source'] as string,
    destination: payload['destination'] as string,
    timestamp: payload['timestamp'] as number,
    windowMs: payload['windowMs'] as number,
    synCount: payload['synCount'] as number,
    synRate: payload['synRate'] as number,
    completedCount: payload['completedCount'] as number,
    unansweredCount: payload['unansweredCount'] as number,
    unansweredRatio: payload['unansweredRatio'] as number,
    completionRatio: payload['completionRatio'] as number,
    distinctPorts: payload['distinctPorts'] as number,
    ports: payload['ports'],
    rstCount: payload['rstCount'] as number,
    rstRate: payload['rstRate'] as number,
    establishedRsts: payload['establishedRsts'] as number,
  };
}

export function parseReassemblyEvent(payload: unknown): ReassemblyEvent | null {
  if (!isRecord(payload)) return null;
  const kind = payload['kind'];
  if (
    (kind !== 'gap-opened' &&
      kind !== 'gap-filled' &&
      kind !== 'gap-abandoned' &&
      kind !== 'bytes-reassembled' &&
      kind !== 'sack-gap') ||
    !hasString(payload, 'connectionId') ||
    !hasString(payload, 'from') ||
    !isFiniteNumber(payload['timestamp']) ||
    !isFiniteNumber(payload['seq']) ||
    !isFiniteNumber(payload['end']) ||
    !isFiniteNumber(payload['bytes'])
  ) {
    return null;
  }
  return {
    kind,
    connectionId: payload['connectionId'] as string,
    from: payload['from'] as string,
    timestamp: payload['timestamp'] as number,
    seq: payload['seq'] as number,
    end: payload['end'] as number,
    bytes: payload['bytes'] as number,
    traceId: hasString(payload, 'traceId') ? (payload['traceId'] as string) : undefined,
    path: hasString(payload, 'path') ? (payload['path'] as string) : undefined,
  };
}

export function parseLoadEvent(payload: unknown): LoadReportEvent | null {
  if (!isRecord(payload)) return null;
  const phase = payload['phase'];
  if (phase !== 'progress' && phase !== 'final') return null;
  const latency = payload['latency'];
  if (
    !hasString(payload, 'label') ||
    !hasString(payload, 'target') ||
    !hasString(payload, 'startedAt') ||
    !isFiniteNumber(payload['requests']) ||
    !isFiniteNumber(payload['ok']) ||
    !isFiniteNumber(payload['errors']) ||
    !isFiniteNumber(payload['errorRate']) ||
    !isFiniteNumber(payload['requestsPerSecond']) ||
    !isFiniteNumber(payload['bytesIn']) ||
    !isFiniteNumber(payload['bytesOut']) ||
    !isFiniteNumber(payload['clockOffsetMs']) ||
    !isRecord(latency) ||
    !isFiniteNumber(latency['count']) ||
    !isFiniteNumber(latency['minUs']) ||
    !isFiniteNumber(latency['meanUs']) ||
    !isFiniteNumber(latency['p50Us']) ||
    !isFiniteNumber(latency['p90Us']) ||
    !isFiniteNumber(latency['p99Us']) ||
    !isFiniteNumber(latency['maxUs'])
  ) {
    return null;
  }
  return {
    phase,
    label: payload['label'] as string,
    target: payload['target'] as string,
    startedAt: payload['startedAt'] as string,
    requests: payload['requests'] as number,
    ok: payload['ok'] as number,
    errors: payload['errors'] as number,
    errorRate: payload['errorRate'] as number,
    requestsPerSecond: payload['requestsPerSecond'] as number,
    bytesIn: payload['bytesIn'] as number,
    bytesOut: payload['bytesOut'] as number,
    clockOffsetMs: payload['clockOffsetMs'] as number,
    latency: {
      count: latency['count'] as number,
      minUs: latency['minUs'] as number,
      meanUs: latency['meanUs'] as number,
      p50Us: latency['p50Us'] as number,
      p90Us: latency['p90Us'] as number,
      p99Us: latency['p99Us'] as number,
      maxUs: latency['maxUs'] as number,
    },
  };
}
