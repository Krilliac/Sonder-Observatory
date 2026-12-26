# UX and Product Design

## Product character

Observatory should feel like a serious developer/scientific tool: dark, restrained, information-dense, and calm. Avoid decorative "AI" effects that are not carrying information.

The generated concept screens establish the initial direction:

1. standalone live inference dashboard
2. Sonder Flutter embedded/control view
3. session replay + agent topology
4. design-system board
5. conceptual 3D transformer/inference visualization

See `docs/assets/concepts/README.md`.

## Navigation

```text
Overview
Live Session
Replay
Agents
Models
Memory
Diagnostics
Settings
```

When embedded in Sonder Flutter, Observatory appears under **Developer > Observatory** with:

- install/status
- telemetry status
- runtime endpoint
- Open Embedded
- Launch Standalone
- Open Latest Recording
- recording/sampling controls

## Implemented versus planned (web renderer, 2026-09-26)

Implemented (src/renderer/, see src/renderer/README.md):

- Shell: header with the app mark, status badges and actions; a collapsible
  sidebar with **Producers** and **Sources**; views as tabs: **Overview**
  (metric cards and timeline), **Events** (table), **3D Inference** (three.js
  pipeline, layer/operator, KV and token-probability views in
  `src/inference3d/`), **3D Memory** (three.js map of the model file's
  tensors by resident share, or by hard faults or the time since the last
  residency change through its "Colour by" switch, from Sonder X-ray, in
  `src/xray3d/`; with more than one model in view its "Show" switch draws up
  to four models at once, one behind another, with one set of GPU columns per
  process; its "View" switch shows **History**, one model's per-layer
  residency over time with hard-fault ticks, and a table of the same rows),
  **Diagnostics**, **Agents**, **Compare** (two sessions,
  A = baseline and B = candidate, each
  a recording or the current session, aligned by run, request or turn; a
  growing live session is re-analysed at most once per second); one replay
  bar for all views; the inspector docked beside every
  view with a keyboard-resizable splitter.
- Connection flow: producer URL, transport, in-memory bearer token, **Test**
  (discovery details, or which setting or token to fix), **Connect**, local
  presets and eight recent endpoints. Several producers merge into one
  session; each has a card with state, counters, last error and actions.
- Empty state with local producer discovery, open/drop recording and the
  synthetic demo.
- Timeline legend, a text alternative and keyboard stepping; Previous and
  Next error; a shortcuts dialog.
- **Export…** in the header opens a modal dialog: format (HTML report,
  Markdown summary, findings and metrics JSON, `.sobs` recording) and range
  (whole session, or the current view: the Events filters up to the replay
  cursor). Every write, including **Save**, goes through
  `exportWithConfirmation`, so a session with full text capture or tool
  payloads shows the sensitive-data warning (Cancel focused) first. The
  result or failure is announced in the warnings region.
- The Token rate card states provenance (backend-reported, derived from
  token events, mixed, or unavailable when only output chunks were seen) and
  never shows chunk events as tokens.
- Light and dark themes from design/tokens.json (AA contrast for every text
  role, checked by tests and axe), reduced-motion support, visible load
  progress with cancel, a polite warnings region.

Planned (not built): Live Session scene views, Models, Memory and Settings views, the Flutter embedded view,
multi-select class chips and event-type facets.

UX decisions:

- Status is text, never colour or hover alone: producer state words and
  counters are visible on the cards; tone colours only repeat them.
- The inspector stays docked beside every view so evidence clicked in
  Diagnostics or Agents is visible without switching tabs.
- Views that are hidden are not rendered; switching tabs renders them at
  their real size.
- Dialogs (Shortcuts, Export, the sensitive-export warning) are native modal
  `<dialog>`s: Esc closes them, focus returns to the opener, and single-key
  shortcuts are off while one is open. Export is a dialog rather than a
  menu so the format and range choices are plain radio groups.
