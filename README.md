# Lambda (λ)

Lambda is a reverse proxy that does two jobs at once. It forwards HTTP and TLS
traffic to a pool of upstream replicas, and it passively observes the TCP
packets on the wire to explain what the network actually did. A real-time
dashboard joins both views through a request trace ID, so a slow response, a
retransmission, a reset or a gap in the byte stream can be tied back to the
HTTP request that caused it.

Nothing in the observation path modifies traffic. Lambda is a reverse proxy and
a measurement instrument, not an inline firewall.

## What the system does

- Accepts plaintext HTTP on `:8080` and optional TLS on `:8443` with SNI routing.
- Routes by path prefix to an upstream group and round-robins across every
  resolved instance in that group.
- Streams request and response bodies without buffering them.
- Watches client sockets for slowloris-style stalls using progress-based timers.
- Captures packets from a physical NIC, decodes Ethernet/IPv4/TCP, and runs
  independent analysers for handshake timing, RTT, retransmissions, TCP state,
  byte-stream reassembly and passive anomaly detection.
- Publishes compact events to Redis; the dashboard subscribes to those channels
  and backfills capped history on connect.
- Ships a load generator that measures latency distributions instead of
  averages, so reported throughput numbers can be reproduced.

## System at a glance

```mermaid
flowchart LR
    Client[Client / load generator] -->|HTTP :8080| Proxy[Lambda proxy]
    Client -->|TLS :8443, SNI| Gateway[TLS gateway]
    Gateway -->|decrypt| Proxy
    Gateway -->|passthrough| Upstream

    Proxy --> Router[Router + upstream pools]
    Router --> Stub1[Upstream 1]
    Router --> Stub2[Upstream 2]
    Router --> Stub3[Upstream N]

    NIC[Physical NIC] -->|libpcap| Capture[Capture + parser]
    Capture --> L4[Handshake / RTT / retransmit / state / reassembly / anomaly]
    Capture --> Recorder[PCAP writer]

    Proxy -->|frames, slowloris| Bus[(Redis pub/sub + capped history)]
    L4 -->|tcp-state, rtt, retransmit, reassembly, anomaly| Bus
    Bus --> Dashboard[Next.js dashboard]
    Recorder --> Dashboard
```

## Two streams, one correlation key

The request path and the packet path are independent by design. HTTP handling
cannot depend on capture privileges, and packet analysis cannot be slowed down
by response streaming. They meet at the dashboard.

| Path | Entry point | What it produces |
| ---- | ----------- | ---------------- |
| L7 request | Incoming socket on `:8080`/`:8443` | Frames, SNI routes, slowloris events, upstream selection logs |
| L4 packet | Raw frames from the capture NIC | Handshake, RTT, retransmit, TCP state, reassembly and anomaly events |

Each request receives a trace ID. The proxy associates it with the client
endpoint, so a TCP reset seen by the packet analyser carries the same trace ID
as the frame log entry for the HTTP request that triggered it.

## L7: request handling

The request path is a small, explicit middleware chain:

1. Optional TLS peeks at SNI, then either decrypts into the ordinary HTTP server
   or pipes raw bytes to a TLS upstream.
2. The router longest-matches the request path against configured prefixes.
3. A per-group round-robin pool selects one upstream instance.
4. The forwarder filters hop-by-hop headers, pipes the request and response, and
   propagates client aborts.
5. The frame recorder publishes request/response metadata; the slowloris
   watchdog owns socket timeouts and publishes reasons when it fires.

Detail and verification commands: [docs/l7-proxy.md](docs/l7-proxy.md).

## L4: packet observation

The capture path is enabled only when `CAPTURE_IFACE` names a physical NIC. Every
captured frame is written to a pcap and handed to the parser, then to each
analyser. All analysers see the same decoded packet; none of them write back to
the network.

| Analyser | Answers |
| -------- | ------- |
| Handshake | Did SYN → SYN-ACK → ACK complete, and how long did each hop take? |
| RTT | What does RFC 6298 smoothing say the round-trip time is? |
| Retransmission | Which segments were sent twice, and was it fast or timeout? |
| TCP state | What state is each endpoint in, and were there illegal transitions? |
| Reassembly | Which bytes arrived out of order, and which gaps were filled or abandoned? |
| Anomaly | Is this a port scan, a SYN flood or an RST flood? |

