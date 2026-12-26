# 3D Inference tab (src/inference3d)

The "3D Inference" tab (`?view=3d`) draws the request pipeline that Sonder
producers actually report, in three.js, at the replay cursor (live mode
follows the latest event). It is the concept board's "3D Inference View"
(`docs/assets/concepts/standalone-live-inference.png`) with the illustrative
parts replaced by telemetry: model layers, operators and token
probabilities appear only when a producer sends them.

## What the scene means

| Visual | Meaning | Source events |
| --- | --- | --- |
| Depth (x), left to right | Pipeline stages: Route → Queue → Prefill → [Layers] → Decode → Output | see stage rules below |
| Stage plane | One stage; outline pulse = stage event rate over the last 5 s (steady when idle or with reduced motion) | events mapped to the stage |
| Row (y) | One model on one node (`producer.node_id` × model name); bands group rows per node | model from `route.selected.model`, `request.completed.model`, `requested_model`, `session.created.model`, `model.load.*.model`, else `model_instance_id` |
| Sphere | A request (blue, Inference) or a Runtime turn (purple) in flight; green completed, red failed, amber cancelled | request lifecycle |
| Sphere size | Backend-reported tokens: `completion_tokens` (decode.completed or a backend-counted outcome), else `prompt_tokens`; smallest when not reported | |
| Sphere opacity | Age since the request finished (fades over 60 s, floor 0.3) | |
| Purple line | Runtime turn → the Inference request it caused (`parent_request_id`) | |
| Small cyan point | One sampled output event (`inference.token.generated`, usually `unit: "chunk"`); size = `bytes`; drifts from Decode to Output and fades over 8 s | |
| Box | Logical KV pool per producer instance; fill = blocks in use (`kv.allocated` − `kv.freed`) / `scheduler.configured.kv_num_blocks` (or `kv.pressure` `total_blocks`); amber/red for `kv.pressure.level` high/critical | `kv.*`, `scheduler.configured` |
| Thin planes L0…Ln | Only with `backend.layer.*`; brightness = `activation_rms` when reported | reserved events |
| Cube above a layer | Only with `backend.operator.*` (purple attention, cyan MLP, grey other) | reserved events |
| Amber bars beside Output | Only with `inference.sampling.candidates`: the alternatives of the newest token that has a candidates event; most probable at the top, length = probability | `inference.sampling.candidates` |
| Rows of standing bars ("Token alternatives" view only) | The newest tokens of one request that have a candidates event, up to 32: one row per token, newest in front, bar height = probability (see "Token alternatives") | `inference.sampling.candidates` |
| Bar with a cap and an outline ("Token alternatives" view only) | The candidate that was sampled. Drawn only when the events carry token ids and the candidate is among the five drawn | `sampled_token_id`, candidate `token_id` |
| Outline cube | The selected entity | |

Stage rules (`stageOfEvent`, src/inference3d/derive.ts): Runtime
`request.started`/`route.*` → Route; `request.queued`, `scheduler.enqueued`,
`scheduler.preempted`, and `request.started` with `scheduled: true` → Queue;
`request.started` (unscheduled), `scheduler.admitted`, `scheduler.prefill.*`,
`kv.allocated`/`kv.reused`, `inference.prefill.started` → Prefill;
`inference.decode.started`, `inference.token.generated` → Decode;
`request.completed/failed/cancelled` → Output. `inference.prefill.completed`
and `inference.decode.completed` arrive at request end, so they count as
stage activity but never move a request back. Only `scheduler.preempted`
moves a request backwards (to Queue).

Every mapping is in the visible legend (UX.md "3D semantics").

Parent lines use the parent ID observed on a producer-scoped request's
lifecycle and pipeline evidence at the cursor. Known conflicting run IDs exclude a Runtime candidate; an absent run
ID is unknown. If a request reports different parent IDs or different known
run IDs, or several compatible Runtime instances share the parent ID, the
scene withholds the line instead of choosing an arbitrary instance. The
original evidence stays inspectable. The Inspector's Parent request group
can list multiple compatible evidence candidates; a drawn line requires one
unambiguous retained target. These are consumer derivations and change no
producer fields or protocol schema.
As with the existing pipeline derivation, only stage-moving events create a
request. Earlier nonmoving facts do not retroactively set lineage, and event
classes outside request lifecycle, stages, KV and scheduler do not contribute
parent/run facts to this view. Inference's supported parent metadata is on
the five request lifecycle types.

### Who owns the KV cache (`kv.sequence.usage`)

Sonder Inference sends `kv.sequence.usage` (physical, standard level): one snapshot of every sequence
(slot) of a model's context, with `state` active, idle or empty, the request that holds it (or held it
last) and how long it has been idle. The tab shows it as text in the KV pool row of the entity table
(and so in the selection facts), after the physical gauge, one model at a time. No box, line or link
is drawn for it, and the request id is text only.

