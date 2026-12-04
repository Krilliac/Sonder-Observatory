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
| Row (y) | One row per tensor group present: `attn`, `ffn`, `ssm`, `norm`, `other`, then any other group in name order (for a transformer GGUF that adds `embd` and `output`). The first row is the highest and the furthest back; each next row is one step lower and in front of it, so every block's top face is in sight from the default view | `group` |
| Side by side in a row (z) | The tensors of one layer and group, in file order | file order of the table |
| Block depth | The tensor's bytes on a compressed scale: the fourth root, so 16 times the bytes is twice the depth. 1 MiB or less is the smallest block and 1 GiB or more the largest (under 6 times the smallest). Width and thickness are fixed | `bytes` |
| Block colour | Resident share in the flat panel's five tones: cold (not resident), under 25%, 25% to under 50%, 50% to under 90%, 90% or more | `resident_ratio` of the newest complete table, then `xray.tensors.changed` after it |
| Red marker above a block, and a flash of the block | The tensor hard-faulted in the cursor's tick. With `prefers-reduced-motion` the marker stays and nothing flashes | `xray.faults.tensors` |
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

## Events it reads

All through the read model `src/xray3d/model.ts` (`buildXray3dView`), which
builds on `src/xray/model.ts`:

| Event | Used for |
| --- | --- |
| `xray.model.tensors` | The tensor table and each tensor's residency at that moment (a keyframe, sent in parts). Only a complete table (every part of one `table_seq`) is used |
| `xray.tensors.changed` | Residency changes after the keyframe in use |
| `xray.faults.tensors` | Cumulative hard faults and fault bytes per tensor, and which tensors faulted in the cursor's tick (only with `--hard-faults`) |
| `xray.residency.sample` | The model's resident bytes and ratio (header and summary), and the per-layer ratios of layers mode |
| `xray.faults.sample` | Per-layer cumulative hard faults in layers mode; also tells the tab that faults are reported at all |
| `xray.model.mapped`, `xray.model.linked`, `xray.model.unmapped` | Architecture, layer count, SI model name; whether the file is still mapped |
| `xray.gpu.sample` | The GPU columns and the "GPU memory of the process" list |
| `xray.fault_tracing` | The "hard-fault tracing" fact beside the model name |

`xray.model.tensors` and `xray.faults.tensors` are new in Sonder X-ray 0.2.0
(Sonder-Xray `docs/EVENTS.md`). docs/TELEMETRY_PROTOCOL.md and
docs/telemetry-schema.md do not list X-ray event names, so nothing was added
there.

## Modes

| Situation at the cursor | What the tab shows |
| --- | --- |
| No `xray.*` event | The flat panel's one-line hint, word for word, and nothing else |
| X-ray events, a complete tensor table | "tensors": the scene above and a table row per tensor |
| X-ray events, no `xray.model.tensors` (X-ray older than 0.2.0) | "layers": one slab per layer cell from `xray.residency.sample.layers`, all the same size (the samples carry no sizes), a table row per cell, and the line "Per-tensor detail needs Sonder X-ray 0.2.0 or newer." |
| A table with parts missing and no older complete one | The line "The tensor table is incomplete at the replay cursor." No tensor is drawn; per-layer slabs are shown when layer samples exist. A partial table is never drawn as a complete one |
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
  "not reported" when the session carries no fault report, not 0.
- A flash is an opacity change of an overlay at 1.1 Hz (under the three
  flashes per second of WCAG 2.3.1) and is off with reduced motion.
- All colours come from the design tokens of the current theme
  (`tests/xray3d/tones.test.ts` checks the scene's tones against the flat
  panel's CSS classes); the theme toggle recolours the scene in place.

## Implementation notes

| File | Role |
| --- | --- |
| `model.ts` | Read model (pure): tables, changes, faults, evidence ids |
| `layout.ts` | Pure layout: positions and sizes of blocks, GPU columns and labels, the layout key, the camera fit and ray picking. No three.js |
| `tones.ts`, `readout.ts` | Pure: tone colours from tokens; table rows, sorting, model choice, summary and hover text, label culling |
| `scene.ts` | three.js scene. The only module that imports three |
| `tensorTable.ts` | The sortable, keyboard-operable table |
| `xray3dPanel.ts`, `xray3d.css` | The panel's DOM around the scene; the lazy chunk's entry |

- three.js stays out of the main bundle. `viewTabs.ts` imports the panel with
  a dynamic `import()` through `LazyPanel` when the tab is first opened.
  Build of 2026-12-04: `xray3dPanel-*.js` 55.29 kB (18.68 kB gzip) plus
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
  the cursor's tick (`faultedNow`, `src/xray3d/model.ts`); the tab adds no
  rule of its own.

## How to test

```sh
npx vitest run tests/xray3d
npx playwright test e2e/xray3d.spec.ts
```

- `tests/xray3d/layout.test.ts`: the size scale, group order, axes, terrace,
  100 to 2,051 tensors, layers and empty modes, GPU columns, labels, the
  layout key, the camera fit and picking.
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
  layers mode, an incomplete table, two models and the picker, an unmapped
  model, the no-WebGL fallback, layout at 1440x1000 and 1024x768, theme
  colours, and axe in both themes.

To look at it by hand, write the synthetic X-ray session to a file and open
it with "Open recording..." (the data is SYNTHETIC and is labelled so):

```sh
node -e "import('./scripts/xray-fixture-events.mjs').then((m) => process.stdout.write(m.xrayFixtureEvents().map((e) => JSON.stringify(e)).join('\n') + '\n'))" > xray-synthetic.ndjson
npm run dev
```

Then open the URL Vite prints with `?fixture=0&view=xray3d` added and load
the file. With a real X-ray 0.2.0 or newer, add `http://127.0.0.1:11439` as a
producer (see [xray.md](xray.md)) and open the tab.
