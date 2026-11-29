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
