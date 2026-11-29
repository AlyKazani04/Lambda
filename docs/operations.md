# Operations and deployment

This document covers the day-to-day mechanics of running Lambda: starting the
stack, configuring a machine, reading CI output and avoiding the traps that make
a test run look like a parser bug. The system design and the L7/L4 analysis are
in the [README](../README.md), [docs/l7-proxy.md](./l7-proxy.md) and
[docs/l4-pipeline.md](./l4-pipeline.md).

## Getting started

```bash
pnpm install
cp .env.example .env
./up.sh
```

`./up.sh` is the supported one-command path: it checks `.env`, the Docker
daemon, the required ports and the capture interface, brings the stack up with
three stub replicas, waits for `/health` and the collector endpoints, then
applies netem. `./down.sh` reverses that — netem first, then containers. Both
scripts are thin wrappers around `tools/harness.mjs`; `./up.sh --help` prints
every flag.

## Toolchain and ports

| Item             | Value                                                     |
| ---------------- | --------------------------------------------------------- |
| Package manager  | `pnpm` — pinned to `12.6.0` in `package.json` (`packageManager` and `devEngines`) |
| Node             | major version `26` (`.nvmrc`; `engines.node: >=26`)         |
| Proxy            | `:8080` HTTP, `:8443` optional TLS gateway                 |
| Stub             | `:3001`, with host ports `3001-3003` for three replicas     |
| Dashboard        | `:3000`                                                    |
| Redis            | `:6379` on the compose network only                        |

