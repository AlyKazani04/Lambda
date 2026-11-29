import {
  ANOMALY_CHANNEL,
  ANOMALY_HISTORY_KEY,
  FRAME_CHANNEL,
  FRAME_HISTORY_KEY,
  RETRANSMIT_CHANNEL,
  RETRANSMIT_HISTORY_KEY,
  REASSEMBLY_CHANNEL,
  REASSEMBLY_HISTORY_KEY,
  RTT_CHANNEL,
  RTT_HISTORY_KEY,
  SLOWLORIS_CHANNEL,
  SLOWLORIS_HISTORY_KEY,
  SNI_ROUTE_CHANNEL,
  SNI_ROUTE_HISTORY_KEY,
  TCP_CHANNEL,
  TCP_HISTORY_KEY,
  TCP_STATE_CHANNEL,
  TCP_STATE_HISTORY_KEY,
} from 'shared-types';

import { getPublisher, publisherReady } from '../../../lib/redis';

const HISTORY_KEYS: Record<string, string> = {
  [FRAME_CHANNEL]: FRAME_HISTORY_KEY,
  [TCP_CHANNEL]: TCP_HISTORY_KEY,
  [TCP_STATE_CHANNEL]: TCP_STATE_HISTORY_KEY,
  [RTT_CHANNEL]: RTT_HISTORY_KEY,
  [RETRANSMIT_CHANNEL]: RETRANSMIT_HISTORY_KEY,
  [SLOWLORIS_CHANNEL]: SLOWLORIS_HISTORY_KEY,
  [SNI_ROUTE_CHANNEL]: SNI_ROUTE_HISTORY_KEY,
  [ANOMALY_CHANNEL]: ANOMALY_HISTORY_KEY,
  [REASSEMBLY_CHANNEL]: REASSEMBLY_HISTORY_KEY,
};

function historyLimit(): number {
  const value = Number(process.env.HISTORY_LIMIT ?? 10_000);
  return Number.isInteger(value) && value > 0 ? value : 10_000;
}

export async function POST(request: Request): Promise<Response> {
  const expectedToken = process.env.DEMO_INGEST_TOKEN;
  if (expectedToken && request.headers.get('x-demo-token') !== expectedToken) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== 'object' || body === null) {
    return Response.json({ ok: false, error: 'invalid_body' }, { status: 400 });
  }

  const record = body as { events?: unknown };
  const events = Array.isArray(record.events) ? record.events : [body];
  let publisher;
  try {
    await publisherReady();
    publisher = getPublisher();
  } catch {
    return Response.json({ ok: false, error: 'redis_unavailable' }, { status: 503 });
  }
  const limit = historyLimit();
  let accepted = 0;

  for (const item of events) {
    if (typeof item !== 'object' || item === null) continue;
    const event = item as { channel?: unknown; payload?: unknown };
    if (typeof event.channel !== 'string') continue;
    const key = HISTORY_KEYS[event.channel];
    if (key === undefined) continue;
    const message = JSON.stringify(event.payload ?? null);
    await publisher.publish(event.channel, message);
    await publisher.lpush(key, message);
    await publisher.ltrim(key, 0, limit - 1);
    accepted += 1;
  }

  return Response.json({ ok: true, accepted });
}
