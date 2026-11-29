# L4 pipeline: capture to analysis

This document describes the transport-layer (Track B) pipeline in `apps/proxy/src/l4/`:
how a captured packet is decoded, fanned out to a set of independent analysers,
and surfaced through Redis channels, a console publisher, or a pcap export. It
covers the stages in the order data flows through them, the event channels and
bounded state of each stage, the thresholds and limits, the known limitations,
and the replay/verification commands.

Item labels (B1, B2, …) are kept because the source files and replay tools use
them; they are identifiers, not a history of issues.

## Pipeline overview

Capture is wired once in `apps/proxy/src/index.ts`. For every captured packet,
`onPacket` does the following:

1. Records the raw packet through `PcapRecorder` (B9) **before** analysis, so an
   export contains exactly what the analysers saw.
2. Decodes it with `parsePacket` (B2). A `null` result (unsupported link layer or
   non-IPv4/TCP) ends processing for that packet.
3. Feeds the parsed packet, in order, to `handshake` (B3), `stateMachine` (B6),
   `rtt` (B5), `retransmit` (B4), `anomaly` (B10) and `reassembler` (B7).
4. Publishes L4 metadata to the `tcp` channel via `toTcpMetadataEvent` —
   fire-and-forget; `publishTcp` never awaits Redis.

Each analyser is an observer: it receives every `ParsedPacket` and mutates no
traffic. Nothing is dropped, blocked, or retransmitted. State sweep timers are
one-second `setInterval`s, all `unref()`'d so they cannot keep the process alive,
and all cleared on `SIGTERM`/`SIGINT`.

| Stage | File | Identifier | Output |
| ----- | ---- | ---------- | ------ |
| Capture | `capture.ts` | B1 | `CapturedPacket` via `onPacket` |
| Packet parser | `packet-parser.ts` | B2 | `ParsedPacket` or `null` |
| Handshake analysis | `handshake.ts` | B3 | `HandshakePublisher` (console today) |
| RTT estimation | `rtt.ts` | B5 | `rtt` channel + capped history |
| Retransmission detection | `retransmit.ts` | B4 | `retransmit` channel + capped history |
| TCP connection state | `state-machine.ts` | B6 | `tcp-state` channel + capped history |
| Sequence-space reassembly | `reassembly.ts` | B7 | `reassembly` channel + capped history |
| Anomaly detection | `anomaly.ts` | B10 | `anomaly` channel + capped history |
| pcap export | `pcap-recorder.ts`, `pcap-writer.ts`, `export-route.ts` | B9 | `.pcap` bytes |
| Parser validation | `parser-validation.ts` + `tools/validate-parser.sh` | F8 | `docs/parser-validation.md` |

## Event channels and bounded history

Redis pub/sub channel names and capped-history list keys are defined in
`packages/shared-types/src/channels.ts`. They are a contract between the L4 and
L7 tracks: renaming one breaks the other track.

| Channel | History key | Producer |
| ------- | ----------- | -------- |
| `tcp` | `tcp` | per-packet L4 metadata (`index.ts`) |
| `tcp-state` | `tcp-state` | B6 state changes |
| `rtt` | `rtt` | B5 samples, backoffs and ACKs |
| `retransmit` | `retransmit` | B4 retransmission events |
| `anomaly` | `anomaly` | B10 alerts |
| `reassembly` | `reassembly` | B7 gap and byte events |

`frames`, `slowloris` and `sni-routes` are also defined there for the L7 track.
The default history limit is 10,000 entries per key.

`createFrameBus` (`apps/proxy/src/bus/redis.ts`) publishes each event twice: a
Pub/Sub `publish`, and an `LPUSH` + `LTRIM` pair inside one `MULTI`/`EXEC` so the
push and trim are atomic — a dropped or reordered trim would let the list grow
past the cap under load. Redis is configured with `enableOfflineQueue: false`
and `maxRetriesPerRequest: 1`, so a dead Redis rejects commands instead of
queueing work or entering the request path.

Two L4 outputs are **not** on Redis yet:

- **B3 handshake** results go through a `HandshakePublisher` port. Until the
  Redis transport (F5) merges, `createConsoleHandshakePublisher` prints one line
  per handshake and one aggregate line per second. The publisher port is the
  seam the dashboard transport plugs into.