- One sequence: "Sequence 0: in use by request req-1", "Sequence 0: in use, request not reported",
  "Sequence 0: idle at last report" and "Sequence 0: empty". An idle sequence adds how long ago the
  report was, from the event to the replay cursor (", 12 s ago", ", 5 min ago", ", 2 h ago"), and its
  `idle_ms` when that is one second or more ("idle 42 s at last report"). With one slot the idle report
  comes at release, so `idle_ms` alone is about 0. `last_request_id` is not sent and not read.
- More than one: "4 sequences: 2 in use, 1 idle, 1 empty; in use by requests a, b" (at most 3 ids, then
  "and N more"). When the list was cut or entries were left out the count says "at least 64 sequences",
  plus "N entries could not be read" for malformed ones; "no sequences reported" only for an empty list.
- A request id over 24 characters is cut in the middle ("req-xxxxxxxx…xxxxxxxxxxx"); the whole id is
  in the title of the cell and of the selection line, and long text wraps.
- "updates up to 10 s apart" when `delivery` is `batched`; "sequences share cells, so their lengths add
  up to more than the pool" when the cells add up to more than `n_ctx`.

The newest snapshot per `model_id` is kept (at most 64 sequences, one per `seq_id`; malformed entries and a negative `idle_ms` are dropped). A
batched snapshot older by `observed_ms` than the direct one held does not replace it, a later
`kv.pool.configured` clears it, and `model.unload` drops it. Without the event the row is unchanged.
Tests: `tests/inference3d/kv-sequence-owner.test.ts`, `e2e/inference3d.spec.ts`.

### Shared-prefix KV coalescing & token `cplm_copy_gate` attribution

- **Shared-prefix KV coalescing (`src/query/sharedPrefix.ts`).** When a producer reports active shared-prefix
  Multi-Agent GQA decode coalescing (`coalesced_agents > 0` or `kv_bytes_saved > 0`, plus optional
  `shared_prefix_tokens`, `coalesced_steps`, `kv_token_reads_saved`, and closed-enum `kv_tile_quant` such as
  `KVarN-Q8_0`), `derivePipeline` attaches `KvPool.sharedPrefix`, appends a concise
  `shared-prefix coalescing: …` clause to the KV pool row and selection badge, renders a producer summary pill
  in Capabilities, and adds a `shared-prefix KV coalescing` section in the Inspector. When absent or zero,
  nothing is added and single-request traces stay byte-identical.
- **Token copy-gate (`cplm_copy_gate`).** When `inference.token.generated` or `inference.sampling.candidates`
  carries a finite `cplm_copy_gate` in `[0, 1]` (safe when `text_capture` is `off`), the Token probabilities
  panel renders a `copy gate` bar and pointer-vs-trunk percentage line (`CPLM copy gate …% pointer copy · …%
  trunk vocab`), the token entity state includes `copy gate …`, and the Inspector adds a
  `token copy-gate attribution` section. Omitted completely when absent.
  Tests: `tests/inference3d/shared-prefix-and-copy-gate.test.ts`.

## Availability ("Capabilities")

Each producer stream gets a row with one chip per concept panel (Stage
pipeline, Layer internals, Operator activity, Token probabilities, Top
alternatives, KV cache pool, Output text): available, not available, waiting
for data, or not applicable (Runtime). The reason is derived from what the
producer declares (src/inference3d/capabilities.ts): the backend its
sessions/models name, that backend's capabilities from
`backend.registered` or the live health document, `request.started.sampler`,
the telemetry level, and the text-capture policy. The level is taken in this
order: discovery `sampling_level`, then health `telemetry.level`, then the
highest `sampling.level` seen on events. Example for an Ollama-backed Sonder
Inference declaring `standard`: "backend `ollama` does not expose layer
telemetry (no `layer_telemetry` capability advertised) and telemetry level is
`standard`, not `deep`; layer data needs a backend advertising
`layer_telemetry` at `--telemetry-level deep`; no Sonder Inference backend
advertises it yet". When token probabilities arrive without
`inference.sampling.candidates` events, Top alternatives says the backend
emits probabilities but no candidates events (and that it does not advertise
`token_logits` when that is known).
When layers are absent the scene collapses to the stage pipeline and says so
in a notice above the canvas. The event shapes are in
[TELEMETRY_PROTOCOL.md](../TELEMETRY_PROTOCOL.md) "3D Inference: reserved and
proposed events".

The live client fetches the health document named by discovery
`links.health` (same origin as discovery, the producer's token, no
redirects, 64 KiB cap; `src/ingest/live/health.ts`) and keeps it on
`ProducerConnection.health`.

## Token alternatives

The pipeline view (the default) is the view it was before the token
alternatives ridge, and it reads nothing of the ridge. Everything the ridge
adds is in the "Token alternatives" section below the scene, behind the
"Token alternatives" button of the camera row, or in the view that button
opens. The section and the button are always in the document. Both are
hidden while there is no row to show at the cursor: no candidates events,
or none with a readable candidate. The button is also hidden while the
shown request has a single row or the scene cannot draw.

