# L7 request path

This document follows one HTTP request through the proxy: configuration, routing, upstream selection, forwarding, correlation, frame logging, the slowloris watchdog, and the TLS front door. It also explains how the dashboard's Frames, SNI Routes and Slowloris views are fed.

The implementation lives in `apps/proxy/src`: `config.ts`, `router.ts`, `upstream.ts`, `forwarder.ts`, `index.ts` and `l7/*`. The intended split is one router and one frame logger for both plaintext and TLS requests; the TLS path feeds decrypted requests back into the same `handleRequest` in `index.ts`.

## Configuration

`loadConfig()` in `config.ts` reads the routing table and upstream list from the environment at startup and validates them (bad values throw rather than failing at the first request).

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROXY_HOST` | `0.0.0.0` | Bind host. A loopback bind is unreachable from the second laptop. |
| `PROXY_PORT` | `8080` | Plaintext bind port. |
| `ROUTES` | `[{"prefix":"/api","group":"api"},{"prefix":"/timeline","group":"timeline"}]` | JSON array of `{ prefix, group }`; prefixes are normalised to a leading slash and no trailing slash. |
| `UPSTREAM_HOST` | `127.0.0.1` | Service name or address to resolve into the instance list. |
| `UPSTREAM_PORT` | `3001` | Upstream port. |
| `UPSTREAM_INSTANCES` | `3` | Cap on resolved instances, not a demand for that many. |
| `UPSTREAM_DISCOVERY_INTERVAL_MS` | `5000` | Re-resolve interval; `0` disables re-resolution. |
| `UPSTREAM_TARGETS` | unset | `host:port,...` list (a bare port means loopback). Pins the list for every group. |
| `UPSTREAM_TARGETS_<GROUP>` | unset | Per-group override, e.g. `UPSTREAM_TARGETS_TIMELINE`. Wins over the shared list. |
| `CAPTURE_IFACE` | empty | Physical NIC for L4 capture; empty disables capture. Not an L7 setting, but cleared inside the proxy container. |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Bus for frame and event pub/sub. |
| `HISTORY_LIMIT` | shared default | Capped length of each bus history list. |
| `SLOWLORIS_ENABLED` | `true` | Progress-based watchdog on/off. |
| `SLOWLORIS_TTFB_MS` | `10000` | No first byte. |
| `SLOWLORIS_HEADERS_MS` | `15000` | Stalled headers. |
| `SLOWLORIS_BODY_MS` | `30000` | Stalled body. |
| `SLOWLORIS_IDLE_MS` | `60000` | Idle on a keep-alive connection after the response. |
| `TLS_ENABLED` | `false` | TLS front door; off by default. |
| `TLS_PORT` | `8443` | TLS bind port. |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | empty | Fallback certificate pair for decrypt hosts without their own files. |
| `TLS_SNI_ROUTES` | unset | JSON array of SNI host routes (see TLS section). Required when TLS is enabled. |
| `TLS_LOG_SECRETS` | `false` | Include credential headers in TLS frame logs. Off by default. |

`GET /health` is answered by the proxy itself and never forwarded; it reports each pool's instances and their selection counts. `GET /api/export.pcap` is intercepted before route matching so it cannot be forwarded to the stub under `/api/*`.

## Routing

`router.ts` does a longest-prefix match on segment boundaries: a route matches when the pathname equals the prefix or starts with `prefix + '/'` (prefix `/` matches everything). The longest matching prefix wins. An unmatched pathname gets `404 {"error":"not_found",...}`; a pathname that cannot be parsed gets `400 bad_request`.

The default table sends `/api/*` and `/timeline/*` to the stub. On the TLS decrypt path, SNI has already chosen the group, so path routing is skipped and the route becomes `{ prefix: '*', group: <sni group> }` — the pathname is still recorded in the frame log.

## Upstream pools and round-robin

`upstream.ts` builds one `RoundRobinPool` per group named in the routing table. Each `next()` call takes `#cursor % instances.length`, increments the cursor, and increments a per-instance selection counter. `stats()` exposes those counters, which is what `/health` reports.

Instance lists come from two sources:

- **DNS discovery (default).** `lookup(host, { all: true })`, deduplicated and sliced to `UPSTREAM_INSTANCES`. A resolution failure does not throw at startup: the pool starts empty and the discovery timer fills it later (compose start-order race, issue #35). An empty pool returns `503 no_upstreams` rather than crashing. A missing group returns `500 no_upstream_group`.
- **Pinned targets.** Groups with `UPSTREAM_TARGETS` or `UPSTREAM_TARGETS_<GROUP>` use that explicit list and are left alone by discovery.

`startDiscovery()` re-resolves on the configured interval, skips pinned groups, and replaces a pool's list only when the sorted instance IDs change; each change is logged as `upstream discovery: group=api instances [...] -> [...]`. `replaceInstances()` refuses an empty result so a transient DNS blip cannot empty a working pool.

Two operational details:

- `depends_on: service_healthy` waits for one replica, not all N. The proxy can resolve the service name while only one replica has registered and cache a one-address list; re-resolution closes that race. Check whether the discovery log line has fired if rotation stays stuck on one instance.
- `UPSTREAM_INSTANCES` is a cap: if it is below the replica count, the surplus replicas are never selected and nothing warns you.

Each request logs `upstream=<host:port> group=<group> <method> <url>`, and a second line on completion logs `upstream=<host:port> status=<status> <method> <url>`. That pair is the diagnosis for a rotation that looks wrong and the evidence for "N consecutive requests rotate across all instances".

## Forwarding and client-abort handling

`forwarder.ts` opens a plain `http.request` to the chosen instance and pipes both directions:

- **Header filtering.** `stripHopByHop()` drops the RFC 9110 hop-by-hop headers plus any header named in `Connection`, on both request and response. `Trailer` is re-added on the response because the proxy re-emits trailers after the body. `stripBodylessHeaders()` removes `Content-Length` and `Transfer-Encoding` for `HEAD`, 204, 304 and 1xx responses.
- **Trace propagation.** The resolved trace ID is sent upstream as `x-request-id`, echoed on the response, and included on error responses.
- **Connection semantics.** A client `Connection: close` is relayed upstream; an upstream close is relayed to the client so a request is not sent onto a socket the upstream discarded.
- **`Expect: 100-continue`.** The proxy forwards the expectation upstream and relays the upstream's interim 100 to the client (guarded by `headersSent` so a final status is never mistaken for a continue). The `checkContinue` handler in `index.ts` routes these requests through the same path.
- **Abort propagation.** On `res` close, an unfinished response destroys the upstream request, so a client that goes away cannot leak sockets until file descriptors run out. A truncated upstream response (`upstreamRes.complete === false`) destroys the client socket instead of hanging.
- **Error outcomes.** A transport error after the client is gone settles as 499; after headers are sent it destroys the response; otherwise it returns `502 bad_gateway` with the upstream ID and error message. A failed request still reaches the frame recorder through `onSettled`.

Bodies are never modified in v1, which is why the framing headers can be echoed verbatim.

## Request correlation

`correlation/trace-id.ts` honours an inbound `X-Request-ID` (trimmed, non-empty) and generates a UUID when absent. `index.ts` resolves it once per request and uses it for three things:

1. `forward()` propagates it upstream and echoes it on the response.
2. `slowloris.associateTrace()` attaches it and the pathname to the client socket's watchdog state, so a timeout event can name the request.
3. `stateMachine.associateTrace()` attaches it and the pathname to the TCP state record for the client endpoint, so a `CLOSED` event from a reset can be linked to the frame that caused it.

The frame record carries the same ID. This is the link that makes "the frame in the Frames view and the reset connection are the same request" possible.

## Frame logging

`l7/frame-logger.ts` publishes exactly one frame per completed request through `bus.publishFrame()`. It times the request itself rather than reading transport metadata:

- `durationMs` is end-to-end on the client-facing leg (request reception + upstream wait + response flush).
- `internalMs` is the proxy's own work only; the upstream wait is subtracted, so the gap between the two is the network contribution.
- `hop` is `client→proxy`. On success without an upstream response body, everything after request reception is attributed to the upstream wait.
- Other fields: `traceId`, `method`, `path`, `status`, `requestBytes`, `responseBytes`, `timestamp`, `group`, `upstream`.

On the TLS decrypt path the record also carries `tlsMode: 'decrypt'`, `sni` and the request `headers`. Credential headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`) are replaced with `[REDACTED]` unless `TLS_LOG_SECRETS=true`; that option is a local-demo opt-in because it writes credentials into Redis history.

## Slowloris: progress-based watchdog

`l7/slowloris.ts` watches each client socket with one re-armable timer. Any received byte resets the timer, so a client on a slow link is judged by *progress*, not total connection age. Four phases have separate thresholds: `ttfb` (no first byte), `headers`, `body`, `idle` (after the response on a keep-alive connection). A request entering `onRequest` moves the socket into `body`, and `res` `finish` moves it into `idle`; timers are therefore per request on a reused connection.

`enterPhase()` resets `phaseBytes`, so `bytesReceived` on a timeout event is per phase, not per connection: a client that sends a header and then stalls reports a small byte count even though it has already sent data.

When a timer fires, the socket is destroyed, a reason is logged (`no_bytes_before_first_byte`, `headers_idle`, `body_idle`, `idle_after_response`) with phase, elapsed idle time, bytes received and trace ID where known, and a `slowloris` event is published through the bus. `traceId` and `path` appear only when the request reached route matching.

Node's own `headersTimeout`, `requestTimeout` and `keepAliveTimeout` are a backstop, not the detector: `timeoutBackstopMs()` sets them one second above the longest watchdog threshold so the watchdog fires first but a socket with no progress is still bounded. `SLOWLORIS_ENABLED=false` disables the watchdog and its reason logging, leaving only that coarse backstop. The defaults above are the safe operating point; shorten them for a demo, keep them above netem path latency for real runs.

The watchdog is installed on TLS connections too: the TLS gateway's `onSecureConnection` callback calls `slowloris.observeConnection()` on each decrypted socket.

## TLS termination and SNI routing (A8)

`l7/tls.ts` parses the SNI hostname directly from the first TLS record, before any decryption. It distinguishes `incomplete` (wait for more bytes) from `invalid` (not a ClientHello), and returns `host: null` for a valid ClientHello with no SNI extension. Hostnames are lowercased, trailing dots removed and charset-checked; the gateway caps the ClientHello buffer at 16 KiB.

`l7/gateway.ts` runs one `net.Server` on `TLS_PORT` and peeks the ClientHello:

- **Decrypt.** The route names a `group` and a certificate (per-host `certFile`/`keyFile`, or the global pair). A server-side `TLSSocket` is built over a `Duplex` bridge so the already-peeked ClientHello bytes are replayed verbatim, then emitted as a `connection` on an ordinary `http.Server`. That server looks the route up again by `socket.servername` and calls `onDecryptedRequest`, which runs the same `handleRequest` as plaintext. ALPN advertises `http/1.1` only; client certificates are never requested. The internal hop to the stub stays plaintext, so the two-layer frame comparison is real.
- **Passthrough.** The route names a single raw `host:port` target. The proxy opens a TCP connection, writes the peeked bytes first, then pipes both directions unchanged. It holds no key and never decrypts. On upstream end/close it publishes an `SniRouteEvent` with `host`, `mode: 'passthrough'`, `upstream`, `requestBytes` and `timestamp` — deliberately no method, path or headers.

Config is validated at startup: TLS enabled with no routes, a decrypt host without key material, a bad mode, or a duplicate hostname all throw. Certificates are read once at startup, so a missing key is a configuration error rather than a first-handshake failure.

TLS and plaintext share the router, trace IDs, watchdog and frame recorder. A decrypt request produces a frame with `tlsMode=decrypt` and its SNI/headers; a passthrough connection produces only an SNI route event and **no** decrypted frame. Full setup and wire-verification commands are in [A8 TLS verification](a8-tls-verification.md).

## How the dashboard views are fed

`bus/redis.ts` publishes each event to a named channel and to a capped Redis list in one atomic `MULTI`/`EXEC` (`LPUSH` + `LTRIM`). The channel names come from `shared-types`: `frames`, `slowloris`, `sni-routes` (alongside `tcp`, `tcp-state`, `rtt`, `retransmit`, `anomaly`, `reassembly`). `enableOfflineQueue: false` and one retry mean a dead Redis cannot accumulate work or enter the request path; publish failures are settled and swallowed rather than breaking a request.

The dashboard opens a WebSocket at `/ws` and dispatches by channel in `app/page.tsx`, validating each payload and keeping at most `MAX_ROWS` rows:

- **Frames** consumes `frames` events from `createFrameRecorder`, so the same record that carries `traceId` and `group` also carries `tlsMode`, `sni` and redacted headers for decrypt requests.
- **Slowloris** consumes `slowloris` events from the watchdog's `onTimeout`, with phase, reason, elapsed time, bytes, client and (when known) trace ID/path.
- **SNI Routes** consumes `sni-routes` events. Passthrough rows show a note that there is no method, path or headers because the proxy routed on SNI without decrypting.

## Verification

Commands that exercise the L7 path:

```bash
pnpm test                                    # router, pools, watchdog phases/resets/cleanup, frame recorder

docker compose logs -f proxy | grep group=api  # one upstream line per request; check rotation

# Against a proxy started with 1500 ms thresholds:
tools/slowloris-attack.sh --mode headers --interval 2500 --duration 4000
tools/slowloris-attack.sh --mode body --duration 4000
tools/slowloris-attack.sh --mode idle --duration 4000
# The control must NOT be killed:
tools/slowloris-attack.sh --mode trickle --interval 200 --duration 4000

# Full load generator with detection enabled and default thresholds:
node stress-test/dist/index.js --target http://127.0.0.1:8080 \
  --duration 30000 --concurrency 64 --ramp 5000
```

Each attack mode exits zero when at least one connection was closed; the `trickle` control exits zero only when none were. The `body` mode needs an upstream that waits for the full request body before responding — the stock stub answers immediately and moves the connection into the idle phase instead; point `UPSTREAM_TARGETS_API` at such an upstream when demoing that variant. The unit test covers the body timer without one.

Do not run the load test with shortened demo thresholds: a 1.5 s idle limit sits below the natural gap between keep-alive requests under concurrency and will trip the detector. Use the defaults for that check. The TLS wire harness and dashboard demo are in [A8 TLS verification](a8-tls-verification.md).
