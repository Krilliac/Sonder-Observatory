# 3D Memory tab (src/xray3d)

Status: implemented 2026-12-04 in `src/xray3d/`, wired in
`src/renderer/viewTabs.ts` and `src/renderer/appLayout.ts`, tested in
`tests/xray3d/` and `e2e/xray3d.spec.ts`.

The "3D Memory" tab (`?view=xray3d`, right after "3D Inference") draws the
model file that [Sonder X-ray](xray.md) watches as one block per GGUF tensor,
coloured by how much of the tensor is resident in RAM at the replay cursor
(live mode follows the latest event). A "Colour by" switch colours the blocks
by cumulative hard faults or by the time since the last residency change
instead (see "Colour by"). With more than one model in view a "Show" switch
draws all of them at once, one behind another (see "Show: one model or all
models"). It is the per-tensor counterpart of the
flat "Memory (X-ray)" panel on Overview and reads the same producer.

The tab reads the X-ray events and linked Sonder Inference events already in
the recording or live session. The replay cursor bounds both sources.

## What the scene means

| Visual | Meaning | Source |
| --- | --- | --- |
| Block | One tensor of the model file | a row of `xray.model.tensors` |
| Left to right (x) | The embeddings cap, layer 0 to N-1, the output cap. A tensor with `layer` -1 goes to the embeddings cap when its group is `embd`, otherwise to the output cap | `layer`, `group` |
| Row (y) | One row per tensor group that occurs inside the layers: `attn`, `ffn`, `ssm`, `norm`, `other`, then any other group in name order. The first row is the highest and the furthest back; each next row is one step lower and in front of it, so every block's top face is in sight from the default view. Tensors outside the layers never add a row (see "The two caps") | `group` of the tensors with `layer` >= 0 |
| Side by side in a row (z) | The tensors of one layer and group, in file order | file order of the table |
| Block length, front to back | The tensor's size on a compressed scale: the fourth root, so 16 times the bytes is twice the length. 1 MiB or less is the shortest block and 1 GiB or more the longest (under 6 times the shortest). Width and thickness are fixed | `bytes` |
| Block colour | By default ("Colour by" Resident; the other two modes are in "Colour by" below) the resident share in the flat panel's five tones: cold (not resident), under 25%, 25% to under 50%, 50% to under 90%, 90% or more. The key of the five tones is inside the canvas frame, bottom left, in short form: "cold", "<25%", "25–49%", "50–89%", "90%+" | `resident_ratio` of the newest complete table, then `xray.tensors.changed` after it |
| Pin above a block, and a flash of the block | Hard page faults since X-ray's latest sample at the cursor (see "The fault pulse"). The pin is in the `--semantic-attention` token (purple), which is not one of the five tones. With `prefers-reduced-motion` the pin stays and nothing flashes | `hard_faults` of `xray.faults.tensors` |
| Outlined column right of the model | One per GPU adapter, for the process and not for the model: the fill is the process's dedicated VRAM as a share of the adapter's dedicated memory. No fill when the adapter total is not reported | `xray.gpu.sample` |
| Outline around a block | The selected block | |
| Raised stripe on the left of a block | The load placed this layer or output on a GPU. For a layer cell that spans the CPU/GPU boundary, the stripe length shows the fraction of its layers offloaded. In "Show" All models the stripe is drawn per layer (see "Marks in the scene and the key") | Inference `model.load.completed` |
| No stripe | The load placed the block on the CPU, or no placement is reported for it (no load in view, or a block the load says nothing of, such as the embeddings). The scene draws the two alike; the key, the legend and the table tell them apart | |
| Raised X on the right of a block | A sampled layer ran on a device that differs from the placement its own load reported: the latest load of the model reported the placement and the sample is from that load's producer instance. In "Show" All models one X stands over the layer | Inference `backend.layer.timing` |

Colour is never the only signal: the key names every tone, the hover label
and the table state the resident share as a number and in words, and each
table row carries the tone's swatch next to the percentage. The percentage is
rounded down and kept inside its tone's range (`fmtResident` in `tones.ts`),
so the number and the words never disagree: a ratio of 0.896 reads "89%
(50% to under 90% resident)", and a share above 0 and under 1% reads "<1%".

The key ("Resident" and the five tones) is an overlay in the bottom left
corner of the canvas frame, in the text colour on the opaque surface colour
of the current theme. Its entries are short ("cold", "<25%", "25–49%",
"50–89%", "90%+", `TONE_KEY` in `tones.ts`) so that it is one line high in
the 440 px canvas of a 1024x768 window; the ranges are the whole percentages
a tone prints, and the long wording ("25% to under 50% resident",
`TONE_TEXT`) stays in the hover label, the selection readout, the table's
tooltip and the legend without WebGL. The camera fit leaves the key clear: at
1440x1000 and 1024x768 it is one line high and covers no block and no scene
label of the default view (checked in `e2e/xray3d.spec.ts`). The legend
under the canvas keeps the longer
sentences: the two axes, the block length, the pin, the GPU column and the
selection outline. Without WebGL there is no canvas, and the legend lists the
five tones instead.

Labels in the scene ("embeddings" and "output" at the caps, group names left
of the rows, the adapter name above its column, layer numbers in front of the
layers) are DOM text over the canvas. At most 12 layer numbers are shown
(every 2nd, 4th, 8th... layer on deeper models), and a label that would
overlap a more important one or leave the canvas is dropped. The order of
importance is caps, rows, adapters, layer numbers, so a cap never loses its
label to a row. A row label is anchored left of the leftmost block of the
whole layout (left of the embeddings cap when there is one), so its text is
not drawn over a cap block; when that place is taken it moves towards the
back or the front of its own row before it is dropped (`placeLabels` in
`layout.ts`, `cullLabels` in `readout.ts`).

Layer numbers have other places to go too. Among them the first and the last
come first, so where the layers start and end is named whenever there is room
for two labels; the ones between follow in order. A layer number that would
touch a label placed before it ("L10" beside "L11", "L11" under "output", or
every second number in a narrow canvas) moves to a second line further to the
front of its own column (two distances, `LAYER_LABEL_DROPS`, the farther one
for a narrow canvas where the same distance is fewer pixels) before it is
dropped. With the fixture's 12 layers: at 1440x1000 all twelve are shown,
"L10" on the second line; at 1024x768 the numbers alternate between the two
lines and "L10" alone has no room between "L9" and "L11". Both sizes are
checked in `e2e/xray3d.spec.ts` (first and last present, no layer number over
another label), and canvas sizes from 360x300 to 800x600 in
`tests/xray3d/scene.test.ts`.

### GPU placement

X-ray's `si_model` links a mapped file to the Inference load's
`attributes.model`. Each mapped model uses the latest matching
`model.load.completed` with `total_layers` in view at the cursor. A reload
can move the boundary. If a newer load omits placement, the view identifies
the earlier load as the source of the stripes: the summary, the table cell
("GPU (earlier load)") and the scene legend ("Raised stripe on the left: GPU
placement at load, last reported by an earlier load"; among several models
the ones it is true of are named) all say so. Current execution is shown
beside that placement and is not compared with it: nobody reported where the
newer load put its layers, so there is no X and no notice. Scrubbing before
the first matching load
restores “GPU placement not reported”. The health snapshot also carries
`models[].offload`, but only recorded events can place a load in replay time.

Loads and timings use the same ownership rule within one host and the same
synthetic or measured stream. If X-ray identifies only a model instance,
an event must carry that model instance ID. An accepted load carrying the
ID can establish its SI producer for subsequent loads. A linked or
established SI producer can report a same-name reload with a new model ID.
Timing then belongs to that load when it matches the current model ID or
names the model on that producer. Conflicting IDs or names exclude an event.

With neither identity available, the viewer uses the model name and says
“matched by model name only”. The latest eligible load wins. If that load
identifies its producer or model instance, those IDs constrain subsequent
timing samples. Placement and execution each disclose their own name-only
match, once per place: a table cell and a disagreement notice end with
"(load matched by model name only)", "(execution matched by model name
only)" or "(load and execution matched by model name only)"; the selection
says it of the load in the load's line and of the execution in the cell
after it. A sample attributed through a load that was itself accepted by name
only is name-only too: the load's producer or model ID ties the sample to
that load, and only the name ties the load to the X-ray mapping. The words
"matched by model name only" therefore appear exactly when X-ray's events
give no `si_instance_id` and no model instance ID for the mapping.

One valid range field can establish the other when it was omitted. A
supplied invalid total, count or boundary, or a pair of fields that disagree,
leaves the layer range unknown. The summary identifies the inconsistent
report. Independent facts such as output placement and adapter identity
remain visible. Invalid NextN and requested counts affect only their own facts.

The stripe marks the tail beginning at `first_gpu_layer` in all three colour
modes. A tensor inherits its block's placement. The output tensor and output
normalization use the separate `output_on_gpu` flag. Embeddings and other
unidentified cap tensors have no reported placement. Layer labels identify
the final `nextn_layers` as NextN/MTP. A stripe describes block placement
even when a NextN block's tensors are unloaded. It provides no byte count.

#### Marks in the scene and the key

One model: every offloaded block has its own stripe and every block of a
disagreeing layer its own X. Several models ("Show" All models with more
than one model that has blocks) stand one behind another and the camera
frames them all, so a block is about ten pixels wide and a mark on it a
speck. There the marks are drawn per layer (`placeMarks` in `scene.ts`): one
stripe along the left of the layer's column through each row's offloaded
blocks (a lone, partly offloaded layer cell keeps its shorter stripe), and
one X over the layer, on a plate of the surface colour in the text colour,
wider than the column, so it reads on any tone and on the canvas behind the
blocks. A minimum on-screen size per block was not used: a mark bounded by a
ten-pixel block cannot be told from its neighbour's. `placementMarkCounts`
(the e2e hook) counts stripes and Xs as drawn. In both views a stripe has an
edge under it, a little wider and longer: where the stripe's ink is the
surface colour (a dark stripe on a bright block in the dark theme, the
colour of the gaps between blocks) the edge is the text colour, so the
stripe cannot be taken for a gap; elsewhere the edge has the stripe's ink. The marks are drawn after the
selection's outline, so an X on the selected block stays in sight. In
"Colour by" Hard faults the marks on blocks in the "none" tone use a softer
ink (`MemoryState.quietTone`), so they do not outweigh the few fault colours.

While the scene draws marks, the key inside the canvas frame lists them
after the tones (`placementKey`): "GPU at load", "no stripe: CPU or not
reported" (only the cases that occur among the blocks drawn) and "ran
elsewhere". The legend below has the sentences, including "No stripe: on
the CPU at load, or placement not reported for ..." with the models whose
load reported nothing named. In All models such a model also has
"placement not reported" after its name in the scene while another model's
load did report placement; in a canvas too narrow for the note (1024 wide)
the name alone is kept (`short` on the label, `cullLabels`). A key that
wraps onto more rows covers more of the scene's foot, so the scene is
framed above the rows after the first (`MemoryScene.setBottomInset`, a
camera view offset; one row needs no inset).