- Shortcuts use single keys and are ignored while typing, with modifiers held,
  and for Space on controls Space already activates. Because they are active
  page-wide, WCAG 2.1.4 (Character Key Shortcuts, level A) requires a way to
  turn them off: the shortcuts dialog has a **Single-key shortcuts** switch,
  kept per viewer in localStorage (try/catch). When off, no single-key
  shortcut runs, including `?`; the header **Shortcuts** button opens the
  dialog to turn them back on. Remapping is not offered.
- Live panels are patched in place, never rebuilt per update: producer cards
  keep their elements (only text and state attributes change; action buttons
  are replaced only when the set of actions changes) and table rows are
  reused by event position. A rebuilt element under the pointer loses the
  click, which at live update rates makes buttons and rows unclickable at
  human speed.
- Every URL the page shows (cards, the Sources URL field, probe messages) is
  shown without credentials or token parameters.
- Per-viewer conveniences (theme, sidebar, splitter, recent endpoints) live in
  localStorage behind try/catch; tokens never do.
- At 900 px and below the layout stacks and the sidebar starts collapsed;
  nothing scrolls the page sideways at 420 px (wide tables scroll inside
  their own box).

## Shell layout

The order of the shell after the 2026-11 redesign (slices 1 to 5), top to
bottom. The chrome above the view has a height budget that
`e2e/layout.spec.ts` measures on Events with the synthetic fixture.

1. **App bar**: mark, Sources toggle, connection chip, source, synthetic and
   capture badges, then the actions. One row at 1360 px and wider; the status
   group wraps to a second row below 1360 px and the actions to a third below
   900 px. Nothing is behind a menu. From 1360 px the one-row bar meets the
   height budget while keeping both the source and capture pills readable
   (a floor of 86 px / 60 px of text, balanced 2:1 flex shrink so neither pill
   crushes the other to a padding stub, and full labels in `title` tooltips),
   even with two active producers under wider Linux fallback fonts: between
   1360 and 1599 px (where `h1` is already `.sr-only`) the capture badge drops
   its `"text capture: "` prefix visually (kept for assistive technology and in
   the title), `SYNTHETIC DATA` drops `"DATA"` the same way, and the controls
   pack closer. `e2e/layout.spec.ts` and `tests/renderer/appbar-1360-layout.test.ts`
   assert single-row fit and a content width of at least 60 px for both pills
   at 1360 and 1440 px under Linux font metrics.
2. **Notices**: the synthetic notice is one line (two at most below 900 px)
   with the full sentence in its tooltip.
3. **View bar**: the seven view tabs in one row at every width. Where they do
   not fit, the tab rail scrolls sideways inside itself; keyboard focus and a
   view change bring the active tab on screen. Its edge scroll-fade pairs
   `-webkit-mask-image` and `mask-image` (`padding-box`) while `.view-bar::before`
   paints the structural rail border unmasked behind `.tabs` so WebKitGTK (Linux
   Tauri) never washes out the rail's bottom border. The **Metrics** toggle sits
   at the end of the bar, outside the tablist.
4. **Time dock**: transport, scrubber and, when **Timeline** is open, the
   nine tracks. It is above every view.
5. **Metric strip**: the six key metrics at the replay cursor. It is not
   permanent chrome: shown on Overview and hidden on the other views unless
   the viewer asks for it with **Metrics**. The choice is kept per viewer for
   two groups, Overview and the other cursor views, in localStorage
   (`sonder-observatory.metrics`, try/catch). Compare never shows it and
   disables the toggle, because the strip is scoped to the cursor and
   Compare reads whole recordings. The strip is rendered and kept current
   while it is hidden.
6. **View and inspector**, split by the resizable handle.

The bands from the view bar down are 8 px apart.

Sources below 900 px: the sidebar starts closed whatever is stored, and
crossing below 900 px closes it, because stacked above the view it takes the
whole first screen. It still opens from the **Sources** toggle. The stored
choice is the wide-layout choice only: nothing done below 900 px is stored,
and crossing back above 900 px restores it (open when nothing is stored).

Budget (final): at 1440x1000 the view starts at or above y=240; at 1280x720
the view is at least 450 px tall; at 420x800 the view starts at or above
y=420 and the first table row is on the first screen; the app bar is at most
52 px and the synthetic notice at most 32 px tall at 1440 wide. A missed
budget is fixed in the layout, never by raising the number.

