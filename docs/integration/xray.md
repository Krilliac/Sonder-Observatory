# Sonder X-ray (Memory panel)

Status: implemented in `src/xray/` (`model.ts` read model, `panel.ts`
overview panel, `xray.css`), registered in `src/renderer/main.ts`, tested in
`tests/xray/`.

[Sonder X-ray](https://github.com/Krilliac/Sonder-Xray) is a native Windows
collector that attaches to an inference process from outside and serves the
Live producer protocol v1 on `http://127.0.0.1:11439` with producer role
`system` (docs/DECISIONS.md, 2026-12-04). Add it like any producer, or pick
"Sonder X-ray (local)" from the presets. Run it on the same host as
Sonder-Inference: both stamp `mono_ns` from the host monotonic clock, so their
events merge on one timeline. With `sonder-xray attach --si <SI URL>`, X-ray's
model events carry SI's `model_instance_id`.

The "Memory (X-ray)" panel (Overview, below the cards) reads only `xray.*`
events at the replay cursor:

| Shows | From |
|---|---|
| pid, working set, private bytes, page faults per sample, hard-fault tracing state | `xray.attached`, `xray.process.sample`, `xray.fault_tracing`, `xray.process.exited` |
| per GPU adapter: process VRAM against the adapter's dedicated memory, shared GPU memory, busy engines | `xray.gpu.sample` |
| per model: resident bytes of the file view, large-page, locked and shared bytes, NUMA nodes, residency per tensor group | `xray.residency.sample` (`xray.model.mapped` for architecture, layer count, SI model) |
| a cell per layer (or per `layer_bucket` layers) for the cursor's sample | `xray.residency.sample.layers` |
| hard faults per layer, cumulative | `xray.faults.sample.layers_total` (only with `--hard-faults`) |
| time-by-layer residency history of the last 120 samples | `xray.residency.sample` |
| the latest tensor residency changes, each opening its event | `xray.tensors.changed` |

Without X-ray events the panel shows a one-line hint. It is redrawn only when
the last visible X-ray event or the visible event count changes.

## Which model an event belongs to (`mapping`)

Every X-ray model event (`xray.model.mapped`, `xray.model.unmapped`,
`xray.model.tensors`, `xray.tensors.changed`, `xray.faults.tensors`,
`xray.residency.sample`, `xray.faults.sample`) carries `mapping`: an integer
from 1, unique within one X-ray run (one producer instance) and never reused.
A re-map gets a new id. The read model (`xrayModelKey` in
`src/xray/model.ts`) keys a model by it:

- producer instance + `mapping` when the event has a mapping id: an integer
  from 1 (`xrayMapping`; 0, a negative number, a fraction or a string is no
  id);
- else producer instance + model file (`model_file`, or `model` when there is
  no `model_file`): X-ray 0.1.0 and older recordings, read as before.

So two mappings with the same file name (one file at two offsets, or a main
and a draft model with the same basename) are two models, each with its own
samples, history and fault totals. An unmapped model leaves the list when a
later `xray.model.mapped` of the same instance carries the same `model` and
`model_file` (a re-map), so re-maps do not pile up; an unmapped model with no
such successor stays listed as "unmapped". Only its own `xray.model.mapped`
makes a mapping live: a residency sample, a faults sample or a link with the
id of an unmapped mapping is read for it but does not show it as mapped again
(ids are never reused; events without a mapping id keep the older behaviour).
`xray.model.linked` without a `mapping` is read for the models of that name
that have one, unmapped ones included, and never adds a model keyed by the
name beside them.

When two listed models of one producer instance share `model` and
`model_file`, the model heading reads "file · mapping N ..."
(`xrayMappingSuffix`) and has the `title` "X-ray's number for this mapping;
the process has mapped more than one file with this name."
(`XRAY_MAPPING_TITLE`); a single model shows no mapping number. The 3D Memory
tab uses the same key and the same suffix ([xray3d.md](xray3d.md), "Which
model an event belongs to").

The "3D Memory" tab draws the same producer per tensor: one block per GGUF
tensor, coloured by residency, from `xray.model.tensors` (the tensor table,
X-ray 0.2.0 or newer), `xray.tensors.changed` and `xray.faults.tensors`
(per-tensor hard faults). See [xray3d.md](xray3d.md).
