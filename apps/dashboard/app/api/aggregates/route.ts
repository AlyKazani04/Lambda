import { NextResponse } from 'next/server';

import { createLoadStore, handleLoadReport, toLoadReportEvent } from '../../../lib/load';
import { getPublisher, publisherReady } from '../../../lib/redis';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const body: unknown = await request.json().catch(() => null);
  if (toLoadReportEvent(body) === null) {
    return NextResponse.json({ ok: false, error: 'invalid_report' }, { status: 400 });
  }

  const configured = Number(process.env.HISTORY_LIMIT ?? 10_000);
  const historyLimit = Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : 10_000;

  try {
    await publisherReady();
    const ok = await handleLoadReport(body, createLoadStore(getPublisher()), { historyLimit });
    if (!ok) {
      return NextResponse.json({ ok: false, error: 'store_failed' }, { status: 502 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error(
      `collector redis unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return NextResponse.json({ ok: false, error: 'collector_unavailable' }, { status: 502 });
  }
}