## Overview

Primary dashboard:

- tokens/sec
- prefill throughput
- p50/p95 time-to-first-token
- p50/p95 inter-token latency
- context usage
- KV allocated/reused/evicted
- VRAM/RAM
- active model/backend
- active agents
- recorder state

The central visual should answer **what is active now?**, not merely decorate the metrics.

## Live Session

Three synchronized regions:

### Scene

Selectable views:

- inference pipeline
- cache/memory
- agent topology
- device topology
- event-flow graph

### Inspector

Selection persists until dismissed. Inspectors display evidence and units, not prose guesses.

Example token/node inspector:

- token ID/text (if capture enabled)
- position
- selected probability/logprob
- candidate distribution
- request/run/agent
- backend/device
- timings
- related events

### Timeline

One timeline drives all views.

Tracks can include:

- tokens
- requests
- agents
- tools
- model lifecycle
- cache
- compaction
- retries/errors
- device transfers
- resource pressure

## Replay

Replay is a first-class mode, not a video player.

Capabilities:

- time scrub
- play/pause/speed
- filter by event type
- jump to error/retry/compaction
- compare two runs
- inspect state snapshot
- open selected interval in diagnostics
- preserve selected entity while scrubbing where identity remains valid

## 3D semantics

3D should be used when spatial structure makes a relationship easier to understand:

- layer/operator pipeline
- multi-node device topology
- agent graph
- cache pools/tiers
- context lineage

Do **not** label arbitrary latent clusters as "reasoning", "knowledge", or "safety" unless a specific measured/derived signal actually maps to those categories.

Recommended mappings:

- node size -> bytes/tokens/work
- edge width -> context bytes/tokens transferred
- pulse rate -> event frequency
- opacity -> activity/age
- stable semantic color -> event class/state
- depth -> explicit pipeline or topology dimension

Every mapping needs a visible legend.

The 3D Inference tab applies these to the reported request pipeline (depth =
stages, rows = model × node, size = backend tokens, pulse = stage event rate,
opacity = age); see [3D Inference notes](integration/inference3d.md).
The KV pool row also says, in words, who holds each KV sequence (`kv.sequence.usage`), with no extra drawing.
Beside Output it draws the probability bars of the newest token that has a
candidates event, as before. The "Token alternatives" button in the camera
row cuts to a close view of the last 32 such tokens of one request: one row
of standing bars per token, the newest in front, candidates across, bar
height = probability. Position carries the order, a cap with an outline marks
the sampled candidate, and a frame with a block at each end marks the
selected token, so none of them needs colour. "Reset view" returns to the
pipeline. The legend names what the current view draws, and the "Token
alternatives" table gives the rows of that view as text, also without WebGL.
The switch is a cut: the camera does not travel and the rows appear in
place. The pipeline view itself is as it was, with two declared exceptions.
The legend entry for the bars beside Output says "newest token that has a
candidates event" where it said "latest token". And the readout of a selected
token that is one of the shown rows also names its candidates and the rank of
the sampled token, for as long as it is one of those rows.

## Visual system

Base direction from the concept board:

- deep navy/near-black background
- cool blue primary interaction accent
- cyan for activation/throughput/transfer
- purple for attention/relationship class
- green for success/healthy
- amber for warning/backpressure/probability emphasis
- red for error
- thin borders; limited glow; glow carries active-state meaning

Accessibility:

- state must not be communicated by color alone
- keyboard navigation for all inspectors/timelines
- reduced-motion mode
- pause for continuous motion
- legible 100–200% scaling
- no hover-only critical controls
- color-contrast audit before release

## Useful diagnostic visualizations

- context growth vs compaction
- KV hit/miss/eviction timeline
- scheduler queue and running batch
- per-agent token/latency allocation
- duplicate work detector
- retry/no-progress loop visualization
- model residency and load/unload churn
- CPU/GPU/NPU placement
- network transfer between Sonder nodes
- speculative decoding accepted/rejected token runs
- MoE expert routing when exposed
