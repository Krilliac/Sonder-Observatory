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
| Block depth | The tensor's bytes on a compressed scale: the fourth root, so 16 times the bytes is twice the depth. 1 MiB or less is the smallest block and 1 GiB or more the largest (under 6 times the smallest). Width and thickness are fixed | `bytes` |
| Block colour | Resident share in the flat panel's five tones: cold (not resident), under 25%, 25% to under 50%, 50% to under 90%, 90% or more | `resident_ratio` of the newest complete table, then `xray.tensors.changed` after it |
| Red marker above a block, and a flash of the block | The tensor hard-faulted in the cursor's tick (see "The fault pulse"). With `prefers-reduced-motion` the marker stays and nothing flashes | `hard_faults` of `xray.faults.tensors` |
| Outlined column right of the model | One per GPU adapter: the fill is the process's dedicated VRAM as a share of the adapter's dedicated memory. No fill when the adapter total is not reported | `xray.gpu.sample` |
| Outline around a block | The selected block | |

Colour is never the only signal: the legend names every tone, the hover label
and the table state the resident share as a number and in words, and each
table row carries the tone's swatch next to the percentage.

Labels in the scene (group names left of the rows, "embeddings" and "output"
at the caps, the adapter name above its column, layer numbers in front of the
layers) are DOM text over the canvas. At most 12 layer numbers are shown
(every 2nd, 4th, 8th... layer on deeper models), and a label that would
overlap a more important one or leave the canvas is dropped.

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

## Events it reads

All through the read model `src/xray3d/model.ts` (`buildXray3dView`), which
builds on `src/xray/model.ts`:

| Event | Used for |
| --- | --- |
| Event | Stream | Used for |
| --- | --- | --- |
| `xray.model.tensors` | main | The tensor table (a keyframe), in parts of at most 24 rows. A row is `{tensor, layer, group, type, bytes, resident_ratio}` plus, only while hard-fault tracing is on, `hard_faults_total` and `hard_fault_bytes_total` (zeros included). Every part also carries `architecture`, `layer_count`, `file_bytes` and, for a linked model, `si_model`; the tab takes architecture, layer count and SI model from there when no `xray.model.mapped` is in view |
| `xray.tensors.changed` | main | Residency changes after the table in use. None is sent for a model in a tick that sends its table |
| `xray.faults.tensors` | main | Change-only entries `{tensor, hard_faults, hard_faults_total, hard_fault_bytes_total}`: totals after the table in use, and (through `hard_faults`) which tensors pulse. In a keyframe's tick they come before the table parts. Only with `--hard-faults` |
| `xray.model.mapped`, `xray.model.unmapped` | main | Architecture, layer count, SI model name; whether the file is still mapped. Both reset the model's per-tensor state |
| `xray.model.linked` | main | SI model name |
| `xray.fault_tracing` | main | The "hard-fault tracing" fact beside the model name |
| `xray.residency.sample` | samples | The model's resident bytes and ratio (header and summary), the per-layer ratios of layers mode, and the start of the cursor's tick for the fault pulse |
| `xray.faults.sample` | samples | Per-layer cumulative hard faults in layers mode |
| `xray.gpu.sample` | samples | The GPU columns and the "GPU memory of the process" list |

`xray.model.tensors` and `xray.faults.tensors` are new in Sonder X-ray 0.2.0
(Sonder-Xray `docs/EVENTS.md`, the contract this section follows; 0.2.0 is the
first version with them, so no older shape is read).
docs/TELEMETRY_PROTOCOL.md and docs/telemetry-schema.md do not list X-ray
event names, so nothing was added there.

### Rebuilding per-tensor state

X-ray replays its main and its samples ring to a new subscriber as two
independent suffixes, and across streams only `mono_ns` orders events (ties
are arbitrary). So ratios and fault totals are built from main-stream events
only, in main-stream order. Per model (producer instance + model file):

1. `xray.model.mapped`, `xray.model.unmapped` and a gap in the `sequence` of
   that producer's main stream (keyed by `sequenceStreamKey`; any step other
   than +1) reset the model's tables, changes, fault totals and pulses. A
   main-stream gap resets every model of the producer. A gap in the samples
   stream resets nothing.
2. A table is complete when parts 0 to `parts` - 1 of one `table_seq` are
   present and their rows add up to `tensor_count`. It becomes the base, and
   changes and fault totals from before it are dropped. `table_seq` restarts
   at 1 for a new mapping and is never compared between tables: the table
   completed last is the base.
3. Ratio: the row's `resident_ratio`, then `to` of every
   `xray.tensors.changed` entry positioned after the table's last part.