The summary and selection give the GPU block count, requested count ("8 of
12 layers on a GPU, 9 requested"; "all requested" for -1), and
identified adapter when available. “From the load options” identifies a
calculation by the producer. “Approximate” and “up to” identify an upper
bound when per-tensor overrides, MoE host caching or a CPU/GPU device list
can change where individual tensors reside. The sortable **GPU / CPU**
column appears when the listed rows have placement or execution evidence.
Each model keeps its own evidence in **All models**.

At deep level a model-linked `backend.layer.timing` names the ggml device
in `backend_device`. The table and selection name it on its layer. A CPU
observation on a GPU layer, or a GPU observation on a CPU layer, also puts
an X on the layer's blocks and adds a notice naming the layer and the device.
That comparison is made only when the load that reported the placement is
the latest accepted load of the model and the sample comes from that load's
producer instance. With a placement from an earlier load, or from a load
whose producer instance the events do not reveal, the execution is still
named on its layer, with no X and no notice.
The notice survives table filtering. Multiple sampled devices remain visible
for the current load. The replay cursor excludes samples from before that
load and samples carrying a retired model ID. Unrecognized device names are
displayed verbatim. A shared session label alone cannot establish a producer
instance.

Samples of one layer from more than one producer instance are not merged
(this can happen only without an identifying load, when the name is all that
selects them). The layer shows the devices of the process that sampled it
last, the cell says "newest of samples from several processes", and the
summary says "Execution samples came from several processes." Two processes
on different devices are not one layer running on both. Producers that
reveal no instance are told apart by their name.

One load is the load of one model instance. Its ID is the one it carries,
or else the first new ID X-ray reports for the mapping after it (a change
of ID: a repeat, after the load, of an ID first reported before it does not
count). Until that ID is known, a sample that carries a model instance ID is
shown and not compared with the load, because it may be another instance's;
samples without an ID are compared. When X-ray
reports, after the latest load in view, a new ID that is not that one, the load
is not the mapped instance (the instance's own load is missing from the
session). It is then treated as an earlier generation: its placement reads
"last reported by an earlier load", nothing is compared with it, samples
carrying its ID are dropped, and samples carrying the ID X-ray reports are
shown. If X-ray returns to the load's ID, the comparison returns.

An ID X-ray reported before an ID-less load is retired by that load, so
samples carrying it are dropped until X-ray reports a different ID. The view
remembers the last 32 ID changes of a mapping; when an ID-less load's first
new ID has fallen out of that history, its ID is unknown and nothing is
compared with it.

Two limits of that rule. Samples that carry no model ID and arrived after
the superseded load, including those from before X-ray's re-report, are
listed as the mapping's execution without comparison: their generation is
unknown (Sonder Inference timings carry no ID today, so this is the common
shape). And the rule needs `si_instance_id` on the mapping: without it the
mapping is identified by its model instance ID alone, so a re-report with a
new ID leaves the old load unmatched, and placement and ID-less samples drop
out until a load carrying the new ID arrives.

Under a link by name, the latest load's producer is itself chosen by name.
Samples of the model from another process are then not attributed to it,
and the summary says "Execution samples from another process were left
out." Under a link with an identity nothing is said: another process is
another model.

**Limit today: Sonder Inference's deep timings carry no model identity.**
As of this writing SI's `backend.layer.timing` has no `model` attribute, and
the telemetry context of its graph sink never sets a model instance ID, so
the event's `model_instance_id` is empty as well. The viewer requires one of
the two to attribute a sample to a mapped model and correctly refuses a
sample with neither, so with real SI telemetry the "where layers ran" part
shows nothing: no device beside a layer, no X, no notice. That absence means
"not reported by the producer". It is not an error and nothing reports it as
one; load placement (stripes, summary, table column) is unaffected. For
execution to appear, SI must add `model` (the name its `model.load.completed`
carries) and/or `model_instance_id` to `backend.layer.timing`; both is best,
because a name alone can only be matched "by model name only" when X-ray
does not name the SI producer. The synthetic placement recording in
`e2e/xray3d.spec.ts` and the unit tests supply these fields themselves.

Cost: the read model folds each timing into a per-producer, per-layer record
as the events pass (`createPlacementIndex` in `placement.ts`) and does not
return to the samples, so 300,000 timings of one model build in under twice
the time of the same events without `backend_device` (a bound of 4x is
asserted in `tests/xray3d/placement.test.ts`).

Inference names a pinned adapter with a health ID such as `gpu:0`. X-ray
identifies each process VRAM column by Windows adapter LUID and supplies a
display name. The events carry no shared identifier between those namespaces,
so the tab prints the health ID and draws no connector.

### Colour by

A radio group labelled "Colour by" stands in the toolbar row above the canvas,
between the model's facts and the camera buttons: "Resident" (the default),
"Hard faults" and "Last change". It is a group of native radio buttons, so Tab
reaches it once and the arrow keys move the choice, passing over a disabled
option. The choice lives as long as the tab; it is not kept across reloads.
All three modes draw with the same five tones (`TONES`): tone 0 is the
neutral surface colour, tone 1 the red, tones 2 and 3 the two ambers and tone
4 the green. No mode adds a colour. In Resident the tab looks as it did
before the switch: red is a tensor that is nearly all paged out, green one
that is resident. The other two modes put what the reader should look at on
the red as well (the tensors with the most hard faults, the newest change)
and what is settled on the green. Each mode's key lists its tones by value,
smallest first (`KEY_ORDER` in `tones.ts`), so in Hard faults and Last change
the green swatch comes before the red one, and every label stands beside the
swatch of its own tone.

| Mode | Neutral (tone 0) | Red (tone 1) | Amber (tone 2) | Amber (tone 3) | Green (tone 4) | Key heading |
| --- | --- | --- | --- | --- | --- | --- |
| Resident | cold | <25% | 25–49% | 50–89% | 90%+ | "Resident" |
| Hard faults | none (0 faults) | 90%+ of the largest total | 50–89% | 25–49% | <25% | "Hard faults (max N)" |
| Last change | no change in view | <10 s | 10 s–1 min | 1–10 min | 10 min+ | "Last residency change" |

| Mode | The key, in the order shown |
| --- | --- |
| Resident | cold, <25%, 25–49%, 50–89%, 90%+ |
| Hard faults | none, <25%, 25–49%, 50–89%, 90%+ |
| Last change | no change in view, 10 min+, 1–10 min, 10 s–1 min, <10 s |

- **Hard faults** colours a block by its cumulative hard faults against the
  largest total among the model's tensors at the cursor (N in the heading):
  `faultTone` in `tones.ts`, with the edges of the resident view (25%, 50% and
  90% belong to the larger share). In layers mode the rows are layer cells
  and N is the largest total of a cell, so the key's accessible name and the
  legend's first line say "the model's busiest layer cell" there and "the
  model's busiest tensor" where there is a tensor list (`scale.perTensor`). 90% or more of the largest total is the
  red tone and under 25% the green one. Zero is its own tone (tone 0). When
  every total is 0 every block has that tone, the heading reads "Hard faults
  (max 0)" and the key adds "no hard faults recorded". A block without a
  total (a layer cell the per-layer report does not reach, a tensor whose
  table row carries none) is drawn in tone 0 too, because the ramp has no
  sixth tone, but it is never called "none". While a row in view has no
  total, the key reads "none or no total" for that tone (the legend without
  WebGL "No hard faults, or no total"), the summary counts those rows on
  their own ("none: 40; no total: 12; ..."), and the row's text still reads
  "not reported" or "not traced".
- **Last change** colours a block by the time between its last residency
  change (`lastChangeNs`, see "Rebuilding per-tensor state") and X-ray's newest
  sample of the model at the cursor (`lastSampleNs`), or the newest change of
  the model when that is later (`colourScale` in `readout.ts`): `recencyTone`,
  with 10 s, 1 min and 10 min each belonging to the older tone. A change
  under 10 s old is the red tone and one 10 min old or older the green one. Tone
  0 reads "no change in view", not "never": the tab knows only the events at
  or before the cursor that are in view. A change is a move of the resident
  share by 5 points or more (rule 6 of "Rebuilding per-tensor state"), and
  the legend's first line says so ("Colour: time since the tensor's resident
  share last changed by 5 points or more, measured from X-ray's latest
  sample"). The key uses the short forms "10 min+" and "<10 s"
  (`RECENCY_KEY`); the hover label, the selection readout, the table's
  tooltip, the summary and the legend without WebGL use "10 min or more" and
  "under 10 s" (`RECENCY_TEXT`). The oldest tone is named by its edge, not
  "over 10 min": an age of exactly 10 minutes is in it, and the table prints
  such an age as "10 min ago".

What follows the mode: the block colours, the key in the canvas frame (its
accessible name, heading, and the order and text of its entries), the swatch
of the hover label, the sentence under the tab's title, one more sentence in
the summary that describes the canvas ("Colour by hard faults (max 12): none:
93; under 25%: 6; ..."), the legend (in a mode other than Resident its first
line names the colour and its rule; without WebGL it also lists the five
tones in the key's order), and the table. Without WebGL the legend lists the
tones whether or not anything is drawn, as it did before the switch; its
first line and its note ("No hard faults recorded") are about blocks that
are coloured and are left out while nothing is drawn. In the table each row's swatch
stands beside the measure the blocks are coloured by: in the Resident cell,
in the Hard faults cell, or in a "Last change" column that the tensor table
has only in that mode (second, after the name; it sorts newest first, and
tensors without a change in view come last). Its values are ages rounded
down ("12 s ago", `fmtAge`), so a number never reads as the next tone. When
the user leaves the mode, a sort by that column goes back to the file's
order. When the mode only falls back (below), the sort is kept: the table is
in file order while the column is away and sorted by it again when the mode
returns.

The hover label and the selection readout state all three facts of a tensor
as text in every mode: the resident share, the hard faults, and the last
residency change as its range ("last residency change 10 s–1 min ago", or "no
residency change in view"). The range is used, not a running number, so the
readout (a live region) changes a few times per change and not with every
sample. In Hard faults the fault line also says where the total stands ("hard
faults 12 (768.0 KiB), 25% to under 50% of the model's maximum of 40"). A
layer cell has no change line.

A mode whose data is not in view is disabled. What it needs is on the page
as a muted line under the control, one line per disabled option ("Hard
faults: needs X-ray started with --hard-faults."), so it can be read without
a pointer. The line is not a live region; the disabled radio button names it
as its description (`aria-describedby`). The option and its radio button also
carry the reason as their `title`. The reasons (`colourUnavailable` in
`readout.ts`):

| Mode | Disabled when | Reason |
| --- | --- | --- |
| Hard faults | No row has a fault total, and nothing says that X-ray traces hard faults (no `hard_fault_tracing` value and no per-layer fault report in view) | "Needs X-ray started with --hard-faults" |
| Hard faults | No row has a fault total, and X-ray reported `hard_fault_tracing` as `unavailable: <reason>` | "Hard-fault tracing is unavailable (<reason>)" |
| Hard faults | No row has a fault total although tracing is on (`hard_fault_tracing` is `on`, or a per-layer report reaches no cell) | "No hard-fault totals in view" |
| Last change | Layers mode: there is no tensor list | "Needs the per-tensor list (X-ray 0.2.0 or newer)" |

The Hard faults reason follows the `hard_fault_tracing` value that is shown
beside the model's name, so the two never disagree: a user who started X-ray
with `--hard-faults` is not told to start it with `--hard-faults`. X-ray's
reason stands in brackets and its colon is not kept, because the line under
the control and the status line each put the reason after a colon of their
own ("Hard faults: hard-fault tracing is unavailable (access denied)."). A
reason that has brackets itself follows a comma instead ("Hard-fault tracing
is unavailable, access denied (run X-ray elevated)").

In layers mode Resident and Hard faults work from the per-layer data. When a
chosen mode's data goes away (a scrub, another model), the tab shows Resident
and a status line under the control says so once ("Last change is not
available at the replay cursor: needs the per-tensor list (X-ray 0.2.0 or
newer). Showing Resident until the data returns."). While that line is
showing it gives the chosen mode's reason, so the chosen mode has no line of
its own under the control and its disabled radio button names the status
line as its description (`colourReasonId` in `readout.ts`); the reason is
on the page once. Another disabled option keeps its own line. The choice is
kept and shown again when its data is back. A click on Resident while it stands in
makes Resident the choice. Where nothing is drawn at all (no model, an
unmapped model) no mode is judged: the choice stands and nothing is said. The
test hook's `colourBy()` gives the mode that is shown.

### Show: one model or all models

A second radio group, labelled "Show", stands in the same toolbar box as
"Colour by", on the line above it: "One model" (the default) and "All models".
It is on the page only while more than one model is in view at the replay
cursor, so a recording with one model has no such control and looks as it did
before: the same table, legend and camera. Like "Colour by" it is a group of
native radio buttons (Tab reaches it once, the arrow keys move the choice). The
choice lives as long as the recording is the same: it is not kept across
reloads, and it does not carry over to another recording opened in the same
tab. The panel tells a recording by the session store's count of sessions
(`SessionStore.generation`, passed in as `Xray3dInput.session`), and by
nothing else. Opening a file, the fixture or the same file again, closing the
session, and the first live producer over a file are each another recording.
A live session that is trimmed at its retention cap, gets an event that sorts
first, reconnects or gains a second producer is the same recording, so the
choice, the table filter and the selection are kept. For another recording
the view starts on "One model", the table filter is dropped and the selection
is by name again (see "One selection" below). The panel takes a session as
the one shown only after it has derived and rendered it: if the first update
of another recording throws, the next update is still that of another
recording. A recording that never has a
second model in view therefore reads exactly as before the control existed,
whatever was chosen in the recording before it.

`src/renderer/viewTabs.ts` passes the number in the one call that feeds the
panel (`xray3d.update({ visible, session: this.hooks.getStore().generation })`).
The field is required, so a caller that leaves it out does not compile.

A model is in view when it is listed at the cursor and its file is mapped
(`modelsInView` in `showAll.ts`). An unmapped model stays in the picker of the
one-model view but has nothing to show, so it does not count; the legend of
"All models" names it as "unmapped, not shown".

"All models" draws every model in view in one scene (`layoutModels` in
`layout.ts`):

| Part | Rule |
| --- | --- |
| Order | The models stand one behind another along the depth axis (z). The first is the furthest back, as the first row of a model is. The order is fixed: producer instance, then X-ray's mapping number, then the key. It is not the read model's "most recently sampled first", which changes with every sample |
| Inside a model | Its caps, rows, blocks and labels are those of its one-model layout, moved along z only. Nothing inside a model differs between the two views, with one exception in the labels: a layer number of a model that has another model in front of it has no second line to move to, because that line is where the next model's name stands and the number would read as that model's. Such a number is left out when it has no room |
| Gap | Two models are `modelGap` apart: 4.5 units with two models, 6 with three and 7.5 with four. The gap grows because a name is text of one size on screen while the picture gets smaller with every model it has to hold, so the same distance would be too few pixels for the name. Each model has its name as a label in the gap behind it, ending above its back right corner (from the default view the back edge rises towards the right on screen, so a name that ends at its highest point is clear of the blocks), so every gap is labelled and so is the room behind the first model |
| Names | The file name; " · mapping N" where two models of one producer share a name; the node, or on one node the producer instance, where two names would still read the same (`modelShortLabels`). No two models get the same name: names that still read the same (one `model_file` under two `model` names in one process) get the mapping number, and where there is none the model's key. A name longer than 48 characters is cut in the scene label only |
| GPU columns | One set per process, not per model, because X-ray reports VRAM per process. A process is told by its node and its pid (`Xray3dView.processes`): the models of one process share one set, which stands right of the widest of them in the middle of their span on z, also when two X-ray instances are attached to that one pid. Models of another process have their own set, also when it is the same adapter. Where no event at the cursor carries a pid for an instance (the pid is read from `xray.attached` and `xray.process.sample`), the instance stands for its process, and the legend, the GPU list and the hover label say "X-ray instance ... (process id not in view)" instead of "process"; "not in view" because a later event may carry it. A process none of whose models has blocks gets no column |
| Plate | One plate under each model |
| Camera | The fit holds every model, name and GPU column. "Reset view" returns to that fit. Going from one model to all, or to another set of models, frames the scene again |
| A model without blocks | A mapped model with nothing to draw yet (no sample, no complete list and no layers) takes no room. The legend lists it with "nothing to show at the replay cursor" and its notice stands above the scene |

The cap is four models (`MAX_MODELS_SHOWN`). With more than four in view "All
models" is disabled. The reason is on the page as a line under the control
("All models: more than four models in view.", the radio button's description)
and in the `title` of the option ("More than four models in view"), and the
view stays on one model.

What else follows the view:

- **The picker** becomes a filter of the table. Its label reads "Table rows"
  and its entries are "All" and each model shown, by the short names above.
  Choosing a model dims nothing and hides nothing in the scene, and moves
  nothing above the canvas (the facts beside the picker stay "2 models
  shown"); the table then lists that model's rows only, from its first row. A
  click on a block of another model puts the filter back to "All", so the
  selected row can be shown.
- **The table** gains a "Model" column, first (the rows are grouped by it; it
  sorts in the order the models are drawn). The count line reads "168 tensors
  of 2 models · model and file order"; it and the table's caption count the
  models that have rows listed, so a model shown that has nothing to list yet
  is not counted. The one-model table has no such column.
  A model in layers mode beside one with a tensor list puts layer cells and
  tensors in one table ("Tensors and layers"); a layer cell has no size,
  group or type, and each of those cells reads "not reported" and sorts
  after every tensor in both directions, as a row without a size or a fault
  total does. The first column of such a table is headed "Tensor or layer"
  ("Tensor" while every row is a tensor, "Layers" while every row is a layer
  cell). With a filter
  set ("Table rows"), the caption names the model, the count line counts one
  model, and a filtered table without rows says "No tensors or layers of
  <model> to list at the replay cursor." The "File order" button's title is
  "Sort the table by model, and each model in the order of its file" here,
  and "Sort the table in the order of the model file" in the one-model view.
  In Last change such a table has the "Last change" column,
  and a layer cell reads "not reported" in it (X-ray has no change times for
  a layer cell); "no change in view" is said only of a tensor.
- **"Colour by"** applies to every model shown, each on its own scale
  (`showModels`). Hard faults stays relative to each model's own busiest
  tensor or layer cell. While every model with blocks is coloured by its
  faults the key's heading reads "Hard faults (max per model)" and the legend
  names each model's maximum. While only some are, nothing says "each
  model": one coloured model has its maximum in the heading ("Hard faults
  (max 40)", key name "Block colour: hard faults against the maximum of
  <model>", legend "Colour of <model>: hard faults against its busiest tensor
  (max 40)"), and several are named ("Colour of A and B: hard faults, each
  against its own busiest tensor; the maximum of each is listed with it
  below", heading "Hard faults (each against its own max)"). A row's tone
  reads "90% or more of its model's maximum" in the readout, the hover
  label, the table's tooltip and the legend ("the model's maximum" in the
  one-model view). A mode that some model has
  no data for stays available: that model is drawn in the Resident tones, its
  row swatches stand beside the resident share, the legend gives the reason in
  one line per model, and the key says how many models are in the Resident
  tones. Nothing is drawn from data a model does not have. A mode is disabled
  only when no model shown has its data, and a chosen mode then falls back to
  Resident for all with the usual status line.
- **The legend** lists the models shown, one line each, with what differs:
  "m.gguf: 111 tensors, largest hard-fault total 40", "old.gguf: per-layer
  residency only, 12 layer cells", "b.gguf: 57 tensors, in the Resident
  tones (Hard faults: needs X-ray started with --hard-faults)", "late.gguf:
  nothing to show at the replay cursor". These lines
  are there with and without WebGL, and none of them says "drawn". The lines
  about the scene (how the models stand, block length, the two axes, the
  fault pin, the GPU columns, the outline) are listed only while there is a
  scene: not without WebGL 2 and not while the 3D context is lost. "Back to
  front: the models one behind another (A; B)" needs two models with blocks.
  An axis is "each model's" only while every model with blocks has a tensor
  list and there is more than one; otherwise the line names the models it is
  true of: "Left to right in A: embeddings, then the layers in order, then
  output", "Rows of A, back to front: attn, ffn, norm", "Block length in A,
  front to back: ...", and for the models with layer cells "Left to right in
  B: one slab per layer, in order" ("one slab per layer cell (2 layers
  each)" where a cell covers two layers, one line per cell size). The fault
  pin is listed while a model with a tensor list is traced (a layer cell has
  no pin), and names those models when they are not all the models with
  blocks ("Pin above a block of A: ..."). Models without hard-fault tracing
  are named too: "Hard faults: not traced for B. Start its sonder-xray
  elevated with --hard-faults to mark faulting blocks." While a model is drawn in the Resident
  tones beside models in another mode, the legend also lists what the five
  tones mean for it ("Resident tones (b.gguf): the same five colours, by the
  share that is resident in RAM", then the five tones with their swatches),
  because the key in the canvas frame lists the tones of the mode shown. The
  sentence under the tab's title then speaks of "each model file shown" and
  says that a model without the data is coloured by its resident share. What
  it calls a block follows the models that have blocks: "One block per
  tensor of each model file shown", "One block per layer cell of each model
  file shown", or, with both kinds, "One block per tensor, or per layer cell
  of a model file with per-layer residency only".
- **One selection** across all models. The readout names the model of the
  selected tensor as its first fact ("Selected blk.0.attn_q.weight · model
  m.gguf · mapping 2 · ..."), and the hover label has the model as its first
  line. Two tensors with the same name in two models are two rows. The
  selection is kept when the view changes between one and all. It is one
  value (`Selection` in `showAll.ts`): the row's own id, the key of the model
  whose row last carried the mark, whether it is of that model only
  (`pinned`), and then which mapping that model is (`of`: the file, X-ray's
  mapping number and the X-ray instance, copied from the model at the moment
  the selection becomes of it). The model is only ever taken from a row that
  was on screen (the row clicked, or the row the selection was found on),
  never guessed.
  - A selection made in "One model" is by name, as before the control
    existed: the mark goes to the row of that name in whichever model is
    shown. When all models are shown it goes to the model whose row last
    carried the mark, while that row is drawn, and otherwise to the first
    model in drawn order that has a row of that name. From then on it is of
    that model.
  - A selection made in "All models", or shown there once, is of one model.
    It is marked only while that model's row is shown. While it is not, in
    either view, the readout says which mapping the selection is of: "The
    selected tensor (token_embd.weight) of mapping 1 of m.gguf (X-ray
    xr-5f3a9c1d2e44) is not shown at the replay cursor." (`selectionGoneText`,
    `mappingNameText`). It does not use the model's name on screen, because
    that name is only as long as the models listed with it need: a file that
    is unmapped and mapped again is another model (another mapping number)
    that can stand on screen under exactly the name the first mapping had,
    with a tensor of the same name. The selection does not follow such a
    re-map, since the new mapping has its own residency numbers, and the
    mapping number in the sentence is what tells the two apart. The one
    sentence is also true when the mapping is shown without that row. The
    mapping number is left out where the events carry none: "of m.gguf
    (X-ray ...)" for X-ray 0.1.0, where a re-map is not a new model. The
    instance is always there: for a producer without an `instance_id` the
    read model uses "<name>@<node_id>", so the sentence reads "(X-ray
    sonder-xray@host)". A fallback to one model therefore never moves the selection
    to a tensor of the same name in another model.
  - Two things make it by name again: the user picking a model in the picker
    of "One model" (the mark goes to that model's row of that name, when it
    has one), and another recording.
  - A cursor with no model in view, or without X-ray events, changes nothing
    about the selection; it is marked again when its row returns.
  One function decides where the selection is (`resolveSelection`, called
  when the rows change and when a selection is made), and the "not in ..."
  sentence is its last case: by name it is reached only when no row shown has
  that name, and for a selection of one model only when that model's row is
  not shown. The sentence without a mapping ("The selected tensor (...) is
  not in the model shown at the replay cursor", "models" while all are
  shown) is the by-name one and reads as it did before the control existed.
- **The summary** (the canvas's description) says how many models are in
  view and then gives each model's own summary, under the short name the
  legend, the table, the filter and the notices use ("m.gguf · xr-a on host:
  21 tensors ..."; the one-model summary keeps the file name and mapping).
  It says "drawn one behind
  another" only where there is a scene and every model has blocks; with a
  model that has nothing to draw "1 drawn (1 has nothing to draw)", and with
  none that has ", with nothing to draw yet". Without
  WebGL, and while the 3D context is lost, it counts what the table lists
  the same way: "listed together in the table" only when every model has
  rows, "1 listed in the table (1 has nothing to list)" when some have, and
  nothing about the table when none has (the table then says "No tensors or
  layers to list at the replay cursor."). A model without rows reads
  "<model> on <node>: nothing to show at the replay cursor." The summary omits
  " on <node>" only when the label already has a node added to tell twins apart.
  What it says of the table is what the table lists, so the table filter is an
  input of `shownSummary`. With a filter set the first sentence reads "2 models at
  the replay cursor, drawn one behind another; the table is filtered to
  <model>." and, without a scene, "2 models at the replay cursor; the table
  is filtered to <model>." (never "listed together in the table" above a
  table of one model). Each model's "The table below lists every tensor."
  (or "every cell") is then said only of the model the table is filtered
  to. A block picked in the scene in a model the table is filtered away
  from ends the filter, and the summary follows. Two more texts follow the
  filter: without WebGL 2 the notice reads "The table below has the numbers
  the 3D scene would show. It is filtered to <model>: choose "All" under
  "Table rows" to list every model." in place of "The table below has the
  numbers the 3D scene would show." (the one-model notice, "The table below
  is the whole view: it lists every tensor ...", is not used here: a model
  shown may have layer cells or nothing to list), and after a lost context
  the note in the canvas reads
  "The table below is filtered to <model>; without the filter it has the
  same data." Without WebGL 2 there is no note in the canvas. The line beside the
  picker counts the same way ("2 models shown", or "1 of 2 models shown, 1
  with nothing to show"). The GPU list is per process ("GPU memory per
  process") and names the models of each process ("process of A, B and C");
  see "GPU columns" above for an X-ray that reports no pid.
- **The notices** are each model's own, led by its name, and say what is
  true of that model while the others are on screen: "<model>: Per-tensor
  detail needs Sonder X-ray 0.2.0 or newer. Its X-ray reports per-layer
  residency only: one layer cell per layer." (not "This session carries
  ..."), "<model>: No residency sample at the replay cursor yet. It has
  nothing to show until X-ray reports one." (not "Nothing is drawn ..."),
  "<model>: Waiting for X-ray's tensor list. Its per-layer residency is
  shown until the list arrives ...", and "<model>: Waiting for a complete
  tensor list from X-ray. It was re-mapped, events were dropped, or the list
  is still arriving, so its per-tensor detail is not shown until ...". Which
  notice a model has is the one-model rule (`memoryNotices`); the words are
  `shownNoticeText` in `showAll.ts`.
- **The sentences that differ in this view come from one pure function**,
  `shownWords` (`showWords.ts`): the sentence under the title, the reasons of
  "Colour by", the line beside the picker, the notices, the canvas's name and
  note, the key, the legend, the summary, the GPU list's title and owners, and
  the table's title, caption, count line, empty text, name column and "File
  order" title. The panel writes those. Text that is not from `shownWords`,
  and where it is checked: the "Colour by" status line, a row's readout
  facts, the faults tooltip, the change cell and the scene's model names are
  in the grid; the selection sentences are in `selection.test.ts`; the "Show"
  status line is in `show-all.test.ts`. Not in the grid or a test of their
  own in this view: the picker's two fixed labels ("Table rows", "All"), the
  resident tooltip of a table cell, and the GPU hover's owner line. The
  change tooltip is checked for one and several models in `show-words.test.ts`.
  The inputs to `shownWords` are the models shown with their rows and scales,
  the mode shown, the scene ("webgl", "none", "lost"), the table filter, the
  sort, the GPU owners and the layout. Six rules hold for all of that text
  together in every state (`tests/xray3d/words-grid.ts`):
  1. "Each model", "every model" and "per model" are said only of what holds
     for every model with blocks; otherwise the models are named.
  2. No sentence says "this session", "the model file" or "the model": there
     is more than one.
  3. What is said of the table is what the table lists (the rows, the
     filter, the counts, the title, the caption, the name column).
  4. What is said of the scene is said only where there is one, and counts
     the models that have blocks.
  5. A model has one name everywhere (summary, filter phrase, legend,
     notices, the table's Model cell, the scene), no two models share one,
     and a sentence that lists models lists exactly the ones it is true of.
     Long scene labels keep both ends. If shortened names coincide, a
     number in the omitted middle keeps them distinct (see "Limits").
  6. No number, and no "none" or "no change", for what a model does not
     report.
- **Scene labels** of several models also keep clear of the colour key
  (`cullLabels` is given the key's box): a label that would be under it moves
  to its other anchor or is left out. The legend therefore lists the models
  back to front by name without saying where each name stands. A scene label
  whose text changes while its place stays the same is now written again
  (`labelsStamp` includes the text, and the notices' stamp their lead-in);
  this also holds in the one-model view, where such a label used to keep its
  old text.

The one-model view is what it was before the control, with three accepted
differences, each a text that used to stay stale and is now written again:

- a scene label whose text changes while its place stays the same
  (`labelsStamp` includes the text);
- a notice whose lead-in changes while its id and text stay the same (the
  notices' stamp includes the lead-in);
- the colour key's `aria-label`: the key's stamp includes `key.label`, so a
  model that goes from layers to tensors with the same maximum, note and
  entries gets "Block colour: hard faults against the model's busiest
  tensor" where the label used to stay "... busiest layer cell".

State follows the cursor (`resolveShow`). When the models in view drop to one
(a scrub to before a second model was mapped), the view falls back to one
model, the control leaves the page, and a status line says so once ("All
models is not available at the replay cursor: only one model is in view.
Showing One model until a second model returns."). If the "Show" group had the
focus when it left the page, the focus moves to the checked option of "Colour
by". When more than four come
into view the status line gives that reason instead, and the disabled radio
button names the status line as its description. The choice is kept and
"All models" is shown again as soon as two to four models are in view. A click
on "One model" while it stands in makes it the choice. Going back to one model
by choice shows the model the table was filtered to, else the model of the
selection.

Without WebGL 2, or after a lost context, the table with its "Model" column,
the legend (the models shown, what differs per model, and the five tones) and
the selection readout carry the view.

The test hook has `showMode()` ("one" or "all": what is shown, not the
choice) and `modelsShown()`. In "All models" `blockIds()` and `selected()`
give ids of the form `<length of the model key>:<model key>/<tensor name>`
(`shownRowId`; the length in front makes the id read one way only, whatever a
key or a tensor name contains), and `modelKey()` is null.

### History

A "View" radio group (Map, History) stands after "Colour by", on its line while
they fit (so the bar keeps its height); the words about the view being
unavailable stand under the canvas. The Map is everything above; History draws one model's residency over the replay
time in the same canvas. It needs one model in view (under "All models" the
option is disabled and says so) and at least one `xray.residency.sample` of
that model at the replay cursor; otherwise History is disabled with its
reason and the Map stays. The choice is kept per page and returns when its data
does. Switching views changes visibility only: the Map's scene is not rebuilt
(`sceneStats().layouts` and `allocations` are unchanged) and the canvas does not
move (the History sentence for "Colour by" is the legend's first line, not a
line above the canvas; under reduced motion the motion note is empty in History,
and a hidden, `aria-hidden` copy of its text keeps the note's height).

- Left to right the layers (one column per layer cell when X-ray buckets
  layers), front to back X-ray's samples, newest at the front. Height and
  colour are the resident share of that layer in that sample; a layer a sample
  reports no value for has no cell. At most 240 rows: the oldest samples are
  merged in aligned power-of-two groups (averages, listed as such in the
  legend). The front row is always the newest sample alone: 241 samples are
  one pair and 239 singles; 480 are one group of four, 237 pairs and two
  singles.
- Hard faults: a purple tick on a cell where the layer's cumulative
  `layers_total` rose since the previous `xray.faults.sample`. A delta is
  "unknown" (no tick, a legend line says so) after a sequence gap, a
  decrease, a layer-bucket change or without a previous sample; with
  `hard_faults` 0 it is a known 0. A merged row with an unknown sample says
  "not known" where no known count is above 0, and "at least N" otherwise;
  the table's Hard faults column lists the layers that took faults and adds
  "others not known" when another layer's count is not known. Without hard-fault tracing there are no
  ticks and the legend says "not traced".
- Table: one row per row of the surface, newest first (When, Samples, Mean
  resident, Lowest layer, Hard faults). It is the whole view without WebGL,
  opens a row's newest sample in the Inspector, and sets no focus.
- Picking: a cell opens its residency sample in the Inspector and outlines it;
  with a linked focus model it also sets the focus to that layer when the
  model has one, and never clears one. A focus from 3D Inference draws a double
  frame around that layer's column. Escape clears only this tab's selection.
- Nothing moves: the render loop is off in History and no animation runs, with
  or without reduced motion.
- Hook `window.__observatoryXray3dHistory` (read-only): `view`, `widths`,
  `rows`, `samples`, `ticks`, `cellPoint`, `selected`, `linkedSlot`, `tones`,
  `stats`, `labels`.
- Tests: `tests/xray3d/history*.test.ts`, `e2e/xray3d-history.spec.ts`.

### The two caps

The caps hold the tensors outside the layers (`layer` -1). They are columns
only: the row axis lists the groups that occur inside layers and nothing
else, so `embd` and `output` do not each get a nearly empty row. The rule
(`placeTensors` in `src/xray3d/layout.ts`, pure and unit-tested):

1. A cap tensor whose group has a row sits on that row, in its cap's column
   (the output norm on the `norm` row, for example). Such a cell wraps into a
   further cap column once it is deeper than 6 units, or than the layers'
   deepest cell of that row if that is deeper.
2. The other cap tensors (`embd`, `output`, any group the layers do not use)
   are stacked into the cap's cells in file order, back row first: a cell
   takes tensors while they fit inside the depth its row already has, then the
   next row is used, and after the last row a further cap column. They
   therefore add no row and do not make a row deeper. For such a block the
   row is only where it is stacked; the hover label and the table state its
   real group.
3. A tensor deeper than every row takes a cap column of its own, in the
   deepest row, which grows to hold it.

A table with no layer tensor at all has no layer axis; its groups are then
the rows.

### Framing a scene without blocks

The camera frames what is drawn (`framePoints`, `fitCamera` in `layout.ts`),
with what is drawn in the middle of the canvas. GPU columns that stand alone
(an unmapped model, a model without a sample yet, no model) would fill the
whole picture that way, so a layout without blocks carries a box the camera
keeps in view as well (`MemoryLayout.frame`):

- the bounds the model's blocks had when the panel last drew them (it keeps
  them per model key, the 32 most recent). The GPU columns are then placed
  where they stood beside those blocks, so unmapping a model neither moves
  nor enlarges them;
- else `EMPTY_EXTENT`, a fixed room of about the extent of a 12-layer model
  with three rows. An unmapped model's columns stand beside it, as they
  would beside the blocks; with no model at all they stand in its middle.

A layout with blocks, or with nothing drawn at all, has no such box.

## Events it reads

All through the read model `src/xray3d/model.ts` (`buildXray3dView`), which
builds on `src/xray/model.ts`:

| Event | Stream | Used for |
| --- | --- | --- |
| `xray.model.tensors` | main | The tensor table (a keyframe), in parts of at most 24 rows. A row is `{tensor, layer, group, type, bytes, resident_ratio}` plus, only while hard-fault tracing is on, `hard_faults_total` and `hard_fault_bytes_total` (zeros included). Every part also carries `architecture`, `layer_count`, `file_bytes` and, for a linked model, `si_model`; the tab takes architecture, layer count and SI model from there when no `xray.model.mapped` is in view |
| `xray.tensors.changed` | main | Residency changes after the table in use, and when each tensor last changed ("Last change"). None is sent for a model in a tick that sends its table |
| `xray.faults.tensors` | main | Change-only entries `{tensor, hard_faults, hard_faults_total, hard_fault_bytes_total}`: totals after the table in use, and (through `hard_faults`) which tensors pulse. In a keyframe's tick they come before the table parts. Only with `--hard-faults` |
| `xray.model.mapped`, `xray.model.unmapped` | main | Architecture, layer count, SI model name; whether the file is still mapped. Both reset the model's per-tensor state |
| `xray.model.linked` | main | SI model name |
| `model.load.completed` | Inference, metrics | Last matching load carrying the block range, NextN tail, output placement, request and provenance |
| `backend.layer.timing` | Inference, deep | Reported execution devices per linked layer and differences from the current load. Needs `model` and/or `model_instance_id`, which SI does not send yet (see "GPU placement") |
| `xray.fault_tracing` | main | The "hard-fault tracing" fact beside the model name |
| `xray.residency.sample` | samples | The model's resident bytes and ratio (header and summary), the per-layer ratios of layers mode, and the time X-ray's latest sample was taken, which the fault pulse is measured from |
| `xray.faults.sample` | samples | Per-layer cumulative hard faults in layers mode; the History view's ticks are the differences of consecutive ones |
| `xray.gpu.sample` | samples | The GPU columns and the "GPU memory of the process" list. The read model also groups the adapters by process (`Xray3dView.processes`: by node and pid, from `xray.attached` and `xray.process.sample`; by producer instance while no pid is in view), which the view of all models draws one set of columns from per process |

`xray.model.tensors` and `xray.faults.tensors` are new in Sonder X-ray 0.2.0
(Sonder-Xray `docs/EVENTS.md`, the contract this section follows; 0.2.0 is the
first version with them, so no older shape is read). X-ray repeats the full
table at least every 60 s by default (`--table-interval`; 0 turns the timed
repeats off).
docs/TELEMETRY_PROTOCOL.md and docs/telemetry-schema.md do not list X-ray
event names, so nothing was added there.

### Which model an event belongs to (`mapping`)

Every X-ray model event (`xray.model.mapped`, `xray.model.unmapped`,
`xray.model.tensors`, `xray.tensors.changed`, `xray.faults.tensors`,
`xray.residency.sample`, `xray.faults.sample`, `xray.model.linked`) carries `mapping`: an integer
from 1 that X-ray gives each mapping, unique within one X-ray run (one
producer instance) and never reused. A re-map (`xray.model.unmapped` then
`xray.model.mapped`) gets a new id. Without it, two mappings with the same
file name (one file at two offsets, or a main and a draft model with the same
basename) could not be told apart and their tensors were mixed.

The rule, the same in both read models (`xrayModelKey` in
`src/xray/model.ts`):

- A model's key is the producer instance and `mapping` when the event has a
  mapping id, which is an integer from 1 (`xrayMapping`): 0, a negative
  number, a fraction or a string is no id. Else the key is the producer
  instance and the model file (`model_file`, or `model` when the event has
  no `model_file`), which is how X-ray 0.1.0 and older recordings are read.
  The rule is applied per event.
- The reset rules below are per key. A gap in the main-stream sequence still
  resets every model of that producer instance.
- An unmapped model leaves the list when a later `xray.model.mapped` of the
  same instance carries the same `model` and `model_file`, so re-maps do not
  pile up. An unmapped model with no such successor stays listed as unmapped.
  The successor inherits one thing: that table parts of this name were seen,
  so until its own table arrives the tab says "Waiting for a complete tensor
  list" (a re-map), not "Waiting for X-ray's tensor list".
- Only its own `xray.model.mapped` makes a mapping live. Ids are never
  reused, so an `xray.residency.sample`, an `xray.faults.sample` or an
  `xray.model.linked` with the id of an unmapped mapping (the samples stream
  is replayed on its own and can run past the unmap) is read for it but does
  not show it as mapped again, and the re-map that follows still replaces it.
  Events without a mapping id keep the older behaviour: a residency sample or
  a link after the unmap shows the model as mapped.
- `xray.model.linked` carries `mapping` in X-ray 0.2.0. When it has none it
  is read for every model of that instance with the same `model` and
  `model_file` that has a mapping id, unmapped ones included, and adds no
  model of its own, so a link that follows an unmap does not leave a second
  model keyed by the name; when no such model exists it is read by name, as
  before. A link that carries its own `mapping` is read for that mapping
  only.

Where two listed models of one producer instance share `model` and
`model_file`, " · mapping N" follows the file name wherever the model is
named or picked: the picker ("m.gguf · mapping 2 · host"), the text summary,
the canvas's name and the table's caption here, and the model heading of the
flat Memory panel (`xrayMappingSuffix`). A single model never shows it. The
picker entries that carry the number, the closed picker while such an entry
is chosen, and the flat panel's heading have the `title` "X-ray's number for
this mapping; the process has mapped more than one file with this name."
(`XRAY_MAPPING_TITLE`).

### Rebuilding per-tensor state

X-ray replays its main and its samples ring to a new subscriber as two
independent suffixes, and across streams only `mono_ns` orders events (ties
are arbitrary). So ratios and fault totals are built from main-stream events
only, in main-stream order. Per model (one key of the section above):

1. `xray.model.mapped`, `xray.model.unmapped` and a gap in the `sequence` of
   that producer's main stream (keyed by `sequenceStreamKey`; any step other
   than +1) reset the model's tables, changes, fault totals and pulses. A
   main-stream gap resets every model of the producer. A gap in the samples
   stream resets nothing.
2. A table is complete when parts 0 to `parts` - 1 of one `table_seq` are
   present and their rows add up to `tensor_count`. A row counts only when it
   has a name, a finite `bytes` and a finite `resident_ratio`: a row without
   one of them is left out, so its table does not complete and nothing about
   that tensor is shown as known (a missing ratio is never drawn as cold, a
   missing size never as 0 bytes). A finite value out of range is clamped
   (a ratio into 0 to 1, bytes to 0 or more). The complete table becomes the
   base, and changes and fault totals from before it are dropped. `table_seq`
   restarts at 1 for a new mapping and is never compared between tables: the
   table completed last is the base. (With `mapping` a new mapping is a new
   model anyway; the reset by `xray.model.mapped` matters for events without
   it.)
3. Ratio: the row's `resident_ratio`, then `to` of every
   `xray.tensors.changed` entry positioned after the table's last part. An
   entry whose `to` is not a finite number is ignored (the ratio stays what
   it was); a finite `to` out of range is clamped into 0 to 1.
4. Fault totals: the row's two fields, then the larger of that and every
   `xray.faults.tensors` entry positioned after the last part. Entries before
   the table never count.
5. Without a base there are no tensors: the tab falls back to layers mode
   and says why there is no table (`tableState`, next section). A partial
   table is never used.
6. Last change (`Xray3dTensor.lastChangeNs`): the `mono_ns` of the tensor's
   newest residency change in view. One rule dates it from two sources. Each
   tensor has a baseline: the ratio at its last dated change, or the ratio of
   its first table row since the last reset when it has none. An
   `xray.tensors.changed` entry for the tensor with a finite `to` always
   dates it (with or without a base table) and makes `to` the baseline. A
   complete table dates it only when its `resident_ratio` for the tensor is 5
   points (0.05, `XRAY3D_CHANGE_MIN`) or more away from the baseline; the
   time is then that of the table part with the row, and the row's ratio
   becomes the baseline. 5 points is the move from which X-ray sends a change
   entry, so both sources mean the same by "change": a drift of 1 point per
   table is dated at the table where it has added up to 5 points, a wobble
   under 5 points is never dated, and a table that repeats what a change
   entry said dates nothing. The comparison allows for binary rounding, so a
   move of exactly 5 points counts. X-ray sends no change entries for a model
   in the tick that sends its table, so without the second source a change in
   that tick would have no time. Unlike rules 3 and 4 this is kept across
   complete tables: X-ray repeats the table every 60 s by default, and a
   tensor that changed two minutes ago still says so. Only the resets of rule
   1 clear the time and the baseline (a new mapping, an unmap, a main-stream
   gap), and nothing is compared across one. Null means no change in view
   since then, which is not "never changed".

`evidenceId` of a tensor is the newest of its table part, a later change and
a later fault entry: always a main-stream event.

### Why there is no tensor table (`tableState`)

`Xray3dModel.tableState` separates the three reasons, because each needs a
different action from the reader:

| `tableState` | When | Line shown (lead sentence in bold) |
| --- | --- | --- |
| `complete` | A complete table is the base | none |
| `unsupported` | No table part for the model in view, and `producer.version` of the model's newest event reads as a version older than 0.2.0 | "Per-tensor detail needs Sonder X-ray 0.2.0 or newer. This session carries per-layer residency only: one slab per layer." |
| `awaited` | No table part in view and no reset, with a producer of 0.2.0 or newer, or one whose version does not read as a version at all ("dev", a commit hash, none): the table was sent before the visible events start (a resume window, a recording that starts late) or has not been sent yet | "Waiting for X-ray's tensor list. Per-layer residency is shown until it arrives (X-ray repeats the list every 60 s by default)." |
| `interrupted` | A table is expected and none is complete: table parts of the model are in view but no complete table is the base (the first table still arriving, parts missing, rows that do not add up, or a re-map after them), or a main-stream gap has not been followed by a complete table yet | "Waiting for a complete tensor list from X-ray. The model was re-mapped, events were dropped, or the list is still arriving, so per-tensor blocks are hidden until X-ray sends the full list (every 60 s by default; in a recording, move the cursor forward)." |

`xrayPredatesTables` reads the version: only one that reads as
`major.minor[.patch]` (`0.1.0`, `v0.1.9`, `0.1.9-dev`) and is below 0.2.0 is
an older X-ray. A missing, empty or unparseable version ("dev", a commit
hash) is not known to be older, so its table is awaited and the reader is not
told to upgrade a build that may be newer. What the events show wins over the
version string: once a table part of the model is in view the producer sends
tables, whatever it calls itself. A main-stream gap with no part in view yet
is `interrupted` unless the version reads as older than 0.2.0; for an older
one nothing per-tensor was lost and the state stays `unsupported`.
`tableComplete` is false exactly when `tableState` is `interrupted`.

The lines are built in one place, `memoryNotices` in `readout.ts`, and at
most one of them is shown besides the WebGL note.

### What "unknown" looks like

A row without the two total fields means tracing is off, which is not the
same as 0. `Xray3dTensor.faultsTotal` and `faultBytesTotal` are then `null`
(they become numbers for a tensor once a fault entry follows the table), and
every text says so instead of showing a number:

| Place | Tracing on | Totals unknown |
| --- | --- | --- |
| Table, "Hard faults" | `0`, or `12 (768.0 KiB)`, and the tag `faulting now` on a pulsing row | `not traced` |
| Hover label and selection readout | `hard faults 0`, and `· faulting now` on a pulsing block | `hard faults not traced` |
| Summary (the canvas's description) | `N tensors faulted since X-ray's latest sample.` (`1 tensor faulted ...`) | `Hard faults are not traced.` |
| Legend | `Pin above a block: hard page faults since X-ray's latest sample at the cursor; the block also flashes` (without the last clause under reduced motion) | `Hard faults: not traced. Start sonder-xray elevated with --hard-faults to mark faulting blocks.`, as text without a swatch (nothing is drawn for it), and no pin entry |

Hard-fault tracing needs `sonder-xray` started elevated with `--hard-faults`,
which is what the legend's sentence tells the reader; the summary, read
right after it, states the fact without repeating the instruction.

In layers mode the per-layer totals come from `xray.faults.sample`
(`layers_total`). A layer cell that array has no entry for reads
`not reported`, not 0, and sorts with the unknown rows.

Sorting by hard faults puts unknown rows last in both directions, in file
order among themselves. "Tracing on" for the summary and the legend is
`faultsTraced` in `readout.ts`: some tensor has a total or pulses, or the
per-layer fault totals (`xray.faults.sample`) are present. The flat Memory
panel has no wording for this case (it leaves the fact out), so "not traced"
is this tab's own.

After a reset (rule 1) and before the next complete table nothing per-tensor
is shown at all: no blocks, no rows, and the "Waiting for a complete tensor
list" line of the section above.

### The fault pulse

A tensor pulses (`faultedNow`) when an `xray.faults.tensors` event of its
model lists it with `hard_faults` above 0 and that event's `mono_ns` is at or
after the `mono_ns` of the model's newest `xray.residency.sample`: the
residency sample is the first thing X-ray emits for a model each time it
samples, so this is "faulted since X-ray's latest sample", which is how every
text of the tab says it. The comparison is by value with `>=`
(a tie pulses, whatever the list order), every fault event of the tick counts
(X-ray sends up to 16 per model per tick), and table parts that follow in the
same tick do not end it. Without a visible residency sample nothing pulses.
There is no time window.

## Modes

| Situation at the cursor | What the tab shows |
| --- | --- |
| No `xray.*` event | The flat panel's one-line hint, word for word, and nothing else |
| X-ray events, a complete tensor table | "tensors": the scene above and a table row per tensor |
| X-ray whose version reads as older than 0.2.0, which sends no tensor table (`tableState` `unsupported`) | "layers": one slab per layer cell from `xray.residency.sample.layers`, all the same size (the samples carry no sizes), a table row per cell, and the line "Per-tensor detail needs Sonder X-ray 0.2.0 or newer." |
| X-ray 0.2.0 or newer, or a build whose version does not read as one, no tensor table in view yet (`awaited`) | "layers" as above, and the line "Waiting for X-ray's tensor list." |
| A table is expected but none is complete: the first table still arriving, parts missing, rows that do not add up to `tensor_count`, or a reset (a new mapping after table parts were seen, a main-stream gap) not yet followed by a complete table (`interrupted`) | The line "Waiting for a complete tensor list from X-ray." No tensor is drawn; per-layer slabs are shown when layer samples exist. A partial table is never drawn as a complete one |
| The model is unmapped (`xray.model.unmapped`) | An "unmapped" tag and the line "The model file is no longer mapped. There are no tensors to show at the replay cursor; they return when the process maps the file again." No blocks, no table rows and no key of the tones; the middle of the canvas reads "Model file unmapped: no tensors to draw." and the summary reads "... unmapped at the replay cursor, so no tensors are drawn." The GPU columns stay where and as large as they were beside the model (see "Framing a scene without blocks"): they are the process's VRAM, not the file's pages |
| A model without a residency sample yet | A note that nothing is drawn until X-ray reports one |
| More than one model | A "Show" switch (one model by default, or all of them: see "Show: one model or all models") and a "Model" picker. The default is the first model of the read model (most recently sampled); the user's choice is kept while that model exists, and returns when the cursor comes back to it. Two mappings of one producer with the same file name are two entries, "... · mapping 1" and "... · mapping 2", each with a `title` that says what the number is. A re-map is a new model (a new key), so a choice made for the old mapping does not carry over to the new one |
| No WebGL 2, or the context is lost | The table, the legend, the summary and the GPU list are the whole view; a note says so |

Synthetic data is labelled as everywhere else: a "synthetic" tag beside the
model name and "(synthetic data)" in the text summary, from
`producer.synthetic` of the model's newest event (besides the app's own
synthetic banner).

## Interaction

- Drag orbits, right-drag pans, Ctrl/Cmd + wheel zooms. A plain wheel scrolls
  the page, so the canvas never traps scrolling. Buttons above the canvas
  rotate, tilt, zoom and reset the view, and the hint after "Reset view" says
  "Drag to rotate · right-drag to pan · Ctrl+wheel to zoom" (the tab does not
  detect the platform, so the hint names Ctrl only).
- Hover names the tensor: type, size, layer and group, resident share (number
  and tone in words), cumulative hard faults and fault bytes, and the range of
  its last residency change. The swatch beside the name is the block's colour
  in the mode shown. Hovering a GPU column gives the adapter's numbers for the
  process.
- Click selects a block, outlines it, scrolls its row into view inside the
  table and opens the tensor's newest evidence event (`evidenceId`) in the
  Inspector. Like 3D Inference, this does not move the replay cursor: seeking
  to an old keyframe would rewind the scene the user is looking at. "Move
  cursor here" in the Inspector does that on request.
- The selection readout is directly under the canvas, above the legend, so a
  click in the scene shows what was selected without scrolling (checked at
  1440x1000). It carries a "Clear selection" button; Escape does the same.
  When the cursor moves to where the selected block is not shown, the readout
  names it as the table did ("The selected layer cell (layer 3) is not in the
  model shown at the replay cursor.") and keeps the button.
- The table is the keyboard path to the same. Its Tab order is: the table's
  scroll region (focusable so the arrow keys scroll it, like the table region
  of 3D Inference), each column header's sort button, then the rows as one
  stop. Within the rows Up/Down, Page Up/Down, Home and End move, and Enter or
  Space selects the row and opens its evidence. Column headers sort; "File
  order" restores the model file's order.
- The columns are, in this order: Tensor, Resident, Hard faults, Size, Layer,
  Group, Type (in "Colour by" Last change, "Last change" is second, and the
  table is at least 47rem wide; in "Show" All models, "Model" is first, and
  the table is at least 50rem wide, 57rem with "Last change"). What the tab is for comes first. The table is at least 40rem
  wide so its seven columns do not crush the name column; in a narrower
  column (1024x768) it scrolls sideways inside its own box, and Tensor,
  Resident and Hard faults are in sight without scrolling it (checked in
  `e2e/xray3d.spec.ts`), while the columns to the right are reached by
  scrolling. While the table is wider than its box the count line beside its
  title says so: "111 tensors · file order · scroll sideways for layer, group
  and type", and with the "GPU / CPU" column, the last and furthest out of
  sight, "... for layer, group, type and GPU / CPU" (`tableCountText`,
  `tableScrollCue`; measured by a `ResizeObserver` on the table
  and its box, so it follows the window; no cue at 1440x1000, where every
  column fits). Layers mode has three columns: Layers, Resident, Hard
  faults; that table has no minimum width, fits its box at both sizes and
  never shows the cue.

## Linked focus

3D Memory and 3D Inference share one focus: a Sonder Inference model and, optionally, one of its layers
(`src/focus/focus.ts`; the app shell owns it, `src/renderer/viewTabs.ts`). Each tab reads both sides from the
events at the replay cursor, so the link works when the other tab has not been opened.

- **When a model file is linked.** X-ray names a Sonder Inference model for it (`si_model`), and exactly one
  model loaded on the same node with the same synthetic flag matches (`matchFocus`). Where both sides give a
  producer instance (`si_instance_id`) it decides, and the model instance IDs are then not compared: the same
  producer with another model instance ID is a reload of the name and still that model (the rule of
  `resolveLoads`). Without a producer instance on a side the model instance IDs decide where both have one.
  Otherwise the link is by the name alone. Two loaded models of that name and no ID to decide: no link. The
  readout line above the scene always says which case holds, with the kind of link first: "Model link: by
  name, synthetic-llama in 3D Inference.", "Model link: by instance, ...", "Model link: none. 2 models are
  named ...".
- **Two things, two words.** "Model link" is the standing link between a model file and a loaded model; it
  does not change when the focus is set or cleared. "Focus" is the shared focus: the chip ("Focus: layer 12"),
  the words "in focus" on table rows and in the legend.
- **Setting it here.** Selecting a block or a table row of a linked model file sets the focus to that model and
  the row's layer (a layer cell: its first layer; a tensor outside the layers: the model as a whole). Choosing
  a linked model file in the picker ("One model") sets the model as a whole. A row picked in a model file that
  is not linked leaves the focus as it is.
- **Receiving it.** A layer set in 3D Inference gets two frames, one inside the other, around all of its blocks
  (in "layers" mode around the layer cell that contains it; the chip then reads "Focus: layers 12–15"). Its
  table rows carry the words "in focus", the table scrolls to the first of them, and the legend names the frame.
  In "One model" the view goes to the linked model file; in "All models" a table filter on another model is
  removed. The camera, this tab's selection and the Inspector are not touched.
- **When nothing can be framed** the chip stays and says why. "not in this model: it has 12 layers" only for a
  layer at or beyond the layer count X-ray reports for the file (`layer_count`); "no blocks for it in view"
  when the file may have the layer and nothing is drawn for it (its tensor list has not arrived); unmapped at
  the cursor. Two model files shown that link to the one model: the first is framed and the chip says so.
  When the model is not loaded at the cursor (the cursor is before its load) the chip is the short "Focus:
  layer 3 · not at cursor", without the model's name; its accessible name and its title say it in full
  ("Focus: layer 3 of synthetic-llama (model not shown at the cursor)"), and the readout line reads "Model
  link: none. No load of synthetic-llama on this node.". A model file for which X-ray names no model reads
  "Model link: none. X-ray names no model for this model file.".
  A chip with a reason shows "model" in place of the model's name for a whole-model focus ("Focus: model (model
  file unmapped at the cursor)"); its accessible name and its title carry the name.
- **The chip** ("Focus: layer 12") is at the right of the readout line, in a row directly above the scene
  that is always two text lines high: it is in sight without scrolling and the scene does not move when it
  comes, goes or changes. The readout line wraps onto the second line and a long chip wraps too; at
  1024x768 and 1440x1000 neither is cut, also with the longest chip, and with the cursor before the load of
  a model with a name of 33 characters. In a very narrow view (320 px with a name of 33 characters), or
  with a longer name, the line ends in an ellipsis after two lines: the kind of link is its first words and
  stays, and its tooltip has all of it.
- **Clearing.** One rule in both tabs: a pick sets a focus when it can and never clears one. Three things
  clear the focus: the chip (in both tabs), choosing a model file that is not linked in the picker of "One
  model", and another recording. Escape clears this tab's selection only. When the chip clears it, "Focus
  cleared" is announced through a polite live region (visually hidden, so nothing moves) and the keyboard
  goes to the readout line, which still names the model link.

Every sentence comes from `focusWords` (`src/focus/words.ts`). Tests: `tests/focus`,
`tests/xray3d/linked-layer.test.ts`, the linked-focus rule of `tests/xray3d/words-grid.ts`, and
`e2e/linked-focus.spec.ts`.

## Accessibility and fallback

- The canvas has `role="img"`, a name with the model file and a description
  (`#x3d-summary`) stating the model, the tensor count, the resident share
  X-ray last sampled and how many tensors are in each tone.
- The table (name, resident share, hard faults, size, layer, group, type, and
  the last change while the blocks are coloured by it) is
  always present and carries every number the scene shows. "Hard faults" reads
  "not traced" when the events carry no total for the row, never 0 or a dash;
  the summary that describes the canvas says "Hard faults are not traced.",
  and the legend entry before it says how to turn tracing on.
- "Colour by" needs neither colour vision nor motion: the key names the five
  tones of the mode, every row states the measure as text beside its swatch,
  the hover label and the readout state all three measures in words, and a
  disabled mode has its reason as a line of text under the control (its radio
  button's description) as well as in its `title`. Nothing about the switch
  moves.
- A flash is an opacity change of an overlay at 1.1 Hz (under the three
  flashes per second of WCAG 2.3.1) and is off with reduced motion.
- All colours come from the design tokens of the current theme
  (`tests/xray3d/tones.test.ts` checks the scene's tones against the flat
  panel's CSS classes); the theme toggle recolours the scene in place. The
  fault pin's token is checked there against every tone, the canvas
  background, the selection outline and the error red in both themes (CIE76
  colour difference above 40).

## Implementation notes

| File | Role |
| --- | --- |
| `model.ts` | Read model (pure): the per-tensor rule above (tables, changes, fault totals, pulses, last change, resets), evidence ids |
| `layout.ts` | Pure layout: positions and sizes of blocks, GPU columns and labels, the layout key, the camera fit and ray picking, for one model (`layoutModel`) and for several one behind another (`layoutModels`). No three.js |
| `showAll.ts` | Pure: "Show" (which models are in view, the cap of four, the fallback), the rows, scales and names of the models shown together, and the texts that differ from the one-model view (key, legend, summary, table count) |
| `showWords.ts` | Pure: `shownWords`, every sentence of the view of several models for one state, composed from `showAll.ts` and `readout.ts`. The panel writes its result; the one-model view does not come through it |
| `tones.ts`, `readout.ts` | Pure: tone colours from tokens, the tones of the three "Colour by" modes (`toneIndex`, `faultTone`, `recencyTone`); table rows, sorting, model choice, which modes are available and what is shown (`colourUnavailable`, `resolveColourBy`, `colourScale`, `colourKey`, `KEY_ORDER`), summary and hover text, label culling |
| `scene.ts` | three.js scene. The only module that imports three |
| `tensorTable.ts` | The sortable, keyboard-operable table |
| `xray3dPanel.ts`, `xray3d.css` | The panel's DOM around the scene; the lazy chunk's entry |

- three.js stays out of the main bundle. `viewTabs.ts` imports the panel with
  a dynamic `import()` through `LazyPanel` when the tab is first opened.
  Build of 2026-12-04: `xray3dPanel-*.js` 62.92 kB (21.34 kB gzip) plus
  7.87 kB CSS; three.js and OrbitControls are one chunk shared with 3D
  Inference (`OrbitControls-*.js`, 563.18 kB, 139.05 kB gzip), loaded by
  whichever 3D tab is opened first; the main `index-*.js` contains no three
  code.
- All blocks are one `InstancedMesh` (a second one draws their outlines),
  also when several models are shown: block indices run through the models,
  and only the plates under the models are one mesh each. An
  update writes only the instance colours that changed, and so does a change
  of "Colour by": the scene is given tone indices and does not know the mode. Instance matrices are
  rewritten only when the layout key changes: the model, the mode, the tensor
  count, any tensor's name, layer, group or bytes, or the GPU adapters. The
  key is a hash of the table's content, not `table_seq`, so the keyframe X-ray
  repeats every 60 s with the same table rebuilds nothing. The instance
  buffers are replaced only when a table has more tensors than they hold.
- Nothing is derived or drawn again while `xray3dStamp` is unchanged. The
  stamp is the id of the last event the read model reads and how many it
  reads, through the same filter as `buildXray3dView` (`readFilter` in
  `model.ts`): every `xray.*` event, plus any other main-stream event of a
  producer that has sent an `xray.*` event on its main stream, because such
  an event takes part in the sequence-gap check. The stamp also counts the
  Inference loads and layer timings of a model that some X-ray event links
  to (by `si_model`, or by a model instance ID an X-ray event or such a load
  carries; `createPlacementStamp` in `placement.ts`). Timings and loads of a
  model that is not mapped leave the stamp alone, so they rebuild nothing. The scene renders single frames on
  demand; a render loop runs only while a faulting block flashes, and nothing
  renders while the tab or the page is hidden.
- `dispose` releases the instanced meshes, geometries, materials, listeners
  and the WebGL context.

## Limits

- History keeps at most 240 rows (older samples are averaged together),
  shows one model at a time, and draws a tick only where two consecutive
  fault samples of the same stream and layer bucket give a rise; elsewhere the
  delta is unknown, not 0.
- "All models" stops at four models. With more in view the option is
  disabled and one model is shown.
- Four models one behind another are small in a 440 px canvas: the fit is
  bounded by the canvas height, so the scene uses about the middle third of
  its width and some layer numbers are left out. Zooming in, or one model,
  shows the detail.
- The models behind the front one lose labels first. A layer number of a
  back model has only its first place (its second line is where the next
  model's name stands), so at small sizes a back model shows few layer
  numbers or none, and in the four-model view some of its row names are left
  out as well. The names of the models are placed first and are never the
  ones left out; the table has every row.
- An unmapped model that is still listed is not drawn in "All models" and
  does not count as in view. The legend names it. Its extent is not kept in
  the scene, so the other models close up.
- A mapped model without blocks takes no room in "All models", so the models
  in front of it move when its first sample arrives.
- The models keep a fixed order (producer instance, mapping number). It
  cannot be changed, and it says nothing about which model is the main one.
- Two X-ray instances count as one process only when both report the same
  pid on the same node. Whether a real X-ray lets two instances attach to one
  pid was not checked; the synthetic fixture gives every instance its own pid
  (the default instance keeps 4242), and the one-pid case is built in the
  tests by rewriting the pid.
- In "All models" a GPU column is drawn only for a process that has a model
  with blocks. The GPU list under the scene still gives every shown process's
  numbers.
- Two X-ray instances that report one pid share one set of GPU numbers per
  adapter, and those are the numbers of the instance listed first (a running
  one before an exited one), not of whichever sampled last.
- In "All models", a sort by "Last change" has no column to show its arrow
  once the table is filtered to a model in layers mode (the column is the
  tensor table's). That model's rows have no change times, so they stand in
  file order, but the sort is still the chosen one: no column head shows it
  and the count line does not read "model and file order" until the user
  sorts by something else or presses "File order".
- The reason of a disabled "Colour by" option joins the different reasons of
  the models shown ("Needs X-ray started with --hard-faults; needs the
  per-tensor list (X-ray 0.2.0 or newer)") without saying which model each
  is about.
- When "All models" falls back to one model, the model shown is `chooseModel`'s
  (the user's pick, else the most recently sampled listed model). That can be
  a listed model that is unmapped and was not among the models in view.
- The "synthetic" tag in the toolbar is shown in "All models" while any
  model shown is from a synthetic producer; it does not say which. The
  summary says "(synthetic data)" per model.
- Events of one producer that carry a mapping number for some mappings and
  none for others (an X-ray upgraded between two mappings in one recording)
  are not covered by a test: the names and the selection's mapping sentence
  are checked with all mappings numbered and with none numbered.
- The updated All-view wording still needs a browser check of the screenshots
  in `test-results/shots` and the 1024×768 overlap assertions.
- Scene labels fit within 48 UTF-16 code units and have no tooltip. The
  legend, table, summary and hover label give the full names.
- Last change is relative to each model's latest sample. Two tensors that
  changed at the same moment can have different tones if their models were
  sampled at different times.
- Inherited from the one-model view: a model with a residency sample that
  carries no layers gets the notice "No residency sample at the replay cursor
  yet" beside a summary that quotes that sample; and a model whose X-ray
  reports fault tracing on, before any total is in view, reads "Hard faults:
  not traced". Whether a conforming X-ray sends the first is not established;
  the second lasts until the first table after `xray.fault_tracing`.
- The grid does not vary: a listed unmapped model, reduced motion, a fault
  tracing state other than on or absent, a coloured model whose largest
  fault total is 0, partial fault layers, a complete table with no tensors,
  and models with different row groups. The legend's "Rows, back to front"
  line for models with different groups has no test; it was read correct in
  review for three states.
- Without WebGL the selection prompt still says "Select a block in the scene
  or a row of the table" (inherited).
- A model's name in the scene is placed by the same width estimate as the
  other labels. A long name above a narrow model can cost that model's GPU
  column its label; the legend, the hover label and the GPU list still name
  the adapter.
- The one-model view's GPU columns and GPU list are still one entry per
  adapter for the whole session (the first process that reports it), as
  before. Only "All models" separates the processes.
- Layers mode has no sizes and no per-tensor detail: X-ray's layer samples
  carry neither.
- "Last change" knows only the changes in view since the model's per-tensor
  state was last reset. A change reported only by a table (the second source
  of rule 6) is dated by that table, so it can read up to one table interval
  (60 s by default) newer than it was. A move under 5 points is not a
  change, so a slow drift is dated only at the table where it has added up
  to 5 points since the tensor's last dated change. With no sample in view
  the ages are measured from the model's newest change.
- The three modes share one ramp, so the same red means "nearly all paged
  out" in Resident, "the most hard faults" in Hard faults and "changed under
  10 s ago" in Last change. The key, the legend and the texts say which.
- In "Hard faults" a tensor without a total and a tensor with 0 faults are
  drawn in the same neutral tone. The key ("none or no total"), the summary
  ("no total: N") and the row's text tell them apart; the block's colour
  does not.
- While the tensor table has its "Last change" column and scrolls sideways,
  the count line's cue still names only layer, group and type.
- GPU columns report process VRAM. Layer placement describes the linked
  Inference load. Connecting a block to an X-ray column would require a
  reported link between the Inference health ID and the adapter LUID.
- The block depth scale is fixed (1 MiB floor, 1 GiB cap), not fitted to the
  model, so the same tensor size has the same depth in every model.
- The layout was checked up to 2,051 tensors (128 layers of 16) in unit tests:
  no overlapping blocks and no hidden top face from the default view. A layer
  with many tensors of one group grows the model towards the viewer; there is
  no wrapping inside a layer cell (the caps do wrap).
- Scene labels are dropped by an estimate of their width (characters, not
  measured text), so a long group name can be dropped slightly early or late.
  The table and legend always name every group.
- A hard-fault flash is shown for tensors the read model marks as faulting
  since X-ray's latest sample (`faultedNow`, "The fault pulse" above); the tab
  adds no rule of its own. X-ray reports at most 512 tensors per model per
  sample, so when more tensors fault the rest pulse one sample late.
- A main-stream gap cannot be told from a deliberate filter: any list of
  events that leaves out some of a producer's main-stream events reads as a
  gap, and the per-tensor view is empty until the next complete table.
- Whether a producer sends tables is read from `producer.version` until a
  table part is in view. An X-ray build that reports no version, or one that
  does not start with numbers, is treated as one that may send tables: an
  X-ray 0.1.x build with such a version reads "Waiting for X-ray's tensor
  list" for a list that never comes, instead of the line about 0.2.0.
- In a narrow canvas the layer numbers stand on two lines, and one number
  next to the last can be left out (at 1024x768 with 12 layers: "L10").
- A scene without blocks whose model was never drawn in this view (a
  recording opened at a cursor where the model is already unmapped) is framed
  by a fixed room, not by that model's own extent, so its GPU column is about
  as large, and about where it is, beside a 12-layer model, whatever the
  model's size.
- A re-mapped model's predecessor is removed by its `xray.model.unmapped` and
  the `xray.model.mapped` that follows. When the visible events hold samples
  of the old mapping but not its `xray.model.unmapped` (the samples stream
  reaches further back than the main stream), the old mapping stays listed
  with its last sample beside the new one, told apart by " · mapping N",
  until its samples leave the visible events.

## How to test

```sh
npx vitest run tests/xray3d
npx playwright test e2e/xray3d.spec.ts
```

- `tests/xray3d/model.test.ts`: the synthetic fixture against the producer's
  contract (stream of each event, 24-row parts and their node counts, fault
  entries before a keyframe's table, tracing off, a re-map, two models), and
  the per-tensor rule: totals from rows, unknown against 0, rows and
  change entries without finite numbers, entries before and after a table,
  re-map, main-stream and samples-stream gaps, partial tables, `tableState`
  (older producer, a version that does not read as one, awaited,
  interrupted), the pulse, metadata from the table,
  every pair of independent stream suffixes and every main-stream suffix of
  one fixture history (also with two mappings of the same file name), the
  `mapping` key rule (two same-named mappings, events without `mapping` or
  with a value that is not an integer from 1, the removal of a re-mapped
  model's predecessor, samples and links after an unmap, a link without
  `mapping`), and
  `xray3dStamp` against the events the view reads.
- `tests/xray3d/model.test.ts` also has the last change: two changes to one
  tensor and none to another, the cursor between them, a table repeat with
  the same ratio (the time is kept), two tables whose ratio differs with no
  change entry between them (the second table's time), a table in several
  parts, a re-map with and without `mapping`, a main-stream gap, entries
  without a finite `to`, a change before the first table, a drift of 1 point
  per table (dated at the table where it reaches 5 points, and again 5
  points later), a move of exactly 5 points, a wobble under 5 points (never
  dated), a change entry followed by repeat tables within 5 points of its
  `to`, and a change entry between the parts of a pending table.
- `tests/xray3d/colour-by.test.ts`: the edges of `faultTone` (0, 1 of 4, 25%,
  50%, 90%, the maximum, a maximum of 0, no total) and `recencyTone` (none,
  9.9 s, 10 s, 60 s, 600 s, older) with the red at the largest share and the
  newest change, `fmtAge` against its tone, the order of each key, the words
  of both scales by tone, which modes a model can be coloured by, the three
  Hard faults reasons (nothing said about tracing, tracing on without
  totals, tracing unavailable with one colon per line), the line under the
  control and the fallback line, which of the two describes a disabled
  option, the scale with its count of rows without a total, the tone of a row
  in each mode, every tensor at zero faults and one tensor holding them all,
  the key and the legend with each label beside its tone, "busiest tensor"
  against "busiest layer cell", an age of 10 min in the "10 min or more"
  tone, "none or no total", the hover and readout lines, the summary sentence with "no total"
  counted on its own, sorting by the last change, and a sweep over the
  cursors of four fixture recordings with each mode chosen.
- `tests/xray3d/show-all.test.ts`: "Show". The control's state for 0 to 5
  models (present, the cap of four with its reason, the fallback to one model
  and the return, along a recording whose second producer starts later); the
  fixed order of the models in view; the names for a main and a draft model,
  two mappings of one file, two instances on one node and on two nodes; the
  layout of 2, 3 and 4 models (no overlap between model bounds, one gap
  between neighbours, a name per model in the gap behind it, each model's
  blocks, columns, rows and labels equal to its one-model layout); a model
  without blocks; mixed tensors and layers; the layout key; GPU columns once
  for two models of one process, twice for two processes, none for a process
  without a drawn model; rows and ids of several models; the per-model
  hard-fault scale with the key heading and the legend lines; a mode one
  model has no data for; a mode no model has data for; the readout and hover
  line naming the model; the sort by model; the count line, summary and
  notices; a model's name in `cullLabels`, and labels kept clear of the key.
- `tests/xray3d/show-all-edges.test.ts`: names that change on an unchanged
  layout (`labelsStamp`); GPU columns by process (two pids, one pid for two
  instances, the same pid on two nodes, no pid, one of each) with the title,
  entry and legend wording of each; "not reported" for a layer cell in Last
  change; no status line in a recording that never had a second model; the
  Resident tones in the legend and the sentence under the title; names that
  would collide; row ids that cannot be read two ways; what counts as shown
  and as drawn; the table's count and caption for a model shown without rows;
  the summary, the no-WebGL notice, the lost-context note and the empty
  table with the table filtered to one model; the summary's count of what
  the table lists without a scene; the summary under the models' short
  names; names in a list ("A, B and C"); a layer cell sorted last by group
  and type.
- `tests/xray3d/show-words.test.ts` with `tests/xray3d/words-grid.ts`: every
  sentence of "All models" in a grid of 3,888 synthetic states, held to the
  six rules of "Every sentence of this view comes from one pure function"
  above. The grid has every list of two and three model states (tensor
  list, layer cells only, mapped without rows) and twelve of four, in the
  three scenes (WebGL, none, lost), with no table filter, a filter on a
  drawn model and a filter on a model without rows, the three modes of
  "Colour by", hard-fault totals for all, none or one model, and, turning
  with a counter, four ways the models are told apart (files, mappings,
  instances, nodes) and five ways the GPU memory is owned (one process, one
  each, no pid, a pid for one, no report). Each rule is one test that
  collects its breaks over the whole grid and asserts once. A second group
  gives each rule one sentence it must refuse, so a rule that stopped
  looking cannot pass, and a third asserts whole sentences in the states the
  reviews found untrue ones in. The grid builds its states as the panel does
  (`modelsInView`, `showModels`, `gpuOwners`, `layoutModels`, `shownGpu`) and
  reads `shownWords`, the function the panel writes its text from.
- `tests/xray3d/selection.test.ts`: the selection. A table of 25 cases
  (mode, models shown, selection, where it is found, what it remembers),
  the last four for a selection of one model whose mapping is away while the
  file mapped again is shown, or whose mapping is shown without the row; the
  routes that failed review (a pick of a model without the row, then all
  models; a cursor with no model, then all models; a selection of one model
  under a fallback, then the picker; another recording); a re-map that
  leaves the new mapping with the name the first had; eight properties
  over every list of up to three models with every set of rows (the "not in
  ..." outcome only when no row shown is the selected one, the one-model
  rule of before the control, the id format per mode, the mapping known
  exactly while the selection is of one model); and the sentence by name,
  with the mapping, without a mapping number, and for a producer without an
  instance id (its name and node stand for the instance).
- `tests/xray3d/layout.test.ts`: the size scale, group order, axes, terrace,
  the caps rule, 100 to 2,051 tensors, layers and empty modes, GPU columns,
  the frame of a scene without blocks, labels, the layout key, the camera fit
  and picking.
- `tests/xray3d/readout.test.ts`, `tones.test.ts`: rows, sorting, model
  choice, the texts and the notices word for word, label culling, the hint
  against the flat panel's, the percentage against its tone, tone colours
  against the flat panel's CSS, the fault pin's colour against the tones, no
  colour literals in `xray3d.css`.
- `tests/xray3d/scene.test.ts`: the three.js scene against a stand-in canvas
  and renderer (no WebGL): one instanced mesh, no allocation on updates,
  buffer reuse, the flash loop and reduced motion, context loss, dispose,
  picking, the camera, the labels at five canvas sizes (row labels against
  the embeddings block, the first and the last layer number kept), and
  `blockTones` (the tone each block was last drawn in) against the instance
  colours, and a layout of three models of two processes (the same two
  instanced meshes, a plate per model, a column per process, every point
  inside the fitted picture, "Reset view", picking a block of a model behind).
- `e2e/xray3d.spec.ts` (real Chromium and WebGL): the tab and its lazy chunk,
  one block per tensor of the fixture, hover, click to Inspector, the keyboard
  path, sorting, the replay cursor, cold layers, faults and reduced motion,
  a session without fault tracing ("not traced", never 0), an older producer,
  a 0.2.0 producer with no table in view, one after dropped events and one
  with a table part missing (each recording numbered again, so only the state
  under test differs), two models and the picker, an unmapped model, the
  no-WebGL fallback, layout at 1440x1000 and 1024x768 (row labels against the
  embeddings block, the first and the last layer number, the key one line
  high and against blocks and labels, the scroll cue of the count line), the
  selection readout on screen at 1440x1000, the table at 1024x768 (Tensor,
  Resident and Hard faults in sight without scrolling it, the cue following
  the window's width), the note in the canvas of an unmapped model, the
  `title` of names with a mapping number, a faulting block under 25% resident
  in the light theme (the pin over the red tone), the GPU column's size unmapped
  against mapped, the layers-mode scene in the middle of the canvas at both
  sizes, theme colours, and axe in
  both themes. It writes screenshots of these states to `test-results/shots/`.

The tests of `test.describe("3D Memory: Colour by")` in `e2e/xray3d.spec.ts`
cover the default, Hard faults and Last change with each key label beside
its swatch and every drawn block in its row's tone (the hook's
`blockTones()`), the "Last change" column, a session without fault totals
and its reason line, the keyboard, a scrub with a selection, the fallback
and the return with the sort by "Last change", a recording with fault totals
on some tensors only ("none or no total", and the fallback that says no
totals are in view), a scrub across a re-map with each mode chosen, layers
mode, all totals at zero, no WebGL, both window sizes in every mode,
1024x768 with a reason line and the status line showing, and both themes
with axe. The no-WebGL legend with no model at the cursor (the five resident
tones) is a test of the first group. All of `e2e/xray3d.spec.ts` ran on Windows Chromium on 2026-12-04;
Linux fonts are checked by CI.

The tests of `test.describe("3D Memory: Show")` cover: a one-model recording
(no control, the seven columns); a main and a draft model of one process (One
model by default; All models with the hook values, the Model column, one GPU
column for the process, the key heading "Hard faults (max per model)", each
block in its own model's tone, the selection readout and hover label naming
the model, the picker as a table filter, "Reset view", and the way back to
one model); the keyboard; a second X-ray instance that attaches 20 s in (the
choice survives a scrub, falls back with the status line written once, and
returns with the selection); four models drawn together and six models (the
option disabled with its reason, and the fallback when the fifth appears);
two mappings of one file; a model without fault totals beside one with them;
no WebGL 2; two X-ray instances in both themes with axe; 1024x768 (the
two radio groups one line each, the picker, the camera buttons, the key and
the canvas labels over nothing, in every mode); two X-ray instances attached
to one pid (one set of GPU columns) and two without a pid (a set per X-ray
instance, worded so); Last change with a tensors-mode model beside a
layers-mode one (the table's "Last change" cells, "not reported" for a layer
cell, the "Tensor or layer" column, the whole notice of the older X-ray's
model, and the legend's axis, rows and block-length lines naming the model
they are of); a second instance that is mapped and not sampled yet, without
WebGL 2 (the whole summary with "1 listed in the table (1 has nothing to
list)", the caption, the count line, the notices, no sentence about
drawing, and the empty table when filtered to that model) and with a scene
("1 drawn (1 has nothing to draw)", no "one behind another", the axes named
for the one model); a one-model recording opened after "All models" was chosen in another
recording (no control, no status line); the Resident tones listed in the
legend; the focus when the control leaves the page; a selection that stays
with its model through the fallback and goes along with the picker; a re-map
while all models are shown; a listed model that is unmapped; a lost 3D
context while all models are shown (the summary says "listed together in the
table" meanwhile, and with the table filtered the summary and the note say
that instead); the table filtered to one model with a scene (the summary,
the caption, the count line, the "File order" title, and a block picked in
the other model ending the filter) and without WebGL 2 (the summary and the
notice); a selection made in One model on a tensor only one model
has, after the picker moved to the other model, shown on its model in All
models; a selection made during a fallback that survives a cursor with no
model; three mappings of one file and one shape, where the names in the
scene change although no label moves; a re-map of a file that keeps its
name on screen, where the readout says which mapping the selection is of in
words that name no model in the scene or the table; another recording after
a selection made in All models; and select, readout, picker and Escape in a
recording that only ever shows one model. `test.describe("3D Memory: Show on
a live session")` has the live trim: the real `SessionStore` with a cap of
200 events and the real panel, trimmed by an append, keep "All models", the
table filter and the selection, and another session starts on "One model".
It also has another session whose first update throws (one event that fails
when its attributes are read): the next update still treats it as another
recording.
Its page control is `e2e/xray3d-live-harness.entry.ts`, which the spec builds
itself with vite's `build({ configFile: false, build: { write: false, lib:
{ entry, formats: ["iife"] } } })` and injects with `page.addScriptTag` and
`page.addStyleTag`, as `e2e/topology-pagination.spec.ts` does with its
harness; no root config names it. Screenshots are named
`xray3d-all-...`. All recordings are synthetic (one or more
`xrayFixtureEvents` sessions merged by time) and are labelled so in the tab.

To look at it by hand, write the synthetic X-ray session to a file and open
it with "Open recording..." (the data is SYNTHETIC and is labelled so; pass
`{ hardFaultTracing: false }` to `xrayFixtureEvents` for a session without
fault totals, `{ models: 2 }` for a main and a draft model of one process
(the "Show" switch then appears), or `{ models: 2, sameName: true }` for two
mappings with the same `model` and `model_file`):

```sh
node -e "import('./scripts/xray-fixture-events.mjs').then((m) => process.stdout.write(m.xrayFixtureEvents().map((e) => JSON.stringify(e)).join('\n') + '\n'))" > xray-synthetic.ndjson
npm run dev
```

Then open the URL Vite prints with `?fixture=0&view=xray3d` added and load
the file. With a real X-ray 0.2.0 or newer, add `http://127.0.0.1:11439` as a
producer (see [xray.md](xray.md)) and open the tab.
