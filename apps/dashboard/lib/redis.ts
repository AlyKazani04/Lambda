import { Redis } from 'ioredis';

let reader: Redis | null = null;
let publisher: Redis | null = null;

export function getPublisher(): Redis {
  if (publisher === null) {
    publisher = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    publisher.on('error', (err) => {
      console.error(`redis publisher: ${err.message}`);
    });
  }
  return publisher;
}

export async function publisherReady(): Promise<void> {
  const client = getPublisher();
  if (client.status === 'ready') return;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      client.off('ready', onReady);
      client.off('error', onError);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('redis publisher not ready'));
    }, 3000);
    client.once('ready', onReady);
    client.once('error', onError);
  });
}

/**
 * Shared connection for ordinary commands (LRANGE, INFO). A subscriber
 * connection cannot run ordinary commands, so the bridge keeps a separate one.
 */
export function getReader(): Redis {
  if (reader === null) {
    reader = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
    });
    reader.on('error', (err) => {
      console.error(`redis reader: ${err.message}`);
    });
  }
  return reader;
}