- Pipeline view (the default, and after "Reset view"): beside Output, the
  bars of the newest token that has a candidates event among the last 40
  token entries of all requests (`MAX_TOKENS`): five horizontal bars, most
  probable at the top, length = probability, in the place, of the size and
  material they had before. This is the pipeline's own rule (`scene.ts`,
  "Output distribution"). It follows no selection and no request. With two
  requests emitting, the bars are those of the request that sent the newest
  candidates event. Once 40 newer token entries exist without a candidates
  event (a producer's per-request cap, or a wide stride), there are no bars
  and no legend entry for them. The legend, the canvas summary and "Scene
  entities" are the pipeline's own too.
- How that is kept: `PipelineCore` (`model.ts`) is the model without the
  ridge fields. The scene's `update`, `layoutScene`, `renderLegend` and
  `renderPipelineSummary` are typed on it, so a read of ridge state on that
  path does not compile. `buildEntityRows` is the code it was.
  `tests/inference3d/pipeline-parity.test.ts` compares the bars, the
  legend, the summary and the entity rows with the rule as it stood before
  the ridge, on models whose ridge fields throw when read.
- Two things in the default layout differ from before, and only these. The
  legend entry for the bars reads "top alternatives of the newest token that
  has a candidates event"; it read "of the latest token", which was not what
  was drawn. And the selection readout of a token that is a row of the shown
  ridge also names its candidates and the rank of the sampled token. That
  readout lasts as long as the token is one of the shown rows (up to 32),
  which is longer than the token is one of the pipeline's token entities.
  Select the bars beside Output and let the next token with a candidates
  event arrive: the readout still describes the selected token, where it
  read "The selected entity does not exist at the replay cursor." before. It
  reads that again once the token is no longer a shown row. "Scene entities"
  and the mark in the scene keep the pipeline's rule in the pipeline view,
  so the token is not listed or marked there. `pipeline-parity.test.ts` pins
  the readout at the end of each recording and across such a cursor advance.
- Token alternatives view: the "Token alternatives" button in the camera row
  cuts to a close framing of the block (no camera animation) and draws every
  row of one request, up to 32. Candidates run across a row, most probable
  on the left. The bar height is the probability. Rows recede by token: the
  newest is in front, each older token is one step behind it. Rows are
  opaque. An older row's colour is mixed toward the surface colour, by up to
  60 percent for the 32nd row (`ridgeRowTone`), so no depth sorting is
  involved. Position carries the order and the tone only supports it. One
  canvas label names the block: "Token alternatives · request <id>". It lies
  on the floor in front of the newest row. The camera stands at the front
  right, raised, so the pipeline is not between the camera and the block and
  the stage labels stay off it. This view draws no bars beside Output.
- Which view: one rule, `ridgeView` (`tokenRidge.ts`). Without a canvas (no
  WebGL 2, or a lost context) there is no view of the scene. Else the Token
  alternatives view is shown when the user asked for it and the shown ridge
  has more than one row. Else the pipeline view. The panel asks once per
  change (`ridgeFor`) and the legend, the note, the button and the scene
  follow the answer. The scene decides no view: it draws the rows it is
  handed, or the pipeline's bars when it is handed none.
- The button is shown only when the shown ridge has more than one row and
  the canvas is live, and is hidden otherwise. It is a toggle
  (`aria-pressed`), reachable by keyboard: pressing it again leaves the
  view, and so does "Reset view". The wish is kept while
  scrubbing: when the ridge at the cursor has one row or none the pipeline
  view is drawn, and the Token alternatives view returns with the rows. When
  the button hides while it has the keyboard focus, the focus moves to
  "Reset view".
- Words: every sentence the ridge adds to the page comes from one pure
  function, `ridgeWords` (`tokenRidge.ts`): the note above the table, the
  table's caption, the legend entries of the Token alternatives view, the
  clause of the canvas summary, the canvas label and the button's state. The
  section, the legend, the summary and the scene receive finished strings.
  Without a canvas no sentence mentions a scene, a bar or a button. No
  sentence mentions the bars beside Output, because they may be another
  request's token. `tests/inference3d/ridge-words.test.ts` checks this over
  a grid of states.
- Which request (the section and the Token alternatives view): the selected
  request when it has candidates at the cursor. A selected ridge row keeps
  its own request. Otherwise, among the requests in flight at the cursor
  that have candidates, the one that started first (ties by request id), so
  two live requests do not take turns. When no request in flight has
  candidates it is the request that owns the newest candidates event. One
  request is shown at a time. The note, the legend entry of the Token
  alternatives view and the canvas label name it. Rows of different requests
  are never mixed, also when two requests emit interleaved and when a
  request id is used again.
- A selected request whose rows are not the ones shown: the note and the
  legend entry of the Token alternatives view say why. Either it has no
  candidates events at the cursor, or it has some and none has a readable
  candidate, or its candidates are no longer kept.
- Rows: that request's last 32 tokens that have a candidates event
  (`TOKEN_RIDGE_ROWS`), in the order the candidates events arrived. A
  repeated candidates event for a token replaces that token's row in place.
  A token without a candidates event (stride, or the per-request cap) is
  left out. It is not drawn as an empty row.
- Candidates without a request id are grouped by producer stream and
  session, one row per token. A token is known there by its session, its
  index and the token event it stands on. A later candidates event for the
  same session and index replaces the token's row in place, as it does with
  a request id, so one token has one row and one entity id, and the row
  shows the newer event. A token event with that index that carries a
  probability, between the two candidates events, starts a new token
  instead: an index names a token only
  within a request, and that is how a second generation in the same
  session, whose indexes start again at 0, keeps its own rows. Events
  without an `index` cannot be tied to one another, so each candidates
  event without one is a row of its own, with its own id. No two rows of a
  ridge share an entity id; `pipeline-parity.test.ts` checks that for every
  fixture, cursor and kept request. The words then say "events without a
  request id" where they would say "request", and the first column of the
  table is headed "Candidates event" instead of "Token". The legend entry
  and the caption say "one candidates event per row" and "the newest rows":
  every row shows one candidates event, but not every candidates event has
  a row, and a row that took a later event keeps its place, so the rows are
  not called the newest events. The note counts every candidates event next
  to the rows shown.
- Counts: the note gives the number of candidates events of the request at
  the cursor, how many of them had no readable candidate, and the rows shown
  ("at most 32"). The counts are read off the events and kept for every
  request (`tokenRidgeFacts`), so they stay right past 32 rows.
- Output newer than the front row: the front row is the newest token that
  has a candidates event, which may not be the newest output. With token
  indexes the note and the legend entry of the Token alternatives view say
  "The request's output has reached #300; the newest token shown is #255."
  when the highest `index` on the request's `inference.token.generated`
  events is above the front row's. It says "output" because a producer's
  `index` counts every output event, also `unit: "chunk"` ones. Without an
  index on either side, and for events without a request id, only the order
  of arrival is claimed: "3 output events of this request arrived after its
  newest candidates event." Every candidates event resets that count.
- Columns: the candidates in the order given, most probable first. The read
  model keeps at most 16 per token (`MAX_ALTERNATIVES`). The scene draws
  the 5 most probable (`TOKEN_RIDGE_COLUMNS`). The readout gives all of
  them, and in the Token alternatives view the note says when the scene
  draws fewer than were reported.
- Sampled token: `sampledRank` is the position of the sampled token among
  the candidates, matched by token id only. In the Token alternatives view its
  bar gets a cap and an outline (a shape, not a colour). A rank beyond the
  fifth candidate has no bar to mark. The rank is never worked out from equal
  probabilities. The pipeline view marks no bar, as before.
- Selected token: in the Token alternatives view the selected row gets a frame
  around that row only, with a solid block at each end, outside the bars. The
  mark differs from the sampled mark in shape and place. In the pipeline view
  only the token the pipeline's rule picks has bars, so any other selected
  token is shown by the table and the readout alone.
- Token identities: Sonder Inference sends `sampled_token_id` and the
  candidates' `token_id` and `text` only when the text capture policy is `on`
  or `full`. Without ids no bar is marked, candidates are labelled by rank
  (`#1` is the most probable), and the readout and the table say "token
  identities are not captured (text capture is off)", with the declared
  policy's own name in place of "off" when it is another one. When no policy
  was declared, when ids are missing although the declared policy allows
  text, or when only some ids are present, the text says "token ids are not
  reported, so the rank is unknown". "Sampled token outside the top K" is
  used only when the sampled id and every candidate id are present and none
  of the candidates is the sampled token. With ids but no text, candidates
  are labelled `token <id>`. With text allowed they are labelled by their
  text.
- Text equivalent: the "Token alternatives" section lists the rows the Token
  alternatives view draws, newest first, with the token index, the sampled
  token, the top probability and the rank of the sampled token. A row's
  button selects that token and keeps the keyboard focus when the rows are
  replaced. The section is the path without WebGL 2 and while the context is
  lost. It does not describe the bars beside Output of the pipeline view,
  which may be another request's token. Its heading, note and scrolling
  region are created once; an update replaces the table body, the caption,
  the first column's head and the note text, so the scroll position is
  kept. It is hidden when there is no row to show at the cursor (no
  candidates events, or none with a readable candidate). The reason is then
  in the "Top
  alternatives" part of the token panel and in "Capabilities", as before.
- Picking: every row drawn in the Token alternatives view is a token entity
  (`tok:<event_id>`). Clicking its bars or its button in "Token
  alternatives" selects it and opens its candidates event in the Inspector.
  The selection readout names its candidates. "Scene entities" lists the
  ridge's rows only while the Token alternatives view draws them; in the
  pipeline view it lists what it did before (at most two token entities).
  In the Token alternatives view it lists what that view draws: a token of
  the pipeline's that is not a row of the shown ridge is left out, because
  the bars beside Output are not drawn there, and the scene marks no
  selection for it. Its readout stays while it is selected.
  Ridge bars have the pick priority of output points, so of a bar and a
  point under the pointer the nearer one is picked.
- Read model: `derivePipeline` keeps the candidates per request
  (`tokenRidgeSources`) and the counts per request (`tokenRidgeFacts`), and
  builds rows only for the request shown (`tokenRidgeRows`, built on first
  use and then reused). Nothing the pipeline's own fields are computed from
  changed.
- Open points, not built here. Token ids are shown whatever the declared
  text capture policy, as in the token panel; withholding them is a privacy
  decision for [SECURITY_PRIVACY.md](../SECURITY_PRIVACY.md). The wish for
  the Token alternatives view outlives a recording, like the selection: the
  panel's input carries no recording identity, so a reset needs a session
  key from the integrator. Two producer streams that use the same request
  id read the same in the labels. So do two uses of one request id on one
  stream: both are named by that id in every sentence, which can read "The
  selected request r1 has no candidates events at the cursor; the rows are
  those of request r1." That needs a producer that breaks the protocol's
  rule that every Inference request has its own unique `request_id`. A
  producer that sends more than 16 candidates has its ranks counted over
  the 16 kept. The next three limits need a stream that breaks two protocol
  rules: the envelope of a candidates event carries a `request_id`, and for
  one token the `inference.token.generated` event is sent first and its
  `inference.sampling.candidates` event after it. Sonder Inference keeps
  both, so it is not affected; `token-ridge.test.ts` pins each of the
  three. First, on a stream that sends no request id and a token's
  candidates event before its token event, a row is made from what the
  token entity of that session and index held when the candidates event
  arrived. For the first such event that is the candidates event alone:
  the probability and the text of the sampled token from the later token
  event are missing, and the row's event is the candidates event. Second,
  a later candidates event for that session and index, after the token
  event, makes a second row with its own id, because the token event in
  between made it a new token. That row carries the earlier token event's
  probability, text and token id, and its rank is matched from that id,
  beside the later event's candidates. When the indexes started again in
  between (a second generation in the session), those are the first
  generation's, and the second generation's own token event does not
  correct the row. Third, a second row also appears when enough newer token
  entities separate two candidates events of one token for the token panel
  to have dropped the token (it keeps the last 40 to 80, `MAX_TOKENS`). Two
  producer streams that share a session id and send no request id have
  their candidates grouped apart, but the token panel's requestless token
  is keyed by session and index without the stream, as it was before the
  ridge. The two streams then write into one token entity, so the two
  ridges can each hold a row with the same entity id, and a row of one
  stream can carry the other stream's token event. That needs the same two
  protocol rules broken. Selecting a request that has a single row while
  the Token alternatives view is shown returns to the pipeline view and
  hides the button, because the view needs more than one row. The wish is
  kept, so the view returns as soon as the shown ridge has more than one
  row again. The legend entry of the Token alternatives view does not
  mention candidates events without a
  readable candidate; the note does. "Newest" means last arrived
  everywhere, so a producer that sends candidates out of token order gets
  its rows, and its front row, in arrival order. A selected request that
  the scene no longer keeps still decides which rows the section shows
  while its candidates are kept. No unit test builds `Inference3DPanel`:
  its wiring (`select`, `render`, `applyRidge`, `listedRows`,
  `sceneSelection`, `entityRow`) is covered by `e2e/inference3d.spec.ts`
  only, and the functions it calls by the unit tests. In a live
  stream, when the shown request ends and the next request has a single
  candidates event, the Token alternatives view returns to the pipeline
  view until that request's second row arrives. The button is hidden for
  that time, and the focus moves to "Reset view" if the button had it.
  Whether to hold the previous request's rows until then is a UX decision.
  Two costs are not measured: `derivePipeline` resolves the request key of
  a candidates event twice, and the panel scans the visible events
  backwards for the request labels whenever the shown rows change. And
  "Reset view" frames the pipeline at once while the ridge rows leave with
  the scene's next update, which can be up to 100 ms later
  (`SCENE_UPDATE_INTERVAL_MS`).

## Linked focus

3D Inference and 3D Memory share one focus: a loaded model and, optionally, one of its layers
(`src/focus/focus.ts`). See "Linked focus" in [xray3d.md](xray3d.md) for when a model is linked and for the
3D Memory side.

- **Loaded models.** `derivePipeline` lists the models loaded at the cursor (`PipelineModel.models`, from
  `model.load.completed` and `model.unload`) and how each is linked (`modelLinks`). In a recording with X-ray
  events they are rows of kind "model" in "Scene entities"; without X-ray events nothing is listed and no
  line about the link is shown.
- **Structure planes.** A model that a model file of 3D Memory names, whose load reports `total_layers` (up to
  512) and for which no layer timing is in view, gets one plane per layer: an outline with no fill and no
  pulse, with the state "structure only, no timing at this level". Its evidence is the load event. A model no
  model file names, and a recording without `total_layers`, is drawn exactly as before.
- **Layer ownership.** A `backend.layer.timing` event that carries `model` belongs to that loaded model, and
  each model's planes are a run of their own; such events land on one plane per layer whether or not they
  also carry the model instance ID. An event without `model` keeps the layer id of stream and index. After
  `model.unload`, timing that names the model does not list it again; a new load does.
- **Setting it here.** Selecting a plane or the model's row of a linked model sets the focus; selecting one of
  a model that is not linked leaves the focus as it is. A request of a linked model sets the model as a whole.
- **Receiving it.** The plane of the layer gets two frames, one inside the other, in the text colour; its
  button in the stage rail and its row in "Scene entities" carry the words "in focus", and the legend names the
  frame. Nothing is derived or laid out again for a focus change, the camera does not move and this tab's
  selection stays.
- **When nothing can be framed** the chip says why. "not in this model: it has 28 layers" only for a layer at
  or beyond the `total_layers` the load reports, never from the number of planes drawn; "this model has no
  plane for it here" when timing covers other layers, names no model, or the load reports no count. When the
  model is not loaded at the cursor the chip is the short "Focus: layer 3 · not at cursor", without the
  model's name; its accessible name and its title say it in full ("Focus: layer 3 of synthetic-llama (model
  not shown at the cursor)"). The readout line then reads "Model link: none. 3D Memory names no model loaded
  here.".
