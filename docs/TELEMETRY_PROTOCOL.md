# Telemetry Protocol

## Goals

The protocol must be:

- versioned
- append-friendly
- replayable
- transport-neutral
- backend-neutral
- cheap to emit
- explicit about missing/estimated fields
- safe to run without raw prompt capture

## Envelope

Every event carries a common envelope:

```json
{
  "schema": "sonder.observatory.event/1",
  "event_id": "01J...",
  "sequence": 1842,
  "event_type": "inference.token.generated",
  "wall_time": "2026-09-26T05:00:00.123456Z",
  "mono_ns": 9172231234,
  "session_id": "ses_...",
  "run_id": "run_...",
  "request_id": "req_...",
  "producer": {
    "name": "sonder-inference",
    "version": "0.1.0",
    "node_id": "main"
  },
  "sampling": {
    "level": "standard",
    "sampled": true
  },
  "attributes": {}
}
```

Optional correlation IDs:

- agent_id
- task_id
- model_instance_id
- device_id
- span_id / parent_span_id
- tool_call_id
- context_id
- kv_segment_id

## Event taxonomy

### Session/request

- `session.started`
- `session.ended`
- `request.queued`
- `request.started`
- `request.completed`
- `request.cancelled`
- `request.failed`

### Inference

- `inference.prefill.started`
- `inference.prefill.chunk`
- `inference.prefill.completed`
- `inference.decode.started`
- `inference.token.generated`
- `inference.sampling.candidates` (standard level; bounded per request)
- `inference.decode.completed`
- `inference.speculation.draft`
- `inference.speculation.accepted`
- `inference.speculation.rejected`

#### Tokens versus chunks

`inference.token.generated` reports visible output. Its `attributes.unit` says
what one event is:

- `"token"`: exactly `count` tokens (default 1). Only these events are token
  counts. Sonder-Inference emits them with `token_id` and `probability` when it
  samples tokens itself, and for backend-sampled tokens whose probabilities the
  backend reports (`llamaserver`), which also adds `probability_basis`
  (`"post_sampling"` or `"pre_sampling"`). `token_id` is sent only when the
  request's text capture policy is `on` or `full`: a token id maps one to one
  to output text, so it follows the same policy as the text. Bifocal / CPLM
  pointer-head producers may also attach optional `cplm_copy_gate` (`number` in
  `[0, 1]`): the per-token pointer-copy gate weight $g_t$ (`1` = pure pointer
  copy, `0` = pure trunk vocabulary). Because `cplm_copy_gate` is a pure float
  scalar with no text or token ID, it is safe to emit when `text_capture` is
  `off`; Observatory validates finiteness and `[0, 1]` bounds (rejecting `NaN`,
  `±Infinity`, negatives and values above `1 + 1e-6`) and renders the copy-gate
  attribution bar only when present.
- `"chunk"` (or any other non-`token` unit): a piece of backend-streamed text
  whose token count is unknown. Hidden reasoning ("thinking") tokens produce no
  chunk at all, so the number of chunk events says nothing about how many
  tokens were generated.
- no `unit`: read as `count` tokens (default 1) for producers that predate
  the attribute (the synthetic fixture, Sonder-Inference before `912503a`).

Authoritative counts arrive when the request ends: `request.completed`
`completion_tokens` with `token_counts_from_backend: true`, `chunks`, `ttft_ms`
(first visible output) and `total_ms`, and `inference.decode.completed`
`backend_eval_ms` (backend decode time, covering hidden tokens). Observatory
therefore takes a request's token count from the backend when reported and
from `unit: "token"` events otherwise, and never counts chunks. The token rate
divides by decode time (`backend_eval_ms`, else `total_ms - ttft_ms`, else
first output to the end of the request), never by session wall time.
`sampling.sampled` is not used to tell tokens from chunks: producers set it to
`true` on every event.

### Model/backend