- **B9 export** is an HTTP endpoint, not an event.

## Capture (B1)

`capture.ts` opens an `@audc/pcap` session on the physical NIC.

- Empty `CAPTURE_IFACE` disables capture with one informational line and a
  no-op handle. `lo` produces a warning, because a namespace-isolated capture
  sees no host traffic.
- Filter defaults to `tcp port $PROXY_PORT` (override with `CAPTURE_FILTER`).
- Defaults: snaplen 65,535, buffer 10 MB, buffer timeout 100 ms, promiscuous
  off. `PROXY_PORT` falls back to 8080 if missing or invalid.
- Each packet carries `bytes`, a millisecond `timestamp` for the analysers, an
  exact microsecond `timestampUsec` for the pcap writer, `capturedLength`,
  `originalLength`, and the session's `linkType`.
- A one-second timer logs `pps`/`total` and warns on `pps=0`; stats are exposed
  through `onStats`. Errors go to `onError` without stopping the session.

## Packet parser (B2)

`packet-parser.ts` decodes Ethernet/IPv4/TCP: flags, sequence and ACK numbers,
window, and options (MSS, window scale, timestamps, SACK blocks). IPv6 frames
and non-Ethernet link layers are skipped, which matters for replay alignment
(F8) and for Tailscale traffic (see Limitations).

## Handshake analysis (B3)

`handshake.ts` keeps one record per connection, keyed by the direction-
insensitive endpoint pair so the SYN and SYN-ACK land on the same record.

- A SYN-ACK is detected with `flags.syn && flags.ack` — testing `flags.syn`
  alone would miscount every SYN-ACK as a new connection. RST is excluded from
  handshake steps.
- It verifies ACK numbers: the SYN-ACK must acknowledge `SYN+1` and the final
  ACK must acknowledge `SYN-ACK+1`, with 32-bit wraparound. Mismatches are
  counted (`synAckMismatches`, `ackMismatches`) and the packet is ignored.
- A retransmitted SYN (same ISN) is counted as `synRetransmits` on the existing
  record, keeping the first SYN timestamp; it is not a new connection. A SYN on
  the same 5-tuple with a different ISN replaces the abandoned record.
- Timings use the packet's capture timestamp, never `Date.now()`, which under
  load differs by more than the intervals being measured.

`rttEstimateMs` is `totalMs / 2`. It is an **estimate**, not a measurement: it
assumes a symmetric path, which real WiFi/LAN paths are not. B5's per-packet RTT
estimation does not rely on that assumption.

**Bounded state:** in-progress connections expire after `staleAfterMs` (15 s
default); completed results are a ring buffer capped at `maxCompleted` (1,000
default). Completion moves a record out of the in-progress map. A sweep runs
every 1 s. The aggregate reports cumulative completed / in-progress / stale
counts, ACK-mismatch counters, and min/max/mean/p50/p95/p99 for total and
RTT-estimate timings over the retained window.

Console publisher output:

```text
handshake 127.0.0.1:37364>127.0.0.1:8080 syn→synack=0ms synack→ack=0ms total=0ms rtt≈0.0ms retrans=0
handshake-aggregate completed=2 inProgress=0 stale=0 rtt p50=0.0 p95=0.0 p99=0.0 max=0.0
```

### Verifying B3

```bash
pnpm test                  # unit tests over synthetic frames
tools/handshake-replay.sh  # replay a capture through the same decode + analyse path
```

The replay tool needs no capture privileges: it reads a `.pcap` and runs the
exact decode + analyse path, so a netem run can be evaluated offline and
reproducibly. It accepts microsecond and nanosecond pcaps in both byte orders
(Wireshark writes nanoseconds by default, magic `0xa1b23c4d`). To generate a
capture with injected delay, capture on the host physical NIC and replay:

```bash
tshark -i "$CAPTURE_IFACE" -f 'tcp port 8080' -F pcap -w /tmp/lan.pcap -a duration:45
sudo tools/netem-up.sh "$CAPTURE_IFACE" wan              # 20 ms ± 5 ms
# drive traffic through the proxy from the second machine
tools/handshake-replay.sh /tmp/lan.pcap                 # RTT p50 ~20 ms, not ~2 ms
sudo tools/netem-down.sh "$CAPTURE_IFACE"
```

