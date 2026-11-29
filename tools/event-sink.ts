export interface EventSink {
  publish(channel: string, payload: unknown): void;
  close(): Promise<void>;
}

const pending = new Set<Promise<void>>();

export function createEventSink(): EventSink {
  const raw = (process.env.DEMO_EVENT_URL ?? '').trim();
  if (raw === '') {
    return { publish: () => undefined, close: async () => undefined };
  }

  const endpoint = `${raw.replace(/\/+$/, '')}/api/demo-events`;
  const token = (process.env.DEMO_INGEST_TOKEN ?? '').trim();

  return {
    publish(channel, payload) {
      const task = fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token === '' ? {} : { 'x-demo-token': token }),
        },
        body: JSON.stringify({ channel, payload }),
      })
        .then((response) => {
          if (!response.ok) {
            console.error(`demo event ingest failed: ${response.status}`);
          }
        })
        .catch((error: unknown) => {
          console.error(`demo event ingest failed: ${String(error)}`);
        })
        .finally(() => {
          pending.delete(task);
        });
      pending.add(task);
    },
    async close() {
      await Promise.all([...pending]);
    },
  };
}