- **The row above the scene.** The readout line of the model link ("Model link: by name, synthetic-llama in
  3D Memory.", the kind of link first) and, at its right, the chip of the focus ("Focus: layer 12"). Always
  two text lines high, so the canvas does not move when the chip comes, goes or changes; in sight without
  scrolling. The row is there only in a recording with X-ray events, so in a live session it appears with the
  first X-ray event.
- **Clearing.** The same rule as in 3D Memory: a pick never clears the focus. The chip clears it in both tabs
  ("Focus cleared" is announced, and the keyboard goes to the readout line); so does another recording, and
  the "One model" picker of 3D Memory. Escape clears this tab's selection only.
- **Timing of one model.** Events that name the model land on one plane per layer in either order, with or
  without the model instance ID, also when the load carries no ID or is not in view.
- **Timing of an unloaded instance.** Timing draws nothing only when its model instance ID is known to be
  unloaded: a `model.unload` was seen that carries the ID, or that names a model which has it (timing without
  an ID: when it names a model that was unloaded and not loaded again). The unload takes that instance's
  planes with it. A newer load of the same name is no such proof (Sonder Inference can hold two instances
  under one name, and a load event may not be in view), so timing under another model instance ID than the
  listed model's is drawn as a run of planes of its own, which belongs to no listed model and sets no focus.
  Where two runs on a stream carry one name, each plane says which run it is of in the scene label, the
  stage rail and "Scene entities" ("L0 · #2", "synthetic-llama #2"), by a number and never by the ID; the
  runs stand in one order everywhere (`layerOrder`). Selecting a plane of the run that is not the listed
  model adds to the selection panel "Selected plane: instance #1, not the linked model."; the legend explains
  the "#1, #2" numbers while runs are drawn and a model is linked (no run line without a link, since no
  pick sets a focus then). This is not what
  origin/main draws for such recordings: there, timing under two IDs merges into one run of planes; here
  it is one run per instance, and no timing is dropped. An unload also takes the instance's planes whose
  events carry the ID without the name. The list has one model per name, the one loaded last. `model.unload` is read by the model's name, else by
  its model instance ID; one that carries the ID of another instance than the listed one unloads that
  instance alone.

Tests: `tests/inference3d/structure-planes.test.ts` (with the model of commit 868b60a as a baseline for
recordings without `total_layers`), `tests/inference3d/linked-plane.test.ts`, `e2e/linked-focus.spec.ts`.

## Evidence

Every drawn entity (stages, layers, operators, requests, KV pools, output
events, the token distribution) is pickable: click it in the scene
(three.js raycaster; a drag orbits instead), or use the "Scene entities"
table, the stage rail, the live-output rows or the token button. Selecting
opens the entity's newest evidence event in the Inspector (without moving
the cursor), highlights all its evidence ids in the timeline and table, and
lists up to 12 evidence events to open. Escape clears the selection. A
selection persists while scrubbing and returns when the entity exists at the
cursor again, like the Agents topology (docs/integration/topology.md).