The base `docker-compose.yml` binds the proxy and dashboard to `127.0.0.1`.
Exposure to another machine is an explicit overlay choice, not the default —
see [Cross-machine testing traps](#cross-machine-testing-traps) and
[docs/cross-machine-runbook.md](./cross-machine-runbook.md).

## Docker access caveat

`pnpm infra:up` runs `docker compose up -d --scale stub=3` **without `sudo`**.
On a machine where the user is not in the `docker` group it fails with
`permission denied ... /var/run/docker.sock`. Until that is settled, start the
stack with `sudo docker compose up -d` (or `SUDO=1 ./up.sh`, which prefixes the
Docker and `tc` calls with `sudo`), or fix the socket permissions on the host.
The same applies to `pnpm infra:down` and `pnpm infra:logs`.

## Watch mode

```bash
sudo docker compose -f docker-compose.yml -f compose.dev.yml up --build
```

`compose.dev.yml` is an explicit overlay — it is deliberately *not* named
`compose.override.yml`, which Compose auto-loads for every command including
the CI smoke test. Only `apps/proxy/src` and `apps/stub/src` are bind-mounted;
`tsx watch` restarts those two services on a source edit. node_modules and
`shared-types/dist` stay image-owned.

The dashboard stays on its production build: `server.ts` owns the `/ws`
upgrade, so `next dev` cannot run behind it. If file events do not cross the
Docker Desktop mount on macOS, restart the affected container manually —
verify watch behaviour before relying on it.

The overlay tags its images `lambda/proxy:local-dev` and
`lambda/stub:local-dev` rather than reusing the production `:dev` tags, so a
plain `sudo docker compose up -d` afterwards starts the production build
without `--build` or a cache clear. Dockerfile installs are keyed on manifests
and use BuildKit cache mounts, so a source edit does not trigger a fresh
`pnpm install` in either stage.

## Environment variables that matter

`.env` holds machine-specific config; start from `.env.example`. Redis has no
authentication and no TLS, so keep it on the compose network.

| Variable | Notes |
| -------- | ----- |
| `CAPTURE_IFACE` | Physical, host-only capture NIC — never `lo`. `tools/capture-check.sh` and host `tshark` use it. Compose clears it inside the proxy container because the host NIC is not visible there. |
| `PROXY_PORT`, `STUB_PORT`, `DASHBOARD_PORT` | Change only if a port is genuinely taken. |
| `REDIS_URL` | Defaults to `redis://redis:6379` under compose; override for host-side replay tools. Not published to the host or LAN. |
| `UPSTREAM_HOST`, `UPSTREAM_PORT`, `UPSTREAM_INSTANCES` | Upstream discovery and the cap on resolved instances; the cap must be at least the replica count. `UPSTREAM_TARGETS` and `UPSTREAM_TARGETS_<GROUP>` pin specific instances. |
| `ROUTES` | Optional JSON array of `{ prefix, group }`; the built-in default routes `/api` and `/timeline` to the stub. |
| `PROXY_HOST` | Defaults to `0.0.0.0`; loopback binds are unreachable from the second laptop. |
| `HISTORY_LIMIT` | Length of the capped Redis frame history (default `10000`). |
| `SLOWLORIS_ENABLED` and `SLOWLORIS_{TTFB,HEADERS,BODY,IDLE}_MS` | Progress-based stall detection, on by default. Keep thresholds above the netem path latency; see [docs/l7-proxy.md](./l7-proxy.md). |
| `PROXY_EXPORT_URL` | Where the dashboard requests a `.pcap`: `http://127.0.0.1:8080` on the host, `http://proxy:8080` in compose. |
| `TLS_*` | TLS termination and SNI routing are off by default. Generate certs with `tools/generate-certs.sh` first; see [docs/a8-tls-verification.md](./a8-tls-verification.md). |
| `DASHBOARD_SERVICES` | JSON array of services shown live on the dashboard; compose overrides it with service names. |
| `ANOMALY_*` | Passive detection thresholds; defaults and tuning evidence are in [docs/l4-pipeline.md](./l4-pipeline.md). |

## Storage model

There is no database in v1. Recent history lives in a capped Redis list —
`LPUSH frames <json>` followed by `LTRIM frames 0 <HISTORY_LIMIT>` — which
cannot grow without bound. Postgres was cut deliberately (issue #5). Redis is
exposed only on the compose network: no published port, no authentication, no
TLS. Aggregates from the load generator go over HTTP and are a logging sink,
not a dashboard panel.

## Commands

| Command | Purpose |
| ------- | ------- |
| `pnpm install` | Install workspace dependencies. |
| `pnpm typecheck` | Typecheck all packages. |
| `pnpm build` | Build all packages; required before running the load generator. |
| `pnpm lint` | Lint all packages. |
| `pnpm test` | Unit tests (pure functions; no capture privileges). |
| `pnpm infra:up` / `pnpm infra:down` | Start/stop Docker services with three stub replicas (**needs `sudo`** — see above). |
| `pnpm infra:logs` | Follow compose logs. |
| `./up.sh` / `./down.sh` | Full-stack harness: preflight, healthchecks, collector URLs, netem, teardown. |
| `pnpm stack:up` / `pnpm stack:down` | Aliases for `./up.sh` and `./down.sh`. |
| `pnpm test:harness` | Unit-test the harness and both `capture-check.sh` outcomes. |
| `node stress-test/dist/index.js` | Load generator; pass `--target http://<laptop-a>:8080` on the second laptop and `--collector http://<laptop-a>:3000/api` to ship reports. |
| `tools/handshake-replay.sh` | Replay a pcap through the B3 handshake path without capture privileges. |
| `tools/tcp-replay.sh` | Replay a pcap through the parser and publish L4 metadata to the dashboard TCP tab. |
| `tools/state-replay.sh` | Replay a pcap through the B6 TCP state machine. |
| `tools/rtt-replay.sh` | Replay a pcap through the B5 RTT estimator. |
| `tools/retransmit-replay.sh` | Replay a pcap through B4 retransmission detection. |
| `tools/anomaly-attack.sh` / `tools/anomaly-replay.sh` | Generate B10 attack traces or replay a capture through anomaly detection. |
| `tools/slowloris-attack.sh` | Exercise the A4 watchdog (`--mode headers|body|idle|trickle`). |
| `tools/validate-parser.sh` | Differential parser validation against tshark; see [docs/parser-validation.md](./parser-validation.md). |
| `pnpm --filter proxy exec tsx ../../tools/pcap-selftest.ts` / `tools/pcap-verify.sh` | Write and verify a synthetic pcap without a capture device. |
| `tools/netem-up.sh` / `tools/netem-down.sh` | Apply/remove link shaping on the physical NIC. |
| `tools/generate-certs.sh` | Create local TLS material for A8; keys are gitignored. Set `CERT_DIR` to write elsewhere. |
| `./demo.sh` / `pnpm demo` | Menu-driven walkthrough of every demo scenario; Up/Down and Enter to select. |

For an evaluator, start with `./demo.sh`. It lists the available scenarios,
checks prerequisites (stack, build, certificates), runs the selected one and
prints what to look at. The TLS scenario writes certificates to a temporary
directory so a root-owned `certs/` cannot block it.

Every scenario runs against the existing Compose network; none of them needs a
new container, a host Redis listener, a dashboard rebuild, or sudo. The demo
resolves its endpoints at startup: it tries `127.0.0.1`, `TAILSCALE_IP` (or
`tailscale ip -4`), then the detected LAN IP, and prints the proxy/dashboard
URLs it selected. `./up.sh --remote` publishes only on the Tailscale IP, so the
demo follows that address automatically; `./up.sh --lan` publishes on
`0.0.0.0` and loopback still works. Override with `DEMO_PROXY_URL` and
`DEMO_DASHBOARD_URL` when needed.

The slowloris scenario attacks the resolved proxy address with a 16s header
interval, just above its 15s default `SLOWLORIS_HEADERS_MS`, so the real proxy
publishes the kill event to the same Redis channels the dashboard reads. A
trickle control run at 200ms is not killed: once it survives past the threshold,
the proxy logs one `slowloris phase=headers reason=progress_rearmed` line per
connection. That is a benign progress event, not a timeout, so it appears in the
proxy log rather than the Slowloris dashboard tab.

Replay scenarios publish directly to the Compose Redis from the host. Redis is
`expose`-only, so the tools discover it on the local Docker bridge (for example
`172.18.0.2:6379`) by scanning the first addresses of `docker0`/`br-*` and
`127.0.0.1`. Set `REDIS_URL` to override discovery. The optional
`POST /api/demo-events` route is retained for setups where direct Redis access
is blocked; it needs a dashboard rebuild before it exists in a running stack,
so the demo does not use it by default. Set `DEMO_EVENT_URL` to opt in.
Handshake replay, TLS wire verification and parser validation remain
console-only; the menu says so explicitly. Load reports are no longer a logging
sink: the demo passes `--collector <dashboard>/api`, the dashboard publishes
them to the `load` channel, shows the latest run on Overview, and writes a
headline line to the container log. Rebuild the dashboard image to pick this up
in a running Compose stack.

Full verification recipes belong to
[docs/l4-pipeline.md](./l4-pipeline.md),
[docs/parser-validation.md](./parser-validation.md) and
[docs/a8-tls-verification.md](./a8-tls-verification.md).

## Continuous integration

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests to any
branch; superseded runs on the same branch are cancelled.

- **`verify`** — `pnpm install --frozen-lockfile`, typecheck, build, lint and
  **unit tests**. The test step is active: the parser, RTT estimator and
  reassembly buffer are pure functions over known inputs, so they need neither
  `CAP_NET_RAW` nor a live interface.
- **`docker`** — copies `.env.example` to `.env`, runs
  `docker compose config --quiet`, builds the three images with `buildx bake`
  (GHA cache, with a fallback to `main`), starts the stack with
  `docker compose up -d --wait --wait-timeout 90 --scale stub=3`, asserts three
  stub replicas and `/health` on `8080`, `3001`, `3002`, `3003`, asserts the
  proxy container runs as non-root, and asserts libpcap exists in the runtime
  image. Logs are dumped on failure and containers are always torn down.

The `docker` job exists because the TypeScript job is blind to container
problems: a musl/glibc mismatch, a missing `pnpm install`, or a build context
that cannot reach `pnpm-lock.yaml` build fine locally and only fail in the
image.

`.github/workflows/codeql.yml` runs CodeQL security scanning for
JavaScript/TypeScript on pushes to `main`, on pull requests and on a weekly
schedule (Monday 04:27 UTC). CI deliberately does **not** run live pcap capture
(no `CAP_NET_RAW` on hosted runners) and does not exercise port-forwarded or
`NET_ADMIN` behaviour beyond the smoke test — the capability grant is asserted
by container state, not by running `tc`.

`--frozen-lockfile` means a PR that edits `package.json` without regenerating
`pnpm-lock.yaml` will fail; commit the lockfile alongside dependency changes.
A workspace package with zero dependencies gets no `importers[...]` entry and
also fails `--frozen-lockfile`, so every workspace package needs at least one
devDependency.

## Dependency notes

- `@audc/pcap` provides the libpcap bindings. It compiles from source for the
  current Node ABI, so a compiler toolchain must be present *before*
  `pnpm install` — GitHub-hosted ubuntu runners ship one, and the proxy
  Dockerfile installs it in the base stage. Build approval comes from
  `allowBuilds: '@audc/pcap': true` in `pnpm-workspace.yaml` (`esbuild` is
  allowed there too).
- TypeScript stays on `~5.9`; `typescript-eslint` does not yet support TS 7.

## Cross-machine testing traps

The short version is below. The full two-laptop procedure, prerequisites and
acceptance checklist are in [docs/cross-machine-runbook.md](./cross-machine-runbook.md).

- **Capture in the Docker deployment.** The proxy container's netns has only
  `eth0`/`lo`, so `CAPTURE_IFACE=wlp0s20f3` does not exist there; Compose clears
  it and capture starts disabled with one informational line. The container
  also runs with `CapEff=0`, so `cap_add: NET_ADMIN` is inert and libpcap cannot
  open a packet socket. The live handshake publisher prints nothing, the pcap
  writer never opens, and a `.pcap` left on the host is stale. Capture on the
  host physical NIC, then replay the file.
- **Host capture + replay.** `tshark -i "$CAPTURE_IFACE" -f 'tcp port 8080' -F pcap -w /tmp/lan.pcap -a duration:45` on A, drive traffic from B, then `tools/handshake-replay.sh /tmp/lan.pcap`. `dumpcap`/`tshark` can capture unprivileged here because `dumpcap` carries `cap_net_raw=eip` and is `setgid wireshark`. Replay tools accept microsecond and nanosecond pcaps in both byte orders.
- **Loopback.** Traffic to A's own IP is delivered over `lo` and never touches
  the WiFi NIC, so a local `curl` produces an empty capture. The traffic must
  come from B.
- **netem scope.** `netem-up.sh` shapes the whole physical interface, not one
  flow. It is egress-only: the `wan` profile adds ~20 ms to one leg, so expect
  an RTT near 20 ms, not 40 ms. Every interface has a default qdisc (`mq` on a
  physical NIC); `netem-down.sh` removes only the netem qdisc. The `lossy`
  profile will degrade an interactive SSH session — always run `netem-down.sh`
  afterwards.
- **Default target.** The load generator defaults to `http://127.0.0.1:3001`
  (the stub). On B with a blank `--target` it aims at B's own loopback and
  reports 100% transport errors within seconds. Always pass
  `--target http://<laptop-a>:8080`. Set
  `--collector http://<laptop-a>:3000/api` as well; the base URL must expose
  `/time` and `/aggregates`, so the bare dashboard root returns 404s. Without a
  collector the clock offset is `unavailable` and no aggregates are shipped.
- **Exposing the proxy.** The base compose file binds `:8080` and `:3000` to
  `127.0.0.1`. Use `./up.sh --remote` with `compose.tailscale.yml` (Tailscale
  IP) or `./up.sh --lan` with `compose.lan-harness.yml` (`0.0.0.0`); the
  machine-local, gitignored `compose.lan.yml` is another manual override.
  Verify with `ss -tlnp | grep 8080` and `curl -sS -m 5 http://<laptop-a>:8080/health`.
  If that fails, check ufw first (`DEFAULT_FORWARD_POLICY=DROP`; allow
  `8080/tcp` if needed), then client isolation on university WiFi — ICMP may
  pass while TCP is blocked, in which case use Tailscale or a hotspot.
- **Evidence of a loopback-bound run.** With the proxy still on loopback,
  `/health` reported 1494 api and 996 timeline selections — exactly a 2484-request
  local smoke run plus six manual curls. Zero off-box requests reached the
  proxy. That is the expected state before a remote overlay is applied.

## Related documentation

- [docs/l7-proxy.md](./l7-proxy.md) — L7 request path, routing and slowloris.
- [docs/l4-pipeline.md](./l4-pipeline.md) — capture and the L4 analysers.
- [docs/performance.md](./performance.md) — load generator and measurements.
- [docs/cross-machine-runbook.md](./cross-machine-runbook.md) — two-laptop rig.
- [docs/parser-validation.md](./parser-validation.md) — tshark differential check.
- [docs/a8-tls-verification.md](./a8-tls-verification.md) — TLS and SNI verification.