All analysers keep bounded state. Events are published to separate Redis
channels and rendered as focused dashboard views.

Detail, thresholds and replay commands: [docs/l4-pipeline.md](docs/l4-pipeline.md).

## How a burst of packets moves through Lambda

1. A client opens a connection. If the NIC is being captured, the SYN is decoded
   and the handshake, state and anomaly analysers see it.
2. The HTTP request arrives on `:8080` (or after TLS decryption). The router
   picks an upstream group and the round-robin pool picks an instance.
3. While the body streams, the frame recorder records headers and byte counts;
   the slowloris watchdog re-arms its timer on every received byte.
4. Response packets cross the NIC. RTT samples, retransmissions and sequence
   gaps are identified and published independently of the HTTP response.
5. If the response is chunked, TCP segments may arrive out of order. The
   reassembler buffers them, fills gaps and emits sequence-range events.
6. The HTTP response finishes. Its frame event and the TCP events are now in
   Redis under different channels but share the same connection/trace context.
7. The dashboard receives live events over WebSocket and backfills capped Redis
   history on connect, so a late client still sees recent activity.

## Performance snapshot

Measured locally with the project's closed-loop generator: 15 s run, 3 s ramp,
12 workers, three stub replicas, capture disabled, Redis unavailable (bus
publish failures are caught). These are HTTP requests through the proxy, not
direct-to-stub numbers.

| Concurrency | Requests | Throughput | p50 | p90 | p99 | Error rate |
| ----------- | -------- | ---------- | --- | --- | --- | ---------- |
| 64 | 6,845 | 456.3 req/s | 96.5 ms | 310 ms | 405 ms | 1.37% |
| 128 | 8,897 | 593.1 req/s | 165 ms | 385 ms | 580 ms | 1.39% |
| 256 | 9,664 | 644.3 req/s | 190 ms | 435 ms | 6,950 ms | 1.37% |

The practical range on this machine is roughly **450–600 req/s**. 644 req/s is
a throughput ceiling with an unacceptable tail, so it is a ceiling, not a
service level. For comparison, the same generator aimed directly at one stub
reached 1,102 req/s at concurrency 50; proxying and instrumentation do cost
throughput.

Round-robin was verified with real selection counters: the `api` group sent
1,384 requests to each of three upstreams, and the `timeline` group sent
900/900/899. Method, flags, scenario mix and measurement caveats are in
[docs/performance.md](docs/performance.md).

## Quick start

```bash
pnpm install
cp .env.example .env
./up.sh
```

Run the gates locally:

```bash
pnpm test
pnpm lint
pnpm typecheck
pnpm build
```

## Demo

Run the guided demo against the running Compose stack:

```bash
./up.sh --netem off   # or ./up.sh --lan / ./up.sh --remote
./demo.sh             # or pnpm demo
```

The menu is navigated with Up/Down and Enter. It resolves the published proxy
and dashboard addresses (loopback, LAN or Tailscale) and prints them at startup.
Scenarios cover round-robin routing, trace correlation, live slowloris, pcap
replay into the TCP/RTT/Retransmits/Connections/Anomalies tabs, TLS/SNI
verification, load generation and parser validation. No extra container, host
Redis port or sudo is required. See [docs/operations.md](docs/operations.md) for
the scenario list, environment overrides and console-only caveats.

Daily operations, Docker caveats, environment variables, CI and the two-laptop
rig are documented in [docs/operations.md](docs/operations.md).

## Documentation

- [System architecture diagram](docs/architecture.html)
- [L7 request path and proxy internals](docs/l7-proxy.md)
- [L4 packet pipeline and analysers](docs/l4-pipeline.md)
- [Performance and load generation](docs/performance.md)
- [Operations and deployment](docs/operations.md)
- [Cross-machine runbook](docs/cross-machine-runbook.md)
- [Parser validation against tshark](docs/parser-validation.md)
- [TLS verification](docs/a8-tls-verification.md)

## Repository layout

```text
apps/
  proxy/       reverse proxy; src/l7 = request path, src/l4 = packet path
  stub/        traffic-shaping upstream used for reproducible demos
  dashboard/   Next.js real-time dashboard and WebSocket bridge
packages/
  config/      shared TypeScript config
  shared-types/ event contracts shared by proxy and dashboard
stress-test/   load generator
tools/         capture checks, replay tools, netem and parser validation
docs/          system design and operational documentation
```
