export type AnomalyKind = 'port-scan' | 'syn-flood' | 'rst-flood';
export type AnomalyScope = 'source' | 'aggregate';

export interface AnomalyEvent {
  kind: AnomalyKind;
  scope: AnomalyScope;
  source: string;
  destination: string;
  timestamp: number;
  windowMs: number;
  synCount: number;
  synRate: number;
  completedCount: number;
  unansweredCount: number;
  unansweredRatio: number;
  completionRatio: number;
  distinctPorts: number;
  ports: number[];
  rstCount: number;
  rstRate: number;
  establishedRsts: number;
}

export interface AnomalyThresholds {
  windowMs: number;
  minDistinctPorts: number;
  minUnansweredRatio: number;
  minSynRate: number;
  minAggregateSynRate: number;
  maxCompletionRatio: number;
  minRstCount: number;
  minRstRate: number;
  minAggregateRstRate: number;
}

export const DEFAULT_ANOMALY_THRESHOLDS: AnomalyThresholds = {
  windowMs: 5_000,
  minDistinctPorts: 16,
  minUnansweredRatio: 0.8,
  minSynRate: 4_000,
  minAggregateSynRate: 10_000,
  maxCompletionRatio: 0.2,
  minRstCount: 20,
  minRstRate: 8,
  minAggregateRstRate: 40,
};