## Accessibility and motion

- The canvas is `role="img"` with a text summary; the "Scene entities" table
  lists every drawn entity with kind, place, state, measures and evidence
  count, and is the keyboard path (buttons). Entities the scene bounds leave
  out (see Bounds) are not in the table; the summary then says so. Camera buttons rotate, tilt, zoom and
  reset; "Token alternatives" switches to the close view of the candidates
  (a cut, not a camera move) when there is more than one row of them. The
  mouse wheel scrolls the page (Ctrl/Cmd + wheel zooms).
- `prefers-reduced-motion: reduce` stops the animation loop (frames render
  only on change; pulses become static brightness) and says so.
- Without WebGL 2 (three.js r163+ needs it) the tab shows a 2D table of
  requests per lane and stage plus the entity table.
- Rendering stops when the tab is hidden or the page is in the background.

## Bounds

At most 160 recent output events and 40 recent token-candidate entries are
drawn. The scene entities are bounded too (`src/inference3d/derive.ts`);
what a bound currently leaves out is counted in a field of the model, which
is absent when nothing is left out (`omittedFinished` is always present, 0
for none):

| Entity | Bound | Kept | Field |
| --- | --- | --- | --- |
| Finished requests | `MAX_FINISHED` 120 | the most recent | `omittedFinished` |
| Requests in flight | `MAX_ACTIVE_REQUESTS` 128 | the most recent | `omittedActive` |
| Layer planes (reported and structure together) | `MAX_REPORTED_LAYERS` 512 | the first reported | `omittedLayers` |
| Operators | `MAX_OPERATORS` 256 | the first reported | `omittedOperators` |
| Lanes (node, model) | `MAX_LANES` 64 | those with requests in flight first (most first), then the most recently active | `omittedLanes` |