The live dashboard view is deferred until the Redis transport (F5) merges.

## RTT estimation (B5, RFC 6298)

`apps/proxy/src/l4/rtt.ts` measures round-trip time from captured packets and
smooths it with RFC 6298. Each connection is keyed by the direction-insensitive
5-tuple, so request and acknowledgement land on the same record. It keeps
`SRTT`, `RTTVAR` and the timer separately:

```text
first sample R:  SRTT = R, RTTVAR = R/2, RTO = SRTT + 4×RTTVAR
later samples:   RTTVAR = (1−β)×RTTVAR + β×|SRTT−R|
                 SRTT   = (1−α)×SRTT   + α×R
                 RTO    = SRTT + max(G, 4×RTTVAR)
bounds:          1 s ≤ RTO ≤ 60 s
retransmission:  timer ×2; reset to SRTT + 4×RTTVAR on ACK
```

`α = 1/8`, `β = 1/4`, multiplier `4`, min `1 s`, max `60 s` — verified against
RFC 6298 §2.2–2.4 and §5.5. (The issue text's "β/4 = 1/16" contradicts the
RFC's `β` term, which is applied directly as `β = 1/4`; the implementation
follows the RFC.) `G` is clock granularity, negligible against millisecond
capture timestamps, so `max(G, 4×RTTVAR)` reduces to `4×RTTVAR`. `RTTVAR` is
updated using the *old* `SRTT` before `SRTT` is updated, and backoff applies to
a separate timer value, not the stored estimate — backing off the stored RTO
would corrupt it permanently. The timer clears on a new sample or a pure ACK.

Samples come from two paths:

1. **Timestamp option (preferred).** A data segment carrying `TSval` is held;
   the opposite direction's `TSecr` echo matches it unambiguously. RTT is the
   difference of the two *capture* timestamps, so the option's tick rate never
   has to be assumed.
2. **Sequence/ACK matching (fallback).** When timestamps are absent, an ACK of
   `seq + payloadLen` closes the sample. Pure ACKs carry no payload and never
   open a sample; unrelated ACKs are ignored rather than guessed at.

A repeated data sequence is treated as a retransmission and backs the timer
off. That is a deliberately simple heuristic until B4's overlap analysis is
available: it cannot distinguish a reorder from a retransmission, so B7's
reassembly state makes it sharper. **Bounded state:** the pending-sample queue
and per-connection sequence history are capped at 64 entries each; connections
expire after 15 s idle.

Every sample publishes an `rtt` event through the same Redis bus and capped
history list. Each event carries the raw sample plus `SRTT`, `RTTVAR`, base RTO,
current timer and backoff state; `kind` distinguishes `sample`, `backoff` and
`ack`. The dashboard's **RTT** view shows the latest estimate alongside raw
samples so the smoothing is visible.

### Verifying B5

```bash
pnpm test                                                  # SRTT=418.75ms, RTTVAR=250ms after 400/800/200ms samples
tools/rtt-replay.sh tools/parser-fixtures/chunked.pcap      # 2 ms seq/ack samples
tools/rtt-replay.sh tools/parser-fixtures/options.pcap      # timestamp-echo sample
REDIS_URL=redis://<redis-ip>:6379 tools/rtt-replay.sh tools/parser-fixtures/chunked.pcap
```

The replay tool needs no capture privileges and prints one line per event. The
hand-computed test is the important one — if those numbers drift, the constants
are wrong. For a live check, capture on the host NIC with traffic from the
second machine. `netem-up.sh wan` shapes only the egress direction, so the RTT
at the capture point settles near 20 ms, not 2 ms; shaping both directions
doubles it. Cross-check against B3's `rttEstimateMs`, which assumes symmetry.

## Retransmission detection (B4)

`apps/proxy/src/l4/retransmit.ts` decides which captured segments were sent
twice and why. It keeps a bounded set of sequence ranges per connection and
per direction. A new data segment is a retransmission when it **overlaps** a
range already seen:

- **full** — same start and end;
- **partial** — any other overlap, reported with the overlapping byte count.

