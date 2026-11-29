import { execFileSync } from 'node:child_process';
import net from 'node:net';

function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(300);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

function addressCandidates(): string[] {
  const candidates = new Set<string>(['127.0.0.1']);
  let output = '';
  try {
    output = execFileSync('ip', ['-4', '-o', 'addr'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [...candidates];
  }

  for (const line of output.split('\n')) {
    if (!/\b(?:docker|br-)/.test(line)) continue;
    const match = line.match(/inet\s+(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)/);
    if (match === null) continue;
    const [, a, b, c, d, prefixText] = match;
    const prefix = Number(prefixText);
    const base = [Number(a), Number(b), Number(c), Number(d)];
    const hostPart = prefix === 16 ? 2 : 1;
    for (let offset = 0; offset < 24; offset += 1) {
      const value = base[0] * 2 ** 24 + base[1] * 2 ** 16 + base[2] * 2 ** 8 + base[3];
      const next = (value & ~((1 << (32 - prefix)) - 1)) + hostPart + offset;
      candidates.add(`${(next >>> 24) & 255}.${(next >>> 16) & 255}.${(next >>> 8) & 255}.${next & 255}`);
    }
  }
  return [...candidates];
}

export async function discoverRedis(): Promise<string> {
  const candidates = addressCandidates();
  const probes = await Promise.all(candidates.map(async (host) => ((await reachable(host, 6379)) ? host : null)));
  const found = probes.find((host): host is string => host !== null);
  return found === undefined ? '' : `redis://${found}:6379`;
}
