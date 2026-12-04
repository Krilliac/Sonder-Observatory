# 3D Memory tab (src/xray3d)

Status: implemented 2026-12-04 in `src/xray3d/`, wired in
`src/renderer/viewTabs.ts` and `src/renderer/appLayout.ts`, tested in
`tests/xray3d/` and `e2e/xray3d.spec.ts`.

The "3D Memory" tab (`?view=xray3d`, right after "3D Inference") draws the
model file that [Sonder X-ray](xray.md) watches as one block per GGUF tensor,
coloured by how much of the tensor is resident in RAM at the replay cursor
(live mode follows the latest event). It is the per-tensor counterpart of the
flat "Memory (X-ray)" panel on Overview and reads the same producer.

It displays only what the visible `xray.*` events carry. Nothing is estimated,
and the browser never calls X-ray's HTTP endpoints: the tab reads the events
the app already holds, like every other panel.

## What the scene means

| Visual | Meaning | Source |
| --- | --- | --- |
| Block | One tensor of the model file | a row of `xray.model.tensors` |
| Left to right (x) | The embeddings cap, layer 0 to N-1, the output cap. A tensor with `layer` -1 goes to the embeddings cap when its group is `embd`, otherwise to the output cap | `layer`, `group` |
| Row (y) | One row per tensor group that occurs inside the layers: `attn`, `ffn`, `ssm`, `norm`, `other`, then any other group in name order. The first row is the highest and the furthest back; each next row is one step lower and in front of it, so every block's top face is in sight from the default view. Tensors outside the layers never add a row (see "The two caps") | `group` of the tensors with `layer` >= 0 |
| Side by side in a row (z) | The tensors of one layer and group, in file order | file order of the table |
| Block length, front to back | The tensor's size on a compressed scale: the fourth root, so 16 times the bytes is twice the length. 1 MiB or less is the shortest block and 1 GiB or more the longest (under 6 times the shortest). Width and thickness are fixed | `bytes` |
| Block colour | Resident share in the flat panel's five tones: cold (not resident), under 25%, 25% to under 50%, 50% to under 90%, 90% or more. The key of the five tones is inside the canvas frame, bottom left, in short form: "cold", "<25%", "25–49%", "50–89%", "90%+" | `resident_ratio` of the newest complete table, then `xray.tensors.changed` after it |
| Pin above a block, and a flash of the block | Hard page faults since X-ray's latest sample at the cursor (see "The fault pulse"). The pin is in the `--semantic-attention` token (purple), which is not one of the five tones. With `prefers-reduced-motion` the pin stays and nothing flashes | `hard_faults` of `xray.faults.tensors` |
| Outlined column right of the model | One per GPU adapter: the fill is the process's dedicated VRAM as a share of the adapter's dedicated memory. No fill when the adapter total is not reported | `xray.gpu.sample` |
| Outline around a block | The selected block | |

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
| `xray.tensors.changed` | main | Residency changes after the table in use. None is sent for a model in a tick that sends its table |
| `xray.faults.tensors` | main | Change-only entries `{tensor, hard_faults, hard_faults_total, hard_fault_bytes_total}`: totals after the table in use, and (through `hard_faults`) which tensors pulse. In a keyframe's tick they come before the table parts. Only with `--hard-faults` |
| `xray.model.mapped`, `xray.model.unmapped` | main | Architecture, layer count, SI model name; whether the file is still mapped. Both reset the model's per-tensor state |
| `xray.model.linked` | main | SI model name |
| `xray.fault_tracing` | main | The "hard-fault tracing" fact beside the model name |
| `xray.residency.sample` | samples | The model's resident bytes and ratio (header and summary), the per-layer ratios of layers mode, and the time X-ray's latest sample was taken, which the fault pulse is measured from |
| `xray.faults.sample` | samples | Per-layer cumulative hard faults in layers mode |
| `xray.gpu.sample` | samples | The GPU columns and the "GPU memory of the process" list |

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
| More than one model | A "Model" picker. The default is the first model of the read model (most recently sampled); the user's choice is kept while that model exists, and returns when the cursor comes back to it. Two mappings of one producer with the same file name are two entries, "... · mapping 1" and "... · mapping 2", each with a `title` that says what the number is. A re-map is a new model (a new key), so a choice made for the old mapping does not carry over to the new one |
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
  and tone in words), cumulative hard faults and fault bytes. Hovering a GPU
  column gives the adapter's numbers.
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
  Group, Type. What the tab is for comes first. The table is at least 40rem
  wide so its seven columns do not crush the name column; in a narrower
  column (1024x768) it scrolls sideways inside its own box, and Tensor,
  Resident and Hard faults are in sight without scrolling it (checked in
  `e2e/xray3d.spec.ts`), while the columns to the right are reached by
  scrolling. While the table is wider than its box the count line beside its
  title says so: "111 tensors · file order · scroll sideways for layer, group
  and type" (`tableCountText`; measured by a `ResizeObserver` on the table
  and its box, so it follows the window; no cue at 1440x1000, where every
  column fits). Layers mode has three columns: Layers, Resident, Hard
  faults; that table has no minimum width, fits its box at both sizes and
  never shows the cue.

