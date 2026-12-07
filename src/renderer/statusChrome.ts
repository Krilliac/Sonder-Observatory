/**
 * Header status badges, connection/mode chips, synthetic data banner,
 * action button labels, and the #warnings polite live region.
 */
import type { ProducerConnection } from "../ingest/live/manager";
import { RECORDING_EXTENSION } from "../recording/sobs";
import { MAX_SEQUENCE_GAPS_PER_STREAM, type SessionStore } from "../replay/session";
import { byId, h } from "./dom";
import { producersInSession, syntheticBannerText } from "./navigation";
import { producerCardModel } from "./producersPanel";
import { sessionStatus, type SessionStatus } from "./sessionStatus";

export interface HeaderStatusInput {
    store: SessionStore;
    /** Computed once per render by the caller (currentSessionStatus) and shared with the onboarding status. */
    status: SessionStatus;
    follow: boolean;
    playing: boolean;
    speed: number;
}

export interface WarningsInput {
    store: SessionStore;
    connections: readonly ProducerConnection[];
    launchNotices: readonly string[];
    notices: readonly string[];
    navNotice: string | null;
    exportNotice: string | null;
}

/**
 * The connection wording for the current session (sessionStatus.ts). The
 * header and the onboarding status both read this, so they cannot disagree.
 */
export function currentSessionStatus(store: SessionStore, connections: readonly ProducerConnection[], closedCount: number): SessionStatus {
    return sessionStatus({
        source: store.source,
        sourceLabel: store.sourceLabel,
        truncated: store.truncatedRecording !== null,
        states: connections.map((c) => producerCardModel(c).state),
        closedCount,
    });
}

/**
 * Header mode chip (design board "Status indicators"): whether the view
 * follows live data or replays. Words carry the state; the dot colour only
 * repeats it.
 */
function renderModeChip(input: HeaderStatusInput): void {
    const mode = byId("mode-chip");
    let modeText = "";
    let modeTone = "idle";
    if (input.store.events.length > 0) {
        if (input.store.source === "live" && input.follow) {
            modeText = "Live";
            modeTone = "live";
        } else if (input.playing) {
            modeText = `Replaying · ${input.speed}×`;
            modeTone = "live";
        } else {
            modeText = input.follow ? "Replay · at end" : "Replay · paused at cursor";
        }
    }
    if (mode.textContent !== modeText || mode.dataset.tone !== modeTone) {
        mode.textContent = modeText;
        mode.dataset.tone = modeTone;
    }
}

/** Writes text and tone only when they changed (#live-status is a live region). */
function setStatusText(el: HTMLElement, text: string, tone?: string): void {
    if (el.textContent !== text) {
        el.textContent = text;
    }
    if (tone !== undefined && el.dataset.tone !== tone) {
        el.dataset.tone = tone;
    }
}

const CAPTURE_PREFIX = "text capture: ";

/**
 * #capture-badge reads "text capture: <policy>". The prefix is its own span so shell.css can drop it
 * visually (kept for assistive technology) where the one-row bar is tight, which leaves the policy,
 * the part that matters, readable. textContent stays the whole sentence.
 */
function setCaptureBadge(el: HTMLElement, policy: string, tone: string): void {
    if (el.textContent !== `${CAPTURE_PREFIX}${policy}`) {
        el.replaceChildren(h("span", { class: "badge-prefix", text: CAPTURE_PREFIX }), policy);
    }
    if (el.dataset.tone !== tone) {
        el.dataset.tone = tone;
    }
}

/** Sets or removes a tooltip, only when it changed. */
function setTitle(el: HTMLElement, title: string): void {
    if (title === "") {
        if (el.hasAttribute("title")) {
            el.removeAttribute("title");
        }
    } else if (el.title !== title) {
        el.title = title;
    }
}

/**
 * #capture-badge tone: "none" and "unspecified" declare no captured text;
 * any other declared policy means producers are sending text.
 */
function captureTone(policy: string): "idle" | "warn" {
    return policy === "none" || policy === "unspecified" ? "idle" : "warn";
}