- `model.load.started`
- `model.load.completed` (metrics, Sonder Inference contract). `attributes.model` names the model. When placement is known, `total_layers` (int) counts transformer blocks including NextN/MTP, and optional positive `nextn_layers` (int) counts those final blocks. `gpu_layers` (int) counts GPU blocks, excluding the output layer. Their zero-based indices run from `first_gpu_layer` (int) through `total_layers - 1`. A CPU-only load reports zero GPU blocks and a first index of `total_layers`. `output_on_gpu` (bool) covers output separately. `gpu_layers_requested` (int) is the count passed to llama.cpp, with -1 meaning all. When `tensor_overrides` (bool) is true, per-tensor overrides, MoE host caching or a mixed CPU/GPU device list make the count an approximate upper bound. `offload_source` (str) is `requested` for a calculation from load options or `observed` for backend readback. Optional `split_mode` (str) is `none`, `layer` or `row`. For one pinned and identified adapter, optional `devices` (array of str) contains its health `gpus[].id`, such as `gpu:0`. Optional `main_gpu` (str) gives that ID when `split_mode` is `none`. Placement describes the load independently of memory usage. Native llamacpp reports it. Ollama and a llamaserver child omit the offload fields. A resident model's health entry exposes the same facts in `models[].offload`.
- `model.unload`
- `model.adapter.attached`
- `model.adapter.detached`
- `backend.layer.timing` (deep mode; Sonder Inference, the contract)
- `backend.operator.activity` (deep mode; Sonder Inference, the contract)
- `backend.operator.started`, `backend.operator.completed` (legacy, still accepted)
- `backend.layer.entered`, `backend.layer.exited` (legacy, still accepted)

### Context / KV

- `context.created`
- `context.appended`
- `context.compaction.started`
- `context.compaction.completed`
- `context.forked`
- `kv.allocated`
- `kv.reused`
- `kv.evicted`
- `kv.moved`
- `kv.quantized`
- `kv.pressure`

### Scheduler/device

- `scheduler.enqueued`
- `scheduler.admitted`
- `scheduler.preempted`
- `scheduler.batch.formed`
- `scheduler.batch.completed`
- `device.memory.sample`
- `device.compute.sample`
- `device.transfer.started`
- `device.transfer.completed`

### Sonder orchestration

- `agent.spawned`
- `agent.started`
- `agent.message`
- `agent.completed`
- `agent.cancelled`
- `route.selected`
- `route.changed`
- `memory.retrieval.started`
- `memory.retrieval.completed`
- `tool.called`
- `tool.completed`
- `tool.failed`
- `retry.scheduled`
- `recovery.action`
- `guard.no_progress`
- `guard.duplicate_work`
- `guard.budget_pressure`

### Recorder/telemetry

- `telemetry.dropped`
- `telemetry.level.changed`
- `recording.started`
- `recording.rotated`
- `recording.completed`

## 3D Inference: sampling candidates (implemented by Sonder-Inference)

Status: **implemented by Sonder-Inference** for tokens it samples itself
(`token_logits`) and for backend-sampled token probabilities on backends
advertising `logprobs` (`llamaserver`; see Sonder-Inference
`docs/TELEMETRY.md`, "Backend-sampled token probabilities"). For one token the
`inference.token.generated` event is sent first and its
`inference.sampling.candidates` event after it.

