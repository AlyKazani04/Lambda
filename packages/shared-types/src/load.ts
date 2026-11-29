export type LoadReportPhase = 'progress' | 'final';

export interface LoadLatency {
  count: number;
  minUs: number;
  meanUs: number;
  p50Us: number;
  p90Us: number;
  p99Us: number;
  maxUs: number;
}

export interface LoadReportEvent {
  phase: LoadReportPhase;
  label: string;
  target: string;
  startedAt: string;
  requests: number;
  ok: number;
  errors: number;
  errorRate: number;
  requestsPerSecond: number;
  bytesIn: number;
  bytesOut: number;
  clockOffsetMs: number;
  latency: LoadLatency;
}