## Accessibility and fallback

- The canvas has `role="img"`, a name with the model file and a description
  (`#x3d-summary`) stating the model, the tensor count, the resident share
  X-ray last sampled and how many tensors are in each tone.
- The table (name, resident share, hard faults, size, layer, group, type) is
  always present and carries every number the scene shows. "Hard faults" reads
  "not traced" when the events carry no total for the row, never 0 or a dash;
  the summary that describes the canvas says "Hard faults are not traced.",
  and the legend entry before it says how to turn tracing on.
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
| `model.ts` | Read model (pure): the per-tensor rule above (tables, changes, fault totals, pulses, resets), evidence ids |
| `layout.ts` | Pure layout: positions and sizes of blocks, GPU columns and labels, the layout key, the camera fit and ray picking. No three.js |
| `tones.ts`, `readout.ts` | Pure: tone colours from tokens; table rows, sorting, model choice, summary and hover text, label culling |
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
- All blocks are one `InstancedMesh` (a second one draws their outlines). An
  update writes only the instance colours that changed. Instance matrices are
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
  an event takes part in the sequence-gap check. The scene renders single frames on
  demand; a render loop runs only while a faulting block flashes, and nothing
  renders while the tab or the page is hidden.
- `dispose` releases the instanced meshes, geometries, materials, listeners
  and the WebGL context.

## Limits

- One model at a time; the picker switches. Several models are not drawn side
  by side.
- Layers mode has no sizes and no per-tensor detail: X-ray's layer samples
  carry neither.
- The GPU columns show process VRAM per adapter. X-ray does not report which
  tensors are offloaded to a GPU, so no block is linked to a column.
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
  picking, the camera, and the labels at five canvas sizes (row labels
  against the embeddings block, the first and the last layer number kept).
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

To look at it by hand, write the synthetic X-ray session to a file and open
it with "Open recording..." (the data is SYNTHETIC and is labelled so; pass
`{ hardFaultTracing: false }` to `xrayFixtureEvents` for a session without
fault totals, or `{ models: 2, sameName: true }` for two mappings with the
same `model` and `model_file`):

```sh
node -e "import('./scripts/xray-fixture-events.mjs').then((m) => process.stdout.write(m.xrayFixtureEvents().map((e) => JSON.stringify(e)).join('\n') + '\n'))" > xray-synthetic.ndjson
npm run dev
```

Then open the URL Vite prints with `?fixture=0&view=xray3d` added and load
the file. With a real X-ray 0.2.0 or newer, add `http://127.0.0.1:11439` as a
producer (see [xray.md](xray.md)) and open the tab.
