#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLanIp } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP = process.env.TMPDIR ?? '/tmp';

function runShell(command) {
  console.log(`\n  $ ${command}`);
  const result = spawnSync('bash', ['-lc', `set -o pipefail; ${command}`], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.log(`\n  ! exited ${result.status ?? 'signal'}`);
    return false;
  }
  return true;
}

function healthy(url) {
  return spawnSync('curl', ['-sf', '--max-time', '3', url], { stdio: 'ignore' }).status === 0;
}

function detectTailscaleIp() {
  const result = spawnSync('tailscale', ['ip', '-4'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? (result.stdout.trim().split('\n')[0] ?? '').trim() : '';
}

function endpointCandidates(port) {
  const key = port === 8080 ? 'DEMO_PROXY_URL' : 'DEMO_DASHBOARD_URL';
  const override = (process.env[key] ?? '').trim();
  if (override !== '') return [override.replace(/\/+$/, '')];
  const hosts = ['127.0.0.1'];
  const tailscale = (process.env.TAILSCALE_IP ?? '').trim() || detectTailscaleIp();
  if (tailscale !== '') hosts.push(tailscale);
  const lan = (process.env.LAN_IP ?? '').trim() || (detectLanIp() ?? '');
  if (lan !== '' && lan !== '127.0.0.1') hosts.push(lan);
  return [...new Set(hosts)].map((host) => `http://${host}:${port}`);
}

function resolveEndpoint(port, healthPath) {
  const candidates = endpointCandidates(port);
  const found = candidates.find((base) => healthy(`${base}${healthPath}`));
  return found ?? candidates[0];
}

const proxyBase = resolveEndpoint(8080, '/health');
const dashboardBase = resolveEndpoint(3000, '/api/time');

function ensureStack() {
  if (healthy(`${proxyBase}/health`)) return true;
  console.log(`\n  Stack is not reachable at ${proxyBase}.`);
  console.log('  Expected: ./up.sh --netem off (loopback), ./up.sh --lan, or ./up.sh --remote.');
  console.log('  Set DEMO_PROXY_URL/DEMO_DASHBOARD_URL if the published address is different.');
  return false;
}

function eventEnv() {
  const dashboard = (process.env.DEMO_EVENT_URL ?? '').trim();
  if (dashboard === '') return '';
  const token = (process.env.DEMO_INGEST_TOKEN ?? '').trim();
  return `DEMO_EVENT_URL=${shellQuote(dashboard)} ${token === '' ? '' : `DEMO_INGEST_TOKEN=${shellQuote(token)} `}`;
}

function ensureBuild() {
  if (existsSync(path.join(ROOT, 'stress-test/dist/index.js'))) return true;
  console.log('\n  stress-test/dist is missing. Building all packages...');
  return runShell('pnpm build');
}

const shellQuote = (value) => JSON.stringify(value);

function ensureCerts() {
  const dir = path.join(TMP, 'lambda-demo-certs');
  const files = [
    'secure.example.pem',
    'secure.example-key.pem',
    'tunnel.example.pem',
    'tunnel.example-key.pem',
  ].map((name) => path.join(dir, name));
  if (files.every((file) => existsSync(file))) return dir;
  console.log('\n  Demo certificates are missing. Generating them...');
  if (!runShell(`CERT_DIR=${shellQuote(dir)} bash tools/generate-certs.sh`)) return null;
  return files.every((file) => existsSync(file)) ? dir : null;
}

function slowlorisDemo() {
  if (!ensureStack()) return false;
  const target = new URL(proxyBase);
  console.log(`\n  Attacking the running proxy at ${proxyBase} with its default 15s header timeout.`);
  console.log('  Its events go to the same Redis/dashboard as normal traffic.');
  return runShell(`tools/slowloris-attack.sh --host ${shellQuote(target.hostname)} --port ${target.port || '80'} --mode headers --interval 16000 --duration 18000`)
    && runShell(`tools/slowloris-attack.sh --host ${shellQuote(target.hostname)} --port ${target.port || '80'} --mode trickle --interval 200 --duration 4000`);
}

const scenarios = [
  {
    title: 'Reverse proxy + round-robin',
    proves: 'Routes /api/* to three stub replicas and advances selection counters.',
    look: 'Dashboard Overview/Frames; /health shows upstreams[].instances[].selections',
    run() {
      if (!ensureStack()) return false;
      return runShell(`for i in $(seq 1 12); do curl -s -o /dev/null -w "%{http_code} " ${proxyBase}/api/small; done; echo`)
        && runShell(`curl -sS ${proxyBase}/health`);
    },
  },
  {
    title: 'Frame logging + trace correlation',
    proves: 'X-Request-ID is honoured, propagated upstream and echoed back.',
    look: 'Response x-request-id header; Dashboard -> Frames shows demo-trace-1',
    run() {
      if (!ensureStack()) return false;
      return runShell(`curl -sS -D - -o /dev/null -H 'X-Request-ID: demo-trace-1' ${proxyBase}/api/small`);
    },
  },
  {
    title: 'Slowloris detection (live)',
    proves: 'Stalled headers are killed; a steady trickle is allowed to finish.',
    look: 'Attack exit codes; Dashboard -> Slowloris shows the kill event',
    run: slowlorisDemo,
  },
  {
    title: 'L4 packet analysis (replay to dashboard)',
    proves: 'Replays committed pcaps; publishes RTT/retransmit/state events to the dashboard.',
    look: 'Per-packet lines; Dashboard TCP/RTT/Retransmits/Connections (handshake analyser is console-only)',
    async run() {
      if (!ensureStack()) return false;
      const env = eventEnv();
      return [
        'tools/handshake-replay.sh tools/parser-fixtures/loopback-real.pcap',
        `${env}tools/tcp-replay.sh tools/parser-fixtures/loopback-real.pcap`,
        `${env}tools/rtt-replay.sh tools/parser-fixtures/options.pcap`,
        `${env}tools/retransmit-replay.sh tools/parser-fixtures/retransmit.pcap`,
        `${env}tools/state-replay.sh tools/parser-fixtures/reset.pcap`,
      ].map(runShell).every(Boolean);
    },
  },
  {
    title: 'Anomaly detection',
    proves: 'Port scan, SYN flood and RST flood are detected from deterministic pcaps.',
    look: 'Three PASS lines; Dashboard -> Anomalies',
    async run() {
      if (!ensureStack()) return false;
      return runShell(`${eventEnv()}tools/anomaly-attack.sh all`);
    },
  },
  {
    title: 'TLS / SNI routing',
    proves: 'Decrypt and passthrough routes both reach their upstreams correctly.',
    look: 'A8 VERIFIED line. Console-only; live TLS frames require TLS_ENABLED=true in compose.',
    run() {
      const certDir = ensureCerts();
      if (!certDir) return false;
      return runShell(`cd apps/proxy && TLS_VERIFY_CERT_DIR=${shellQuote(certDir)} node --import tsx ../../tools/tls-verify.ts`);
    },
  },
  {
    title: 'Load generation + performance',
    proves: 'Closed-loop generator reports throughput and latency percentiles.',
    look: 'Overview -> Latest stress run; dashboard container logs; req/p50/p99 summary',
    run() {
      if (!ensureStack()) return false;
      if (!ensureBuild()) return false;
      return runShell(
        `node stress-test/dist/index.js --target ${proxyBase} --duration 30000 --concurrency 64 --ramp 5000 ` +
        `--collector ${shellQuote(`${dashboardBase}/api`)} --label demo-load --report-interval 5000`,
      );
    },
  },
  {
    title: 'Parser + pcap validation',
    proves: 'The hand-written parser matches tshark on committed fixtures.',
    look: 'docs/parser-validation.md updated; pcap-verify PASS lines. Console/doc-only.',
    run() {
      const parser = runShell('tools/validate-parser.sh');
      const pcap = runShell('tools/pcap-verify.sh tools/parser-fixtures/loopback-real.pcap');
      console.log('\n  Note: GET /api/export.pcap returns bytes only when live capture is enabled.');
      return parser && pcap;
    },
  },
];

const menuItems = [
  ...scenarios.map((scenario, index) => ({ ...scenario, index })),
  {
    title: 'Full guided tour',
    proves: 'Runs every scenario above in order.',
    look: 'All of the above, in sequence',
    async run() {
      let allOk = true;
      for (let i = 0; i < scenarios.length; i += 1) {
        console.log(`\n  === ${i + 1}. ${scenarios[i].title} ===`);
        const ok = await scenarios[i].run();
        console.log(`\n  Look at: ${scenarios[i].look}`);
        allOk = allOk && ok;
      }
      return allOk;
    },
  },
  { title: 'Quit', proves: 'Exit the demo menu.', look: '', run: () => true },
];

function renderPlain() {
  console.log('\n  Lambda - interactive demo\n');
  console.log(`  proxy: ${proxyBase}    dashboard: ${dashboardBase}\n`);
  menuItems.forEach((item, index) => console.log(`  ${index}. ${item.title}`));
  console.log('');
}

let pipedAnswers = null;
function nextPipedAnswer() {
  if (pipedAnswers === null) {
    pipedAnswers = readFileSync(0, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }
  return pipedAnswers.shift();
}

function selectScenario() {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      renderPlain();
      const raw = nextPipedAnswer();
      if (raw === undefined) {
        resolve(-1);
        return;
      }
      const n = Number(raw);
      resolve(Number.isInteger(n) && n >= 0 && n < menuItems.length ? n : -1);
      return;
    }

    let index = 0;
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    process.stdout.write('\x1b[?25l');

    const render = () => {
      let out = `\x1b[2J\x1b[H\n  Lambda - interactive demo\n\n`;
      out += `  proxy: ${proxyBase}    dashboard: ${dashboardBase}\n\n`;
      out += '  Up/Down move    Enter select    q or Esc quit\n\n';
      menuItems.forEach((item, i) => {
        const marker = i === index ? '\x1b[36m  > ' : '\x1b[90m    ';
        out += `${marker}${i}. ${item.title}\x1b[0m\n`;
        if (i === index && item.proves) {
          out += `      \x1b[90m${item.proves}\x1b[0m\n`;
        }
      });
      process.stdout.write(`${out}\n`);
    };

    const cleanup = () => {
      stdin.off('keypress', onKey);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\x1b[?25h');
    };

    const onKey = (_str, key) => {
      if (key.name === 'up') {
        index = (index - 1 + menuItems.length) % menuItems.length;
        render();
      } else if (key.name === 'down') {
        index = (index + 1) % menuItems.length;
        render();
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup();
        resolve(index);
      } else if (key.name === 'q' || key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        cleanup();
        resolve(-1);
      }
    };

    render();
    stdin.on('keypress', onKey);
  });
}

function pressAnyKey() {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      resolve();
      return;
    }
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    process.stdout.write('\x1b[?25l\n  Press any key to return to the menu...');
    const done = () => {
      stdin.off('keypress', done);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\x1b[?25h\n');
      resolve();
    };
    stdin.once('keypress', done);
  });
}

async function main() {
  while (true) {
    const index = await selectScenario();
    if (index < 0 || index === menuItems.length - 1) break;
    const item = menuItems[index];
    console.log(`\n  === ${item.title} ===`);
    console.log(`  Proves: ${item.proves}\n`);
    try {
      await item.run();
    } catch (error) {
      console.error(`\n  Scenario error: ${error.message}`);
    }
    console.log(`\n  Look at: ${item.look}`);
    if (index === menuItems.length - 2) break;
    await pressAnyKey();
  }
  console.log('\n  Demo finished.\n');
}

main();