Stage counts use every request, drawn or not, and a request of a lane that
is not drawn is not drawn either (it is counted in `omittedActive` or
`omittedFinished`). A model's structure planes
are all or nothing: they are drawn only when its layer count is at most
`MAX_STRUCTURE_LAYERS` (512) and all of its planes fit in what is left of
the 512 after the reported planes and the structure planes of the models
before it; otherwise none is drawn and the whole layer count is added to
`omittedLayers` (less its reported planes that are already counted there),
because the first k planes of a model would read as a k-layer model.

`omittedLayers` and `omittedOperators` count the distinct ids that are left
out now, not events. A plane stops being counted when its model is unloaded
(the model's drawn planes go at the same time) and when the plane is drawn
after all, so a reload starts from what the scene holds then. Operators are
not tied to a model: they stay, drawn or counted, after an unload. At most
4,096 left-out ids of each kind are remembered (`MAX_OMITTED_ID_TRACK`).
Past that a further id cannot be told from a repeat and is not counted, so
the count is a lower bound; the model then carries
`omittedLayersAtLeast` / `omittedOperatorsAtLeast`, and the summary says
"of at least": `256 of at least 4352 operator(s) drawn`.
Once set, it applies whenever a left-out count is shown for the rest of the
session, even after an unload: an id past the cap was never remembered, so
it cannot be cleared.

The canvas summary says each drawn count once, beside its total, and only
for what was left out: `64 of 70 lane(s) drawn, on 64 node(s)`,
`300 request(s) in flight (128 drawn)`, `512 of 600 layer plane(s) drawn`,
`256 of 300 operator(s) drawn`, `N finished request(s) not drawn`.
When requests (in flight or finished), lanes, layer planes or operators
were left out it ends with "Some entities are left out to keep the view
responsive; the table below lists only the ones that are drawn."; otherwise
with "The table below lists every entity." (the table lists the requests of
the model, so finished requests that are left out are missing from it
too). Tests: `tests/inference3d/bounds.test.ts`.

The token alternatives keep the last 32 tokens with candidates per
request, for the 128 requests with the most recent candidates events
(`MAX_RIDGE_REQUESTS`). They are kept apart from the 40 token-candidate
entries, so interleaved requests do not shorten each other's ridge. The
counts of candidates events and output events are kept for every request
(`tokenRidgeFacts`, one small object each), also for a request whose rows
are trimmed or no longer kept. The model
is re-derived from the events at the cursor when the
cursor or the session changes (O(events)).

## Build and CSP

three.js (MIT, pinned `0.187.0`) is imported only by
`src/inference3d/scene.ts`, which `inference3dPanel.ts` imports; the app
loads that module with `import()`, so three is in its own chunk
(`inference3dPanel-*.js`) and never in the main bundle. The chunk contains no
`eval` or `new Function`; the Tauri CSP (`script-src 'self'`) needs no
change, and WebGL needs none.

## Tests

- `tests/inference3d/derive.test.ts`: stages, lanes, links, KV, capability
  reasons, replay cursor, health fallback, synthetic deep producer.
- `tests/inference3d/scene-layout.test.ts`: plane/lane/band layout and the
  size/opacity/pulse mappings.
- `e2e/inference3d.spec.ts`: canvas draws (renderer draw calls), legend,
  picking in the scene updates the Inspector, keyboard path, cursor
  following, reduced motion, WebGL fallback, axe (WCAG 2.2 AA) in both themes
  for both fixtures.
  The scene palette equals the theme's design tokens when the page opens in
  either theme, after a theme toggle, and when `prefers-color-scheme` picks
  and then changes the theme. With 32 layers no two layer labels are drawn
  over each other, and the first, the last and the selected layer's label
  are shown.
- `tests/inference3d/layer-labels.test.ts`: which layer labels are drawn
  (`keptLayerLabels` in `panelViews.ts`). Labels that would be drawn over
  each other are left out per producer stream: the selected layer's label is
  kept first, then the stream's first label, then its last unless it
  collides with those; a later stream's labels that intersect ones already
  kept are left out. Sizes are measured once per text; the decision uses the
  unrounded projected positions, so a slow pan does not change the set.
- `tests/inference3d/pipeline-parity.test.ts`: the pipeline view against
  the rule it had before the ridge (copied into the test with its ref): the
  bar meshes, the legend, the summary and the token rows of "Scene
  entities", for recordings with no candidates, one request under the cap,
  a stride gap over 40 token entries, a request past the candidates cap,
  interleaved requests, a request with no terminal event, no request id,
  repeated candidates events, no token indexes, token and chunk units mixed,
  and the three fixtures, each at several cursors, with every request, every
  pipeline token and every ridge row selected, in a scene that never showed
  the Token alternatives view and in one that showed it and was reset. The
  model's ridge fields throw when read. Also the readout of a selected ridge
  row.
- `tests/inference3d/ridge-words.test.ts`: `ridgeWords` over a grid of
  states (view, row count, with or without a request id, event counts,
  indexes, arrival count, tint, selection, unnamed candidates, wide rows)
  against its invariants, and the exact wording of each sentence.
- `tests/inference3d/token-ridge.test.ts`: the rows (cap at 32, the last 32
  of 100 tokens, order, tokens without candidates left out, a repeated
  candidates event, cursor), 130 requests against `MAX_RIDGE_REQUESTS`, the
  counts (past 32 rows, an unreadable candidates event, a request whose rows
  are no longer kept), output newer than the front row (both forms, a chunk
  event, a repeated candidates event, candidates first), the view rule,
  which request is shown (earliest request in flight, no change while two
  requests emit, ties, the fallback, selected, interleaved, a reused request
  id, no request id, a requestless stream whose indexes start again), the
  rank of the sampled token (present, outside the candidates, one candidate,
  more than five candidates, ids absent, some ids, ids without text, ids
  with text, no declared policy, another policy), the row tones, the "Token
  alternatives" section (created once, focus kept on a row's button), the
  ridge's entity rows apart from the pipeline's, the readout of a ridge row
  and the legend of each view.
- `tests/inference3d/token-ridge-scene.test.ts`: the block's geometry, the
  pipeline view drawing the pipeline's own token and no ridge row, the Token
  alternatives view (32 rows for 40 tokens, opaque and toned, the sampled
  mark only where a rank is known and drawn, the jump cut and "Reset view",
  the label as handed in, the selected row's frame and end blocks, object
  reuse, the close framing), and picking: the pipeline's token, the newest
  row, and a nearer output point against a bar behind it.
- `e2e/inference3d.spec.ts` "token alternatives": the default layout (one
  row of bars counted through the hook, the legend entry, no summary clause,
  at most two token entities); the button, by keyboard; in the view every
  row is higher on screen than the one in front of it and at least 4 px from
  it, and no stage label or the block's own label lies on the block; picking
  in both views; a table row, whose button keeps the focus also when the
  cursor moves; selecting a request in the pipeline view leaves the bars and
  their place as they were; a request without token ids; scrubbing to
  mid-recording cursors and back, with a selected row and with a selected
  request that is not the default; the button hiding while focused; no
  candidates; one token; the table without WebGL 2; a context lost in the
  pipeline view and in the Token alternatives view, and restored; 1024x768;
  axe and the rows' own colours in both themes.

Fixtures (`src/inference3d/fixtures.ts`, used by tests only):
`ollamaPoolFixture()` (Runtime + Inference on `workstation` serving
qwen3:14b and deepseek-r1:14b, Inference on `node1` serving qwen3:14b;
hand-built, marked synthetic when displayed), `deepSyntheticFixture()`
(a synthetic producer emitting the reserved events in the proposed shapes)
and `tokenRidgeFixture()` (a synthetic producer for the ridge: a finished
request whose candidates carry no token ids, and a request in flight with 40
tokens that have ids and text).

`window.__observatory3d` is a read-only test hook: `webgl`, `animating()`,
`reducedMotion()`, `entities()`, `screenPoint(id)`, `selected()`,
`frameStats()`. `palette()` returns a copy of the theme colours the scene
holds (null without WebGL). `entities()` lists the rows of "Scene entities":
the pipeline's entities; in the "Token alternatives" view, what that view
draws, which is the pipeline's entities without the tokens that are not rows
of the shown ridge, and the ridge's rows. `tokenRidge()` returns the ridge
the "Token alternatives" section
shows: `rows`, `newestIndex` (the newest row's token index) and `requestId`
(both null when there is no ridge). `ridgeScene()` returns what the scene
drew of the token alternatives at its last update: `view` (`pipeline` or
`ridge`), the counts of `rows`, `bars` and marked `sampled` bars, the rows'
`tones`, and `box`, the client rectangle around the bars with `front`, a
point on the first bar of the newest row (null without WebGL). In the
pipeline view these describe the pipeline's own bars beside Output, which
need not be a token of the ridge shown.
