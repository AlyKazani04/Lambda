# Performance and the stress-test generator

`stress-test/` generates a controlled flood of HTTP traffic at the proxy and reports what it measured. It runs on the second laptop and is the source of every latency, throughput and error-rate figure in the report. This document covers the generator, how to run it, and the measured local baseline.

## Layout

| File | Responsibility |
| --- | --- |
| `config.ts` | CLI flags, defaults and validation |
| `scenarios.ts` | weighted scenario table, seeded RNG, request bodies |
| `probe.ts` | one measured request: status, latency, bytes in/out |
| `aggregator.ts` | tiered latency histogram, percentiles, cross-worker merge |
| `worker.ts` | one `worker_thread`: concurrency pool, ramp, per-worker tally |
| `generator.ts` | spawns workers, merges their histograms, ships reports |
| `clock.ts` | clock offset against the collector, measured before the run |
| `reporter.ts` | POSTs aggregates over HTTP — never Redis |
| `index.ts` | CLI entry and the printed summary |

## Running it

```bash
pnpm build
node stress-test/dist/index.js --target http://127.0.0.1:8080 \
  --duration 30000 --concurrency 64 --ramp 5000
```

Against the proxy on the other laptop — A must be exposed on the LAN first (see [Cross-machine testing traps](operations.md#cross-machine-testing-traps) and [docs/cross-machine-runbook.md](cross-machine-runbook.md)):

```bash
node stress-test/dist/index.js --target http://<laptop-a>:8080 \
  --duration 30000 --concurrency 64 --ramp 5000 --label lan-a
```

Pass `--collector` on a cross-machine run: the dashboard exposes the collector endpoints at `/api/time` and `/api/aggregates`; `./up.sh --remote` prints the URL to use. Omitting it ships no aggregates and logs the clock offset as `unavailable`. `POST /api/aggregates` is a logging sink for now — it does not render a dashboard panel.

## Flags

| Flag | Default | Notes |
| --- | --- | --- |
| `--target` | `http://127.0.0.1:3001` | Base URL. Must change between local and cross-machine runs. |
| `--duration` | `10000` | Run length in ms. |
| `--concurrency` | `50` | Target in-flight requests, split across workers. |
| `--ramp` | `2000` | Ramp window in ms; `0` starts at full concurrency. |
| `--workers` | `0` | Worker threads; `0` means one per available CPU core. |
| `--seed` | `12345` | RNG seed, recorded in the report so runs are comparable. |
| `--weights` | unset | Scenario overrides, e.g. `like:20,follow:5`. |
| `--collector` | unset | POST aggregates here; omit to skip shipping. |
| `--report-interval` | `2000` | Periodic report cadence in ms; `0` = end of run only. |
| `--label` | `run` | Run label carried in every report. |

`--help` prints the flag list. `--target` must be an `http(s)` URL; the generator strips trailing slashes. `--weights` takes `name:value` pairs and is validated against the known scenarios.

## Measurement decisions

- **Latency is client-side and includes queueing at the proxy.** The proxy's own overhead needs logging separately (A2, via `internalMs` in frame records) or the two get conflated.
- **Percentiles, not the average.** 99 requests at 10 ms and one at 3 s average 39.9 ms, which describes no request anyone made; P99 is 3 s.
- **The histogram is tiered** — 50 µs buckets below 10 ms, coarser above (500 µs to 100 ms, 5 ms to 1 s, 50 ms to 10 s, then a final overflow bucket).
- **Percentiles overestimate by at most one bucket width**, since a bucket reports its upper edge. 50 µs at the fast end.
- **The generator is closed-loop**, so a slow server throttles it and P99 is understated (_coordinated omission_). The summary prints the loop mode.
- **`bytesIn` is measured, not read from `Content-Length`** — chunked responses have no such header, and a truncated response's header describes what was intended rather than what arrived. The response body is drained to completion so the socket returns to the pool.
- **A failed request still contributes its latency**, so a 3-second timeout does not vanish from the tail. Transport failures record as status `0` / key `transport`, distinct from a real 5xx.

## Scenario mix

Five weighted scenarios, retained from the spec. Each drives a stub behaviour.

| Scenario | Weight | Method | Endpoint | Behaviour |
| --- | --- | --- | --- | --- |
| `read_timeline` | 40% | GET | `/timeline/home` | ~1 KB JSON |
| `post_tweet` | 25% | POST | `/api/small` | chunked, 8 chunks |
| `like` | 15% | POST | `/api/small` | ~1 KB JSON |
| `follow` | 10% | POST | `/api/slow?ms=250` | delayed 250 ms |
| `view_profile` | 10% | GET | `/api/status` | rotating 2xx/4xx/5xx |

POSTs carry a fixed 480-byte padding body so `bytesOut` is non-zero and identical across runs. The observed mix prints next to the configured weights.

## Two failure modes

- **A Redis connection from the generator.** Pub/Sub does not cross machines, so a remote publish fails silently. Aggregates go over HTTP. Verify with `ss -tnp | grep <generator-pid> | grep 6379`; it must be empty.
- **`ulimit -n`.** Hundreds of concurrent sockets can exhaust file descriptors, surfacing as an `EMFILE` partway through a long run.

## Clock offset

`clock.ts` records the offset against the collector at run start. Correlating a generator timestamp with a proxy timestamp requires the two clocks to agree. The collector endpoints (`GET /time`, `POST /aggregates`) are served by the dashboard; `./up.sh --remote` prints the collector URL. The measurement takes three samples and keeps the one with the lowest RTT. Without `--collector` the offset is `unavailable`, which degrades cross-machine correlation rather than the load itself; a failed measurement never aborts the run.

## Measured local baseline

Run conditions: 15 s duration, 3 s ramp, 12 workers, three local stub instances behind the proxy, capture disabled, Redis unavailable with bus errors caught. Client-side latency percentiles come from the generator's tiered histogram; request counts and error rates are from the printed summary.

| Concurrency | Requests | Throughput | p50 | p90 | p99 | max | Error rate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 64 | 6,845 | 456.3 req/s | 96.5 ms | 310 ms | 405 ms | 700 ms | 1.37% |
| 128 | 8,897 | 593.1 req/s | 165 ms | 385 ms | 580 ms | 3650 ms | 1.39% |
| 256 | 9,664 | 644.3 req/s | 190 ms | 435 ms | 6950 ms | 10000 ms | 1.37% |

Interpretation:

- **~456–593 req/s is the practical range.** At concurrency 64 and 128 the tail stays bounded (p99 405–580 ms, max 3.65 s at the top of that range) while error rate holds near 1.37–1.39%.
- **644 req/s is a throughput ceiling, not an operating point.** Concurrency 256 buys only ~51 req/s over 128 but pushes p99 to 6950 ms and max to the 10 s histogram edge. The extra in-flight work is queueing, not capacity.
- **Proxy overhead is real.** A direct-to-stub baseline of **1,102 req/s at concurrency 50** (15 s, 2 s ramp, 16,536 requests, one source IP) was measured with the same generator. The proxy does not double throughput; it caps it.

The direct-stub figure is also the ground truth behind the B10 anomaly thresholds: `ANOMALY_MIN_SYN_RATE` of 4000/s sits about 3.6× above that per-source peak, and the acceptance test replays 1,200 completed handshakes/s without firing an alert.

## Round-robin evidence after a run

`RoundRobinPool` keeps a per-instance selection counter, exposed through the proxy's `/health` response (`upstreams[].instances[].selections`). After the first load run the counts were:

| Group | Upstream 1 | Upstream 2 | Upstream 3 |
| --- | --- | --- | --- |
| `api` | 1384 | 1384 | 1384 |
| `timeline` | 900 | 900 | 899 |

The API group is exactly even; the timeline group differs by one, which is what a cursor advanced modulo three produces when the total is not divisible by three. One-off counts like these are the evidence that the pool rotated across all three instances rather than sticking to one. The per-request log line gives the same signal at request granularity:

```bash
docker compose logs -f proxy | grep group=api
curl -sS http://127.0.0.1:8080/health   # upstreams[].instances[].selections
```

Remember that `UPSTREAM_INSTANCES` is a cap, not a demand, and that `depends_on: service_healthy` waits for one replica rather than all N. If counts collapse onto a single instance, check the `upstream discovery:` log line before suspecting the load generator.

## Command reference

| Command | Purpose |
| --- | --- |
| `pnpm build` | Build all packages before running the generator from `dist`. |
| `node stress-test/dist/index.js --target http://127.0.0.1:8080 --duration 30000 --concurrency 64 --ramp 5000` | Local run through the proxy. |
| `node stress-test/dist/index.js --target http://<laptop-a>:8080 --duration 30000 --concurrency 64 --ramp 5000 --label lan-a --collector http://<laptop-a>:3000` | Cross-machine run with aggregate shipping. |
| `node stress-test/dist/index.js --help` | Print all flags. |
| `ss -tnp | grep <generator-pid> | grep 6379` | Confirm the generator has no Redis connection. |