4. Fault totals: the row's two fields, then the larger of that and every
   `xray.faults.tensors` entry positioned after the last part. Entries before
   the table never count.
5. Without a base there are no tensors: the tab falls back to layers mode or
   says the table is incomplete. A partial table is never used.

`evidenceId` of a tensor is the newest of its table part, a later change and
a later fault entry: always a main-stream event.

### What "unknown" looks like

A row without the two total fields means tracing is off, which is not the
same as 0. `Xray3dTensor.faultsTotal` and `faultBytesTotal` are then `null`
(they become numbers for a tensor once a fault entry follows the table), and
every text says so instead of showing a number:

| Place | Tracing on | Totals unknown |
| --- | --- | --- |
| Table, "Hard faults" | `0`, or `12 (768.0 KiB)` | `not traced` |
| Hover label and selection readout | `hard faults 0` | `hard faults not traced` |
| Summary (the canvas's description) | `N tensors faulted in the cursor's tick.` | `Hard faults are not traced.` |
| Legend | the fault marker's entry | `Hard faults: not traced in this session ...`, and no marker entry |

Sorting by hard faults puts unknown rows last in both directions, in file
order among themselves. "Tracing on" for the summary and the legend is
`faultsTraced` in `readout.ts`: some tensor has a total or pulses, or the
per-layer fault totals (`xray.faults.sample`) are present. The flat Memory
panel has no wording for this case (it leaves the fact out), so "not traced"
is this tab's own.

After a reset (rule 1) and before the next complete table nothing per-tensor
is shown at all: no blocks, no rows, and the "incomplete" line of the table
below when table parts were seen before.

### The fault pulse

A tensor pulses (`faultedNow`) when an `xray.faults.tensors` event of its
model lists it with `hard_faults` above 0 and that event's `mono_ns` is at or
after the `mono_ns` of the model's newest `xray.residency.sample`: the
residency sample is the first thing X-ray emits for a model in a tick, so
this is "faulted in the cursor's tick". The comparison is by value with `>=`
(a tie pulses, whatever the list order), every fault event of the tick counts
(X-ray sends up to 16 per model per tick), and table parts that follow in the
same tick do not end it. Without a visible residency sample nothing pulses.
There is no time window.

## Modes

| Situation at the cursor | What the tab shows |
| --- | --- |
| No `xray.*` event | The flat panel's one-line hint, word for word, and nothing else |
| X-ray events, a complete tensor table | "tensors": the scene above and a table row per tensor |
| X-ray events, no `xray.model.tensors` seen for the model (X-ray older than 0.2.0) | "layers": one slab per layer cell from `xray.residency.sample.layers`, all the same size (the samples carry no sizes), a table row per cell, and the line "Per-tensor detail needs Sonder X-ray 0.2.0 or newer." |
| Table parts were seen but no complete table is in use: parts missing, rows that do not add up to `tensor_count`, or a reset (new mapping, main-stream gap) not yet followed by a complete table | The line "The tensor table is incomplete at the replay cursor." No tensor is drawn; per-layer slabs are shown when layer samples exist. A partial table is never drawn as a complete one |
| The model is unmapped (`xray.model.unmapped`) | An "unmapped" tag and note, no blocks and no table rows. The GPU columns stay: they are the process's VRAM, not the file's pages |
| A model without a residency sample yet | A note that nothing is drawn until X-ray reports one |
| More than one model | A "Model" picker. The default is the first model of the read model (most recently sampled); the user's choice is kept while that model exists, and returns when the cursor comes back to it |
| No WebGL 2, or the context is lost | The table, the legend, the summary and the GPU list are the whole view; a note says so |

Synthetic data is labelled as everywhere else: a "synthetic" tag beside the
model name and "(synthetic data)" in the text summary, from
`producer.synthetic` of the model's newest event (besides the app's own
synthetic banner).

## Interaction

- Drag orbits, right-drag pans, Ctrl/Cmd + wheel zooms. A plain wheel scrolls
  the page, so the canvas never traps scrolling. Buttons above the canvas
  rotate, tilt, zoom and reset the view.
- Hover names the tensor: type, bytes, layer and group, resident share (number
  and tone in words), cumulative hard faults and fault bytes. Hovering a GPU
  column gives the adapter's numbers.
- Click selects a block, outlines it, scrolls its row into view inside the
  table and opens the tensor's newest evidence event (`evidenceId`) in the
  Inspector. Like 3D Inference, this does not move the replay cursor: seeking
  to an old keyframe would rewind the scene the user is looking at. "Move
  cursor here" in the Inspector does that on request. Escape or "Clear
  selection" clears it.
- The table is the keyboard path to the same: it is one Tab stop, Up/Down,
  Page Up/Down, Home and End move between rows, and Enter or Space on a row
  selects it and opens its evidence. Column headers sort (name, layer, group,
  type, bytes, resident share, hard faults); "File order" restores the model
  file's order.

## Accessibility and fallback

- The canvas has `role="img"`, a name with the model file and a description
  (`#x3d-summary`) stating the model, the tensor count, the resident share
  X-ray last sampled and how many tensors are in each tone.
- The table (name, layer, group, type, bytes, resident share, hard faults) is
  always present and carries every number the scene shows. "Hard faults" reads
  "not traced" when the events carry no total for the row, never 0 or a dash;
  the summary that describes the canvas says "Hard faults are not traced."
- A flash is an opacity change of an overlay at 1.1 Hz (under the three
  flashes per second of WCAG 2.3.1) and is off with reduced motion.
- All colours come from the design tokens of the current theme
  (`tests/xray3d/tones.test.ts` checks the scene's tones against the flat
  panel's CSS classes); the theme toggle recolours the scene in place.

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
  Build of 2026-12-04: `xray3dPanel-*.js` 57.22 kB (19.36 kB gzip) plus
  7.06 kB CSS; three.js and OrbitControls are one chunk shared with 3D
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
- Nothing is derived or drawn again while `xray3dStamp` (last visible X-ray
  event and their count) is unchanged. The scene renders single frames on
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
- A hard-fault flash is shown for tensors the read model marks as faulting in
  the cursor's tick (`faultedNow`, "The fault pulse" above); the tab adds no
  rule of its own. X-ray reports at most 512 tensors per model per tick, so
  in a tick with more faulting tensors the rest pulse one tick late.
- A main-stream gap cannot be told from a deliberate filter: any list of
  events that leaves out some of a producer's main-stream events reads as a
  gap, and the per-tensor view is empty until the next complete table.

## How to test

```sh
npx vitest run tests/xray3d
npx playwright test e2e/xray3d.spec.ts
```

- `tests/xray3d/model.test.ts`: the synthetic fixture against the producer's
  contract (stream of each event, 24-row parts and their node counts, fault
  entries before a keyframe's table, tracing off, a re-map, two models), and
  the per-tensor rule: totals from rows, unknown against 0, entries before
  and after a table, re-map, main-stream and samples-stream gaps, partial
  tables, the pulse, metadata from the table, every pair of independent
  stream suffixes and every main-stream suffix of one fixture history.
- `tests/xray3d/layout.test.ts`: the size scale, group order, axes, terrace,
  the caps rule, 100 to 2,051 tensors, layers and empty modes, GPU columns,
  labels, the layout key, the camera fit and picking.
- `tests/xray3d/readout.test.ts`, `tones.test.ts`: rows, sorting, model
  choice, the texts, label culling, the hint against the flat panel's, tone
  colours against the flat panel's CSS, no colour literals in `xray3d.css`.
- `tests/xray3d/scene.test.ts`: the three.js scene against a stand-in canvas
  and renderer (no WebGL): one instanced mesh, no allocation on updates,
  buffer reuse, the flash loop and reduced motion, context loss, dispose,
  picking and the camera.
- `e2e/xray3d.spec.ts` (real Chromium and WebGL): the tab and its lazy chunk,
  one block per tensor of the fixture, hover, click to Inspector, the keyboard
  path, sorting, the replay cursor, cold layers, faults and reduced motion,
  a session without fault tracing ("not traced", never 0), layers mode, an
  incomplete table, two models and the picker, an unmapped
  model, the no-WebGL fallback, layout at 1440x1000 and 1024x768, theme
  colours, and axe in both themes.

To look at it by hand, write the synthetic X-ray session to a file and open
it with "Open recording..." (the data is SYNTHETIC and is labelled so; pass
`{ hardFaultTracing: false }` to `xrayFixtureEvents` for a session without
fault totals):

```sh
node -e "import('./scripts/xray-fixture-events.mjs').then((m) => process.stdout.write(m.xrayFixtureEvents().map((e) => JSON.stringify(e)).join('\n') + '\n'))" > xray-synthetic.ndjson
npm run dev
```

Then open the URL Vite prints with `?fixture=0&view=xray3d` added and load
the file. With a real X-ray 0.2.0 or newer, add `http://127.0.0.1:11439` as a
producer (see [xray.md](xray.md)) and open the tab.