All range arithmetic uses the signed 32-bit difference from `shared-types`, so
a range crossing `0xffffffff` is compared correctly. A segment that arrives
late but does not overlap anything is reordering (B7's job), not a
retransmission, and is not counted. Truncated captures
(`capturedLength < originalLength`) are flagged on the event rather than
trusted for length comparisons.

Cause comes from duplicate ACKs. Pure ACKs repeating the same cumulative ACK
number increment a per-direction counter; an advancing ACK resets it. Three or
more duplicate ACKs covering the retransmitted bytes mean **fast retransmit**
(the sender did not wait for a timer); otherwise it is **timeout**. Only
timeout events carry `observedRtoMs`, because a fast retransmit's gap is about
one RTT, not the RTO. B5's RTT estimate is the reference for that distinction.

Each event carries the per-connection and global retransmission rate, with
observed data segments as the denominator. With netem `loss 0.5%` the global
rate should settle near 0.5% — the acceptance check with ground truth injected
ourselves. **Bounded state:** sequence history is capped at 256 ranges per
direction, retained events at 1,000 and connections at 10,000; idle connections
expire after 15 s. Events publish to the `retransmit` channel; the dashboard's
**Retransmits** view lists kind, cause, overlap, delay, observed RTO, duplicate
ACK count and rate.

### Verifying B4

```bash
pnpm test
tools/retransmit-replay.sh tools/parser-fixtures/retransmit.pcap
REDIS_URL=redis://<redis-ip>:6379 tools/retransmit-replay.sh tools/parser-fixtures/retransmit.pcap
```

The committed fixture produces one full/fast event (three duplicate ACKs) and
one partial/timeout event. For the live check, run the load generator through
the proxy with `netem loss 0.5%` on the physical NIC, compare the dashboard's
global rate with the injected loss, and always run `netem-down.sh` afterwards.

## TCP connection state (B6)

`apps/proxy/src/l4/state-machine.ts` reconstructs each connection's TCP
lifecycle from captured packets. Connections are keyed by a canonical 5-tuple,
so packets in either direction map to one record. Each endpoint runs its own
state machine, and the two are complementary — a FIN puts the sender in
`FIN_WAIT_1` and the receiver in `CLOSE_WAIT`:

```text
handshake         SYN_SENT / SYN_RCVD → ESTABLISHED
active close      ESTABLISHED → FIN_WAIT_1 → FIN_WAIT_2 → TIME_WAIT
passive close     ESTABLISHED → CLOSE_WAIT → LAST_ACK
simultaneous close             → CLOSING → TIME_WAIT
any state + RST                → CLOSED (counted)
```

`TIME_WAIT` is retained for 2 × MSL (120 s) and never expired early. Idle
connections expire after 15 s, and the registry is hard-capped at 10,000
records; both bounds are configurable. Illegal transitions (for example a
retransmitted SYN after `ESTABLISHED`) are logged no-ops, not state regressions.

Every change publishes to the `tcp-state` channel and appears in the dashboard's
**Connections** view as current state per endpoint plus full history. The proxy
associates each request's `X-Request-ID` with its client endpoint via
`stateMachine.associateTrace`, so the `CLOSED` event from a `/api/reset` RST
carries the same trace ID and path as the frame in the Frames view — the two can
be linked directly.

Replay without capture privileges:

```bash
tools/state-replay.sh tools/parser-fixtures/reset.pcap
REDIS_URL=redis://<redis-ip>:6379 tools/state-replay.sh tools/parser-fixtures/reset.pcap
```

## Sequence-space reassembly (B7)

`apps/proxy/src/l4/reassembly.ts` reconstructs byte streams per direction from
sequence numbers, independent of the other analysers. A SYN opens a stream at
`seq + 1`; RST deletes both directions. Data segments are buffered and sorted
by the signed 32-bit sequence difference; an in-order segment extends the
stream and drains any buffered segments that now fit. A forward jump opens a
gap; a segment that fills it partly or fully publishes `gap-filled` and, if
partly, reopens the remaining gap. A fully overlapped segment is ignored. A
segment behind the emitted window whose earliest byte precedes everything
emitted triggers a rebase: emitted chunks return to the buffer, the window
restarts at the new sequence, and the gap is abandoned.

SACK blocks on incoming packets publish `sack-gap` events for the ranges between
the cumulative ACK and each SACK block.

**Event kinds** (`ReassemblyEventKind`, all carrying `connectionId`, `from`,
`timestamp`, sequence `seq`/`end` range and `bytes`): `gap-opened`,
`gap-filled`, `gap-abandoned`, `bytes-reassembled`, `sack-gap`.

**Bounded state:** per stream, at most 1,000,000 buffered bytes and 1,024
buffered segments; the emitted window is capped at 65,536 bytes. At most 4,096
streams are retained, and streams idle for more than 60 s are dropped (the
oldest are evicted first when over the cap). When the buffer limits force the
farthest segment to be dropped and the buffer empties, the open gap is
abandoned. `bytes(connectionId, from)` returns the currently emitted bytes.

### How B7 reassembly integrates, and its relation to B10

B7 is fed from the **same capture path** as every other analyser: in
`index.ts`, `reassembler.observe(parsed)` runs on the same `ParsedPacket` that
B3/B4/B5/B6/B10 see, and its `publish` callback calls `bus.publishReassembly`,
which writes to the `reassembly` channel and its capped history list. A
one-second `sweep` trims idle streams. The dashboard's **Reassembly** view lists
those events with their sequence ranges and byte counts.

Crucially, B7 is **corroborating evidence, not a prerequisite, for B10**. The
anomaly detector's `observe` path does not consult the reassembler: B10 detection
is based entirely on raw packet rates and handshake completion ratios computed
in `anomaly.ts`. Gap and SACK events from B7 are useful for a human investigating
a scan or flood — they show which sequence ranges were missing or selectively
acknowledged — and `bytes-reassembled` gives context for what actually crossed
the wire. But the port-scan, SYN-flood and RST-flood alerts fire with or without
reassembly enabled. There is no dependency edge from B7 into B10's decision
logic; the two only share the parsed-packet feed and the Redis bus. B5's
retransmission heuristic is the stage that benefits most directly from B7's
sequence state, since it otherwise cannot tell a reorder from a retransmission.

## Anomaly detection (B10)

`apps/proxy/src/l4/anomaly.ts` watches captured TCP packets and raises alerts
for three attack shapes. It is observational: nothing is blocked, dropped or
rejected. A passive observer has no reliable way to stop an attack; it can only
characterise it with evidence.

| Kind | Signal | Evidence on the event |
| ---- | ------ | --------------------- |
| `port-scan` | Many distinct destination ports from one source, mostly unanswered | source, destination, probed ports, unanswered ratio |
| `syn-flood` | SYN rate vs completed-handshake ratio, per source and aggregate | SYN rate, completion ratio, SYN count |
| `rst-flood` | RST rate on connections that completed a handshake | RST count, RST rate, established RST count |

Counters are per source/destination pair plus one aggregate set, all in a
5-second sliding window. Handshakes are matched SYN → SYN-ACK → ACK, and a
retransmitted SYN (same port, destination and sequence) is counted once, so a
lossy link does not look like a flood. **Bounded state:** per-source state is
capped at 4,096 entries and expires after 30 s; each source tracks at most 2,048
handshakes and 2,048 SYN records in the window. Alerts have a 30-second
cooldown per kind and scope.

### Threshold tuning

Defaults were chosen against a locally measured legitimate peak: 15 s,
concurrency 50, ramp 2 s, 16,536 requests, **1,102 req/s** from one source IP.
Every default sits well above that peak:

| Threshold | Default | Reason |
| --------- | ------- | ------ |
| `ANOMALY_WINDOW_MS` | 5000 | Long enough to smooth bursts, short enough to react |
| `ANOMALY_MIN_DISTINCT_PORTS` | 16 | Normal traffic uses one or two destination ports |
| `ANOMALY_MIN_UNANSWERED_RATIO` | 0.8 | A scan is mostly unanswered; load is mostly completed |
| `ANOMALY_MIN_SYN_RATE` | 4000/s | ~3.6× the measured 1,102 req/s per source |
| `ANOMALY_MIN_AGGREGATE_SYN_RATE` | 10000/s | Catches distributed sources that evade per-source thresholds |
| `ANOMALY_MAX_COMPLETION_RATIO` | 0.2 | Ratio, not absolute rate, is robust to load changes |
| `ANOMALY_MIN_RST_COUNT` | 20 | Normal reset traffic is rare |
| `ANOMALY_MIN_RST_RATE` | 8/s | Above any legitimate reset burst |
| `ANOMALY_MIN_AGGREGATE_RST_RATE` | 40/s | Distributed reset flood guard |

The acceptance test replays 6,000 completed handshakes over 5 s (1,200/s,
slightly above the measured peak) with default thresholds and asserts that
**no alert fires**. All thresholds are configurable through the `ANOMALY_*`
variables above.

### What this detector cannot see

A full TCP connect scan completes the handshake and is indistinguishable from
legitimate traffic at L4 — it cannot be detected here. Spoofed source addresses
defeat per-source counting, which is why the aggregate rate exists. A
distributed flood stays under per-source thresholds by design. These are limits
of passive transport-layer observation, not implementation gaps.

### Verifying B10

```bash
pnpm test
tools/anomaly-attack.sh port-scan
tools/anomaly-attack.sh syn-flood
tools/anomaly-attack.sh rst-flood
tools/anomaly-attack.sh all
tools/anomaly-replay.sh /path/to/capture.pcap
REDIS_URL=redis://<redis-ip>:6379 tools/anomaly-replay.sh /path/to/capture.pcap
```

The attack commands generate deterministic capture traces and replay them
through the same analyser the proxy uses, so they need no root privileges or
raw-socket tools. With `REDIS_URL` set, alerts publish to the `anomaly` channel
and appear in the dashboard's **Anomalies** view with their evidence. For a live
run, start the full stack with `./up.sh`, establish the legitimate baseline with
the load generator first, then run the attacks and confirm alerts are absent
during baseline and present during each attack.

## pcap export (B9)

The proxy records every captured packet (B1) into `PCAP_EXPORT_PATH`
(`capture.pcap` by default) as a standard libpcap file, through `PcapRecorder`
and `PcapWriter`. The dashboard's **Export .pcap** button downloads a snapshot
of that file; capture continues into a fresh file immediately afterwards.

```text
dashboard /export  ->  GET /api/export  ->  proxy GET /api/export.pcap  ->  .pcap bytes
```

`PROXY_EXPORT_URL` tells the dashboard where the proxy is: `http://127.0.0.1:8080`
by default for host runs, `http://proxy:8080` in compose. Capture must be enabled
and at least one packet must have arrived, or the proxy endpoint returns
`503 capture_not_ready`; the dashboard maps that to a `502` with the same
detail. `/api/export.pcap` is intercepted before route matching so it is never
forwarded to the stub under `/api/*`.

The link-layer type comes from the capture session, never a hardcoded `1`. The
writer maps `@audc/pcap`'s `LinkType` to the pcap value: Ethernet 1, raw IP 101,
Linux SLL 113, NULL 0, radiotap 127. A WiFi NIC reports radiotap — writing `1`
makes Wireshark dissect every frame as Ethernet. The writer also stores the
capture's own microsecond timestamps and clamps `incl_len` to `snaplen` while
preserving `orig_len`, which is what makes a `tshark` spot-check agree instead
of drifting by a millisecond.

### Verifying B9 without a capture device

```bash
# tsx is a workspace-package dev dependency, so run it through the proxy package.
pnpm --filter proxy exec tsx ../../tools/pcap-selftest.ts /tmp/lambda-selftest.pcap 10000
tools/pcap-verify.sh /tmp/lambda-selftest.pcap
```

The first command writes 10,000 valid Ethernet/IPv4/TCP frames through the same
`PcapWriter` the proxy uses. The second checks packet count, malformed packets,
encapsulation, chronological timestamps and both length fields with
`capinfos`/`tshark`. For the full demo, generate traffic through the proxy
(including `/api/reset`), download the file, open it in Wireshark and filter
`tcp.flags.reset == 1`; the HTTP request that caused it appears in the Frames
view with the same trace ID — the project's thesis in one correlation.

## Parser validation (F8)

`tools/validate-parser.sh` proves the hand-written parser (B2) produces the
*same answer* as `tshark` on the same capture and logs the comparison to
`docs/parser-validation.md`. Wireshark is the verifier, not the competitor: any
disagreement is a bug in one implementation or the other.

```bash
tools/validate-parser.sh                 # validate every committed fixture
tools/validate-parser.sh a.pcap b.pcap   # validate specific captures
```

It runs non-interactively, needs no capture privileges, and exits non-zero on
any mismatch. Fixtures live in `tools/parser-fixtures/`: a real loopback capture
plus synthetic resets, retransmissions/out-of-order, chunked transfers, and
TCP-option/truncation/sequence-wrap edge cases. Regenerate the synthetic ones
(written by the same `PcapWriter` the proxy uses):

```bash
pnpm --filter proxy exec tsx ../../tools/make-parser-fixtures.ts
```

Two tshark settings are easy to get wrong:

- `-o tcp.relative_sequence_numbers:false` — tshark defaults to *relative*
  seq/ack, but the parser reads absolute wire values. The script runs a negative
  control without this flag to prove the harness catches the mismatch.
- Compare `tcp.window_size_value` (raw 16-bit field), not `tcp.window_size`
  (scaled by the negotiated window-scale factor).

The pure comparison logic is in `apps/proxy/src/l4/parser-validation.ts`
(unit-tested over known inputs); `tools/validate-parser.ts` and the shell script
are the file I/O around it. Timestamps are compared to microsecond tolerance,
and frames are aligned by `frame.number` so the IPv6 frames the parser skips
line up with those tshark's `ip && tcp` filter omits.

## Verification and replay quick reference

All replay tools need no capture privileges — they read a `.pcap` and run the
exact decode + analyse path, so netem runs can be evaluated offline and
reproducibly.

```bash
pnpm test                                    # all analyser unit tests

tools/handshake-replay.sh /tmp/lan.pcap       # B3
tools/rtt-replay.sh tools/parser-fixtures/chunked.pcap          # B5
tools/retransmit-replay.sh tools/parser-fixtures/retransmit.pcap # B4
tools/state-replay.sh tools/parser-fixtures/reset.pcap           # B6
tools/anomaly-attack.sh all                                      # B10 attack traces
tools/anomaly-replay.sh /path/to/capture.pcap                    # B10

tools/validate-parser.sh                                         # F8 differential validation
pnpm --filter proxy exec tsx ../../tools/pcap-selftest.ts /tmp/lambda-selftest.pcap 10000
tools/pcap-verify.sh /tmp/lambda-selftest.pcap                   # B9
```

Set `REDIS_URL=redis://<redis-ip>:6379` on any `*-replay.sh` to publish its
events into the dashboard instead of only printing them. Redis is exposed on the
compose network, not the host; find the container IP with
`sudo docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' lambda-redis-1`.

## Deployment and capture limitations

- **Docker deployment cannot capture live.** The proxy container's netns has
  only `eth0`/`lo`, so `CAPTURE_IFACE=wlp0s20f3` does not exist there; Compose
  clears the variable inside the container and capture starts disabled with one
  informational line. The container also runs with `CapEff=0`, so libpcap has no
  `CAP_NET_RAW` and `cap_add: NET_ADMIN` is inert. Consequences: the live
  handshake publisher prints nothing, the pcap writer never opens, and a stale
  `apps/proxy/capture.pcap` on the host is not refreshed. Use host-side capture
  plus offline replay, or set `CAPTURE_IFACE=eth0` on the proxy container to
  export bridge traffic.
- **Loopback trap.** Traffic to the host's own IP is delivered over `lo` and
  never touches the WiFi NIC, so a local `curl` produces an empty capture — load
  must come from the second machine.
- **netem scope.** `netem-up.sh` shapes the whole physical interface, not just
  the test flow. The `wan` profile is egress-only (~20 ms on one leg, so expect
  an RTT near 20 ms, not 40), and the `lossy` profile degrades interactive SSH.
  Always run `netem-down.sh` afterwards; it removes only the netem qdisc, never
  the default `mq` qdisc.
- **Tailscale / raw IP.** Tailscale traffic arrives as raw IP, which the
  Ethernet-oriented parser skips, so a phone-over-Tailscale load test populates
  Frames but not Connections.
- **Wireshark pcap format.** Replay accepts microsecond and nanosecond pcaps in
  both byte orders; this matters because Wireshark writes nanoseconds by
  default (magic `0xa1b23c4d`).
- **CI does no live capture.** GitHub-hosted runners grant neither `CAP_NET_RAW`
  nor a host interface; the privileged `test` step stays commented until there
  are unit tests that need no privileges. The pure functions (parser, RTT
  estimator, reassembly buffer) are where the test value is.