export function renderHeaderStatus(input: HeaderStatusInput): void {
    const s = input.store;
    const status = input.status;
    const source = byId("source-badge");
    setStatusText(source, status.source);
    // The badge is one line with an ellipsis (shell.css); the tooltip has the whole label.
    setTitle(source, status.source);
    setStatusText(byId("conn-chip"), status.conn.text, status.conn.tone);
    setStatusText(byId("live-status"), status.live.text, status.live.tone);
    renderModeChip(input);
    const producers = producersInSession(s.events);
    const syntheticNames = producers.filter((p) => p.synthetic).map((p) => p.name);
    const synthetic = s.manifest?.synthetic === true || syntheticNames.length > 0;
    byId("synthetic-badge").hidden = !synthetic;
    const banner = byId("synthetic-banner");
    banner.hidden = !synthetic;
    const bannerText = syntheticBannerText(syntheticNames);
    if (banner.textContent !== bannerText) {
        banner.textContent = bannerText;
    }
    // One line with an ellipsis (shell.css); the tooltip has the whole sentence.
    setTitle(banner, bannerText);
    const policy = s.capturePolicy;
    const capture = byId("capture-badge");
    const captureText = `text capture: ${policy}`;
    setCaptureBadge(capture, policy, captureTone(policy));
    // A long declared policy is cut with an ellipsis where the bar is narrow (shell.css); the tooltip has all of it.
    setTitle(capture, captureText);
    const save = byId<HTMLButtonElement>("save-btn");
    save.disabled = s.events.length === 0;
    byId<HTMLButtonElement>("export-btn").disabled = s.events.length === 0;
    // The label never changes, so the bar does not reflow while a live session streams; the detail is the tooltip.
    const saveLabel = `Save (${RECORDING_EXTENSION})`;
    if (save.textContent !== saveLabel) {
        save.textContent = saveLabel;
    }
    setTitle(
        save,
        s.source === "live" ? `Save live session (${s.events.length} events${s.droppedByRetention > 0 ? `, ${s.droppedByRetention} older dropped` : ""})` : "",
    );
    byId<HTMLButtonElement>("play-btn").textContent = input.playing ? "Pause" : "Play";
}

/**
 * The missing-sequence warning, or null without gaps. Past MAX_SEQUENCE_GAPS_PER_STREAM gaps a stream's further
 * gaps are not kept (`gapsTruncated`), so both numbers are then lower bounds and the text says so. Pure.
 */
export function sequenceGapNotice(store: Pick<SessionStore, "gaps" | "gapsTruncated">): string | null {
    const gaps = store.gaps;
    if (gaps.length === 0) {
        return null;
    }
    const missing = gaps.reduce((n, g) => n + (g.to - g.from + 1), 0);
    return store.gapsTruncated
        ? `at least ${missing} sequence number(s) missing across at least ${gaps.length} gap(s) ` +
              `(only the first ${MAX_SEQUENCE_GAPS_PER_STREAM} gaps of a stream are counted): possible dropped telemetry`
        : `${missing} sequence number(s) missing across ${gaps.length} gap(s): possible dropped telemetry`;
}

/** #warnings is a polite live region: it is rewritten only when its text changes. */
export function renderWarningsRegion(input: WarningsInput, previousText: string): string {
    const s = input.store;
    const items: string[] = [
        ...input.launchNotices,
        ...input.notices,
        ...(input.navNotice ? [input.navNotice] : []),
        ...(input.exportNotice ? [input.exportNotice] : []),
    ];
    const retention = s.retentionNotice;
    if (retention !== null) {
        items.push(retention);
    }
    const partial = s.partialRecordingNotice;
    if (partial !== null) {
        items.push(partial);
    }
    const rejected = s.rejectedNotice;
    if (rejected !== null) {
        items.push(rejected);
    }
    const gapNotice = sequenceGapNotice(s);
    if (gapNotice !== null) {
        items.push(gapNotice);
    }
    if (s.duplicates > 0) {
        items.push(`${s.duplicates} duplicate event id(s) ignored`);
    }
    if (s.manifest && !s.manifest.complete) {
        items.push("recording manifest marks this session as incomplete");
    }
    for (const c of input.connections) {
        if (c.status.warning) {
            items.push(`${c.identity?.name ?? c.url}: ${c.status.warning}`);
        }
    }
    const text = items.join("\n");
    if (text === previousText) {
        return previousText;
    }
    byId("warnings").replaceChildren(...items.map((t) => h("div", { class: "warning", text: `⚠ ${t}` })));
    return text;
}