| Event | Level | Attributes (envelope carries `request_id`, `model_instance_id`, `device_id`) |
| --- | --- | --- |
| `inference.sampling.candidates` | standard | per sampled token with a reported probability and at least one alternative, bounded per request (`token_probability_top_k` default 5, max 10; `token_candidates_stride` default 1; `token_candidates_max_events` default 256 per request): `index` int (same as the `inference.token.generated` `index`), `sampled_token_id` int (only when the request's text capture policy is `on` or `full`), optional `probability_basis` str (`post_sampling` / `pre_sampling`, matching `inference.token.generated.probability_basis`), optional `cplm_copy_gate` num in `[0, 1]` (safe with `text_capture: "off"`), `candidates` arr of `{token_id int (only with text capture `on` or `full`), probability num, text str (only with text capture; omitted when the producer cannot detokenize the candidate)}`, most probable first. Without text capture the event carries probabilities only, so it does not say which candidate was sampled. After `token_candidates_max_events` events (0 means no limit) the request sends no more candidates events, while its token events continue. Older producers that omit `probability_basis` or `cplm_copy_gate` remain supported. |

## 3D Inference: shared-prefix multi-agent GQA KV coalescing (optional)

When multiple concurrent agent sequences share an identical prompt prefix and
decode at the same position, Sonder-Inference's shared-prefix Multi-Agent GQA
decode coalescing kernel reads the shared KV prefix once per GQA group instead
of once per agent. Producers may attach optional bounded coalescing fields
(either flat on `attributes` or nested under `attributes.shared_prefix` /
`attributes.shared_prefix_decode`) on physical KV gauges (`kv.usage`,
`kv.sequence.usage`, `kv.pool.configured` — treated as latest per-`model_id`
gauges and reset on reload/unload) or per-step/batch events
(`inference.decode.completed`, `scheduler.batch.completed`, `kv.reused`,
`kv.allocated`, `request.completed` — accumulated as safe-integer deltas unless
`cumulative: true` is set):

| Field (or alias) | Type & bounds | Meaning |
| --- | --- | --- |
| `coalesced_agents` (`fused_decode_agents`) | int `0..4096` | Concurrent agent sequences fused in the shared-prefix decode group |
| `shared_prefix_tokens` (`shared_prefix_len`) | int `0..16777216` | Shared prompt-prefix length in tokens read once across the group |
| `kv_bytes_saved` | int `0..2^53-1` | KV cache DRAM/VRAM read bandwidth saved in bytes |
| `coalesced_steps` (`fused_decode_steps`) | int `0..2^53-1` | Fused decode steps executed |
| `kv_token_reads_saved` | int `0..2^53-1` | Redundant per-agent KV token reads eliminated |
| `kv_tile_quant` | closed enum (`<= 32` chars) | KV tile quantization format (`KVarN-Q8_0`, `KVarN-Q4_0`, `Q8_0`, `Q4_0`, `Q4_1`, `Q5_0`, `Q5_1`, `Q4_K`, `Q5_K`, `Q6_K`, `Q8_K`, `IQ4_NL`, `BF16`, `F16`, `FP16`, `F32`, `FP32`) |

Non-finite numbers (`NaN`, `±Infinity`), negative integers, out-of-range
counts, and unknown `kv_tile_quant` strings are rejected or ignored safely.
Observatory surfaces the Shared-Prefix Coalescing readout in the 3D Inference
Capabilities row, KV pool entity/selection readout, and event Inspector only
when `coalesced_agents > 0` or `kv_bytes_saved > 0`; single-request traces keep
their existing output unchanged.

## 3D Inference: reserved and proposed events

Status: **reserved / not yet emitted by Sonder Inference** (its
`docs/TELEMETRY.md` "Not emitted yet" and `docs/OBSERVATORY_CONTRACT.md`
"Deep backend mode", checked 2026-09-27 at `557d625`). The event names below
are already in this taxonomy; the contract docs define no attributes for
them, so the attribute shapes are **proposed** by Observatory for
Sonder-Inference to implement or change. Observatory's 3D Inference tab reads
exactly these shapes and draws nothing when they are absent
(docs/integration/inference3d.md). Emit them only when the backend exposes a
meaningful mapping (contract: "Do not fake architecture detail for
visualization").

| Event | Level | Proposed attributes (envelope carries `request_id`, `model_instance_id`, `device_id`) |
| --- | --- | --- |
| `backend.layer.timing` | deep | **Contract (Sonder Inference).** One per observed layer per sampled eval: `layer_index` int (0-based), optional `duration_ms` num and `timed_nodes` int (only when per-node timings were collected), plus `backend`, `eval_index`, `sample_every_n`, `node_count`, `op_count`, `backend_device`, `devices`, `eval_kind`, optional `batch_tokens`, optional `model` str (the name the model was loaded under, as in `model.load.completed`). Observatory reads `layer_index`, `duration_ms` and `model`: with `model` the layer belongs to that loaded model (its planes are a run of their own and can be linked to 3D Memory); without it the layer is told by its stream and index, as before. |
| `backend.operator.activity` | deep | **Contract (Sonder Inference).** One per ggml op type per sampled eval: `op_type` str, optional `duration_ms` num, plus `op_id`, `node_count`, `total_eval_nodes`, `backend_device`, `devices`, `eval_kind`, optional `model` str (the name the model was loaded under). No layer attribution. Observatory reads `op_type` and `duration_ms`; `model` is documented for producers and not used for the link, which is by layer. |
| `kv.pool.configured` | standard | **Contract (Sonder Inference), physical KV.** `scope` "physical", `model_id` int, optional `model` str, `n_ctx`, `type_k`, `type_v`, `bytes_per_token`, `total_bytes`, `device`. A model reload arrives as a new `model_id` for the same `model`; Observatory keeps only the highest numeric `model_id` per `model` and replaces the earlier entry. `model.unload` (which carries `model`, not `model_id`) drops that model's entry. A repeat for the same `model_id` clears that entry's usage gauge. |
| `kv.usage` | standard | **Contract (Sonder Inference), physical KV gauge.** `model_id`, `cells_used`, `cells_total`, `bytes_used`, `bytes_total`, `occupancy` (0..1). Models are kept separate by `model_id`; the 3D KV volume fill uses `occupancy` when no logical blocks or `kv.pressure` exist. |
| `kv.evicted` | standard (physical) / metrics (logical) | Physical (`scope` "physical", `model_id`): `seq_id`, `tokens`, `bytes`, `reason`. Logical (no `scope`): `blocks`, `total_evictions`. Both are counted in the KV row. |
| `kv.shifted` | standard (physical) | **Contract (Sonder Inference), physical KV.** `scope` "physical", `seq_id`, `p0`, `p1`, `delta` (cached positions shifted), `tokens_discarded`, `bytes_discarded`. Counted in the KV row as physical backend KV. |
| `backend.layer.exited` (legacy, accepted) | deep | `layer` int (0-based), `layer_count` int, `phase` str (`prefill` / `decode`), `step` int (generated-token index; 0 for prefill), `duration_ms` num; optional `tokens` int (tokens processed in this pass), `activation_rms` num, `attention_entropy` num (nats). Only values the backend measures. |
| `backend.layer.entered` | deep | optional; same `layer`, `phase`, `step`. Observatory counts it as layer activity only. |
| `backend.operator.completed` (legacy, accepted: `operator`, `layer`) | deep | `operator` str (backend's own name, e.g. `attention`, `mlp`, `rms_norm`), `layer` int or null, `phase` str, `step` int, `duration_ms` num |

What Observatory reads to explain an absent panel, per producer: the backend
named by `session.created.backend` / `model.load.*.backend`; its
capabilities from `backend.registered.capabilities` or, for live
connections, the discovery `links.health` document (`backends[].capabilities`,
same origin only); `request.started.sampler`; and the declared telemetry level
(discovery `sampling_level`, then health `telemetry.level`, else the highest
`sampling.level` seen). Layer planes need a backend advertising
`layer_telemetry` plus `--telemetry-level deep`; token probabilities work when
probability-bearing `inference.token.generated` events arrive or a backend
advertises `logprobs` or `token_logits` at `standard` level or above; top
alternatives work when `inference.sampling.candidates` events arrive (emitted
at `standard` level or above by `logprobs` backends and by Sonder's own
`token_logits` sampler). Sonder-Inference
backends advertise: `ollama` streaming, remote_process; `llamacpp`
tokenization, streaming, batched_prefill, deterministic; `llamaserver`
streaming, remote_process, embeddings, tool_calling, multimodal, logprobs
(plus speculative_decode, prefix_reuse, reranking in native mode); `mock`
optionally token_logits (docs/BACKENDS.md there).

## Text and sensitive payloads

Raw prompt/output/tool payloads are not required for the event graph.

Recommended fields:

```json
{
  "text_capture": "none|hash|redacted|full",
  "token_id": 1234,
  "token_text": null,
  "content_hash": "sha256:..."
}
```

Full text capture should be an explicit session policy.

## Counters vs events

Use counters/gauges for high-frequency resource state and events for state transitions. Observatory may derive periodic samples from cumulative counters.

## Compatibility

- additive unknown fields are ignored
- unknown event types remain visible as generic events
- breaking semantic changes increment the major schema version
- producers advertise capability flags at session start
- recordings preserve the exact producer/schema versions

## Live producer protocol v1

How a running producer (Sonder Runtime, Sonder-Inference, the fake producer)
serves telemetry to Observatory. Observatory owns these shapes:
`protocol/producer-discovery.schema.json` (discovery) and
`protocol/observatory-events.schema.json` (envelope, additive producer
fields). Producers implement them; `tests/conformance/` checks a running
producer (see tests/README.md). Observatory connects to each producer directly
and correlates their events itself; no producer relays another's telemetry.

### Discovery

`GET /.well-known/sonder-telemetry` returns `application/json`:

```json
{
  "schema": "sonder.telemetry.producer/1",
  "producer": {
    "name": "sonder-inference",
    "version": "0.1.0",
    "node_id": "host",
    "instance_id": "tel-cd5730d4b371a49d",
    "role": "inference",
    "synthetic": false
  },
  "event_schema": "sonder.observatory.event/1",
  "streams": [
    { "transport": "sse", "url": "/v1/telemetry/sse" },
    { "transport": "ndjson", "url": "/v1/telemetry/ndjson" }
  ],
  "resume": {
    "header": "Last-Event-ID",
    "query": "last_event_id",
    "retained_events": 8192,
    "oldest_sequence": 0,
    "next_sequence": 8192,
    "streams": {
      "samples": { "retained_events": 8192, "oldest_sequence": 1204, "next_sequence": 9396 }
    }
  },
  "auth": { "required": false, "schemes": ["bearer"] },
  "clock": { "mono_ns": "host-monotonic" },
  "sampling_level": "standard",
  "text_capture": "off",
  "links": { "health": "/v1/sonder/health" },
  "vocabularies": { "sonder.inference.events": 1 }
}
```

- Required: `schema`, `producer` (all six fields), `event_schema`, `streams`
  (at least one), `resume`, `auth`, `clock`. `role` is `inference`, `runtime`,
  `fixture` or `system` and `auth.schemes` lists only `bearer`: in v1 both are
  closed enums, so a document with another role or scheme is refused as a
  whole. `system` (an out-of-process OS and hardware collector such as Sonder
  X-ray) was added to v1 by the owner on 2026-12-04; an Observatory build from
  before that refuses its discovery document, and the stream URL can still be
  entered directly (docs/DECISIONS.md). Any further value needs
  `sonder.telemetry.producer/2`. Optional: `sampling_level`, `text_capture`, `links`,
  `vocabularies` (event-vocabulary majors, e.g. `{"sonder.runtime.events": 1}`).
- Stream URLs are absolute or relative to the discovery URL.
- Unknown keys are allowed everywhere and ignored.
- Observatory refuses a document whose `schema` is not
  `sonder.telemetry.producer/1` (another major) or whose `event_schema` is not
  `sonder.observatory.event/1`, and says so; the user can still enter a stream
  URL directly.
- Per producer: Inference lists `/v1/telemetry/sse` and `/v1/telemetry/ndjson`
  with links `health`, `identity`, `models`; Runtime lists
  `/v1/observability/events` (SSE) and `/v1/observability/events?format=ndjson`
  with links `ecosystem` and `trace`.

A URL given to Observatory is resolved as follows: an http(s) URL with an
empty path or `/` is a base URL (discovery is fetched from it); a URL ending in
`/.well-known/sonder-telemetry` is a discovery URL; anything else is a stream
URL. From discovery Observatory opens SSE, then NDJSON, then WebSocket, unless
a transport is forced. Observatory does not follow HTTP redirects on
discovery or stream requests (a redirect is reported as an error), and
refuses discovery documents over 64 KiB; producers serve both directly.

### Framing

- **SSE**: `Content-Type: text/event-stream; charset=utf-8`. The first write
  is `retry: 2000`. Each event is `id: <event_id>`, `data: <one envelope on
  one line>`, then a blank line. There is no `event:` field (Observatory
  dispatches only the default event name). When idle, a `: keepalive` comment
  every 15 s.
- **NDJSON**: `Content-Type: application/x-ndjson`, one envelope per line, a
  blank line as heartbeat every 15 s (Observatory ignores blank lines).
- Format selection on a shared path: the explicit path, then
  `?format=ndjson|sse`, then `Accept`.
- WebSocket (one NDJSON frame per batch) remains supported by Observatory for
  other producers; Runtime and Inference do not serve it in v1.

### Envelope identity and clock

- `event_id = <producer.instance_id>-<sequence>`; `sequence` is contiguous per
  (producer instance, sequence stream) from 0. Events dropped before
  sequencing take no number.
- **Sequence streams.** A producer may number a second stream of events apart
  from its default stream, so that retention can differ per stream without
  leaving holes in either (a shared number space cannot keep old lifecycle
  events and drop old periodic samples without a hole). `producer.stream`
  names the stream: absent or `null` is the default stream, and the only named
  stream today is `"samples"` (periodic `*.sample` events, Sonder-Inference).
  A `samples` event's id is `<producer.instance_id>-s<sequence>`. The
  producer decides membership; consumers read `producer.stream` and never
  infer it from `event_type`. Other producers (Runtime, the fake producer)
  have one stream and send no `producer.stream`. Consumers key gap detection
  on (instance, stream); request, session, GPU and dropped-report identities
  stay on the producer instance alone. The schema id stays
  `sonder.observatory.event/1` (additive optional field).
- `producer.role` (`inference`, `runtime`, `fixture`, `system`) and `producer.synthetic`
  (true only for synthetic data such as a mock backend) are additive optional
  envelope fields; `producer.instance_id` names the producer instance (and
  `producer.stream`, when present, the sequence stream within it). Each of
  these may be absent or `null` ("not stated"; `synthetic: null` counts
  as not synthetic). Present with another type (for example
  `"synthetic": "true"`), the event is rejected: the v1 schema declares these
  types, which were undeclared before (see docs/DECISIONS.md).
- Instance ids: Inference `tel-…`; Runtime `rt-<12 hex>` per process, with
  process session id `rts-<same hex>`.
- `mono_ns` is the host monotonic clock (`clock.mono_ns: "host-monotonic"`):
  on Linux both C++ `steady_clock` and Python `time.monotonic_ns` read
  `CLOCK_MONOTONIC`, so producers on one host merge correctly by `mono_ns`,
  then `sequence`. v1 supports same-host merging only: producers on different
  hosts, macOS/Windows clock sources after sleep, and Windows Python before
  3.13 are not comparable. `node_id` is the OS hostname; `wall_time` is RFC
  3339 UTC with milliseconds and `Z`.
- `mono_ns` is an integer from 0 to 2^53 - 1 (9007199254740991). An event
  above that is rejected. A since-boot clock passes it after about 104 days
  of host uptime, and from then on every event from that host is rejected
  until the host restarts (docs/telemetry-schema.md, "Clock range").

### Resume

- `Last-Event-ID` wins over `?last_event_id=`. The cursor is one event id, or
  several separated by `,` (at most one per sequence stream, any order,
  optional spaces), for example `tel-ab12-41,tel-ab12-s97`. Each member is
  split at its last `-` into instance and tail; the tail is `<sequence>`
  (default stream) or `s<sequence>` (samples stream). The rules below apply
  to each stream independently.
- Same instance and `seq + 1` is still retained: replay from `seq + 1`, then
  go live.
- Same instance but older than that stream's retained window: an SSE comment
  `: resume-gap <from>-<to>` (default stream) or `: resume-gap s<from>-s<to>`
  (samples stream), as its own block directly before the first replayed event
  of that stream, then the whole window of that stream. At most one per
  stream per connection; a fresh connection never gets one. Observatory shows
  the sequence gap.
- No member for a stream, a member of a different instance (the producer
  restarted), or a malformed member: replay the whole retained window of that
  stream, then go live. Observatory keys streams by instance, so a restart
  shows up as a new stream, not as a gap.
- `?since=now`: live events only, from every stream.
- The replay interleaves the streams in original emission order. A client
  that sends only the last id it saw (a plain EventSource) still works: the
  other stream replays its whole window and the client drops duplicates by
  `event_id`. Observatory sends one member per stream.
- Discovery `resume.retained_events`, `oldest_sequence` and `next_sequence`
  describe the default stream; `resume.streams.<name>` (optional) carries the
  same three fields for a named stream.
- A named stream is a sliding window with no "latest per key" guarantee: a
  producer that wants a sample type visible to late subscribers re-emits it
  periodically.

### Heartbeats and backpressure

- Each producer keeps a bounded ring per sequence stream (Inference 8192 per
  stream, Runtime 4096 by default) with a cursor or queue per subscriber. Emission is O(1), does no
  I/O, never blocks and never raises into the caller.
- A slow subscriber loses its oldest undelivered events. The loss is per
  subscriber: it is visible to that subscriber as a sequence gap, announced on
  SSE with a `: dropped <n>` comment, and counted by the producer. It is not
  sent as `telemetry.dropped` on the shared stream, because
  `telemetry.dropped` already means the producer's own emission drops
  (Inference: bus-queue drops with a cumulative `dropped_events`) and every
  subscriber would otherwise see one subscriber's loss.
- `telemetry.dropped` counts (`dropped_events`, fixture `dropped_count`) are
  cumulative per producer instance. Observatory reports the latest value per
  instance, summed over instances; a report without a count adds nothing.
- At most 8 subscribers per producer; over the cap the producer answers 429
  with `Retry-After`, and Observatory retries with backoff.
- Observatory's own client buffer is bounded too: HTTP streams pause reading
  (TCP backpressure) and WebSocket drops the oldest events, counted in the
  connection status.

### Auth and CORS

- Loopback by default. Observatory refuses plain `http://` and `ws://` to a
  non-loopback host, URLs with credentials, and `token` / `access_token` query
  parameters. Non-loopback connections need `https://` plus a bearer token.
- A token is sent only as `Authorization: Bearer <token>` on HTTP requests
  (discovery and stream) to the producer it was given for. Observatory never
  puts tokens in URLs, never logs or persists them, refuses a token on a
  WebSocket stream (browsers cannot send the header there), and refuses to
  send a token to a discovered stream on another origin.
- Browser requests always carry `Accept` and `Cache-Control: no-store` (plus
  `Last-Event-ID` on resume and `Authorization` with a token), so every
  cross-origin producer must answer the CORS preflight: `Access-Control-Allow-Origin`
  (the exact origin), `Access-Control-Allow-Methods` including `GET`,
  `Access-Control-Allow-Headers` including `Accept, Authorization,
  Cache-Control, Last-Event-ID`.
- Inference: exact-match `--cors-origin` allowlist with the Observatory dev,
  preview and Tauri origins as defaults; bearer token with `--token-file`.
- Runtime: admin authorization as for `/v1/observability/trace`, and an
  exact-match origin allowlist. The telemetry routes should use a
  route-scoped allowlist (`SONDER_OBSERVATORY_ORIGINS`) rather than the global
  `SONDER_CORS_ORIGINS`, because the global list also grants admin routes in
  local-open mode; which one a Runtime build honours is the Runtime's to
  document. Observatory's error messages name both.

### Correlation across producers

- A Runtime chat turn has one id R. Runtime events use `request_id = R` and
  `run_id = R`; Runtime sends R to Inference as `X-Sonder-Parent-Request-Id`
  and `X-Sonder-Run-Id`.
- Inference events for that request have `run_id = R`, their own unique
  `request_id`, and `attributes.parent_request_id = R` on `request.queued`,
  `started`, `completed`, `cancelled` and `failed`.
- Observatory groups by `run_id` and links `parent_request_id` to
  `request_id` across producers; metrics key request spans by
  (producer stream, `request_id`).

### Open questions (recorded, not decided here)

- Subscriber-loss counters in discovery or health: the protocol says
  producers count per-subscriber losses (for example as
  `subscriber_dropped_events` in their stats) but pins no discovery field for
  it; discovery allows additive keys, so a field can be added without a new
  major once producers agree on it.
- A read-only, short-lived telemetry capability issued by Runtime (instead of
  the admin key) is not specified yet; until then remote Runtime telemetry
  needs the admin bearer token.
- Cross-host clock alignment is out of scope for v1.

## OpenTelemetry bridge

A bridge may map selected Sonder events/spans/metrics into OpenTelemetry for external tooling. The Observatory schema remains the richer domain model for token/cache/agent semantics.
