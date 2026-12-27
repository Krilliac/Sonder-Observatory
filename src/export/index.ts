/**
 * Export & reports. Entry point for the renderer's "Export" menu (see
 * docs/integration/export.md):
 *
 *   await exportWithConfirmation("html", { events: store.events, range }, confirmSensitiveExport);
 *
 * All renderers are pure (string in, string out) and deterministic when
 * `generatedAt` is fixed; only saveText() touches the environment, and it is
 * reached only through exportSession(), which refuses sensitive exports
 * (full text capture / tool payloads) without an explicit acknowledgement.
 */
import { renderHtml } from "./html";
import { renderJson } from "./json";
import { renderMarkdown } from "./markdown";
import { type ReportInput } from "./report";
import { buildReportForExportRender } from "./reportSelection";
import { saveText, suggestedFileName, type ExportFormat, type SaveOptions, type SaveResult } from "./save";
import { assessExportSensitivity, SensitiveExportError, type ExportSensitivity } from "./sensitivity";
import { buildExportReportAt, snapshotAndValidateExportInput } from "./snapshot";
import { renderSobs } from "./sobs";

export * from "./filter";
export * from "./report";
// saveText / downloadText are deliberately not re-exported: every write goes
// through exportSession(), which enforces the sensitive-data acknowledgement.
export { browserDownloadHost, EXPORT_FORMAT_IDS, EXPORT_FORMATS, suggestedFileName, type DownloadHost, type ExportFormat, type SaveOptions, type SaveResult } from "./save";
export * from "./sensitivity";
export { confirmSensitiveExport } from "./confirmDialog";
export { renderHtml, REPORT_CSP } from "./html";
export { renderJson, toJsonExportObject, type JsonExport } from "./json";
export { renderMarkdown, mdEscape, type MarkdownOptions } from "./markdown";
export { renderSobs, type SobsExportOptions } from "./sobs";
export { InvalidExportInputError, buildExportReportAt, snapshotAndValidateExportInput, snapshotExportableSession } from "./snapshot";
export { renderTimelineSvg, renderTopologySvg, resolveColor } from "./svg";
export { metricRows } from "./summary";

export interface RenderedExport {
    format: ExportFormat;
    fileName: string;
    content: string;
}

/** Renders one export format for the given events / range. */
export function renderExport(format: ExportFormat, input: ReportInput, cursorCount?: number): RenderedExport {
    const rawAt = input.generatedAt;
    const at = rawAt instanceof Date && Number.isFinite(rawAt.getTime()) ? rawAt : new Date();
    const withStamp = { ...input, generatedAt: at };
    const sessionId = input.events[0]?.session_id;
    const fileName = suggestedFileName(format, sessionId, at);
    if (format === "sobs") {
        return { format, fileName, content: renderSobs(input.events, input.range, at) };
    }
    const report = cursorCount !== undefined ? buildExportReportAt(withStamp, cursorCount) : buildReportForExportRender(withStamp);
    const content = format === "html" ? renderHtml(report) : format === "markdown" ? renderMarkdown(report) : renderJson(report);
    return { format, fileName, content };
}

export interface ExportOptions extends SaveOptions {
    /**
     * Set only after the user accepted the sensitive-data warning
     * (sensitiveExportWarning / confirmSensitiveExport). Without it a session
     * with full text capture or unredacted tool payloads is not written.
     */
    acknowledgeSensitive?: boolean;
    /** Optional replay cursor event count to export a detached cursor-scoped report via `buildReportAt`. */
    cursorCount?: number;
}

/**
 * Returns true if a post-confirm re-scan introduces any newly flagged sensitive
 * category/reason (or elevates an affected-event count) not covered by `initial`.
 */
function hasNewSensitivityCategory(initial: ExportSensitivity, recheck: ExportSensitivity): boolean {
    if (!initial.sensitive && recheck.sensitive) {
        return true;
    }
    if (recheck.capturePolicy !== initial.capturePolicy) {
        return true;
    }
    if (recheck.fullText && !initial.fullText) {
        return true;
    }
    if (recheck.toolPayloads && !initial.toolPayloads) {
        return true;
    }
    if (recheck.secrets && !initial.secrets) {
        return true;
    }
    if (recheck.unrecognizedText === true && initial.unrecognizedText !== true) {
        return true;
    }
    if (recheck.unverifiedPayloads === true && initial.unverifiedPayloads !== true) {
        return true;
    }
    if (recheck.fullTextEvents > initial.fullTextEvents) {
        return true;
    }
    if (recheck.toolPayloadEvents > initial.toolPayloadEvents) {
        return true;
    }
    if (recheck.secretEvents > initial.secretEvents) {
        return true;
    }
    if ((recheck.unrecognizedTextEvents ?? 0) > (initial.unrecognizedTextEvents ?? 0)) {
        return true;
    }
    if ((recheck.unverifiedPayloadEvents ?? 0) > (initial.unverifiedPayloadEvents ?? 0)) {
        return true;
    }
    return false;
}

/**
 * Renders and saves (native dialog on desktop, download in a browser). Null if
 * cancelled or nothing to export. Throws SensitiveExportError, before
 * rendering or writing anything, for a sensitive export that was not acknowledged.
 * Takes one validated immutable pure-JSON snapshot at the write boundary so
 * sensitivity scanning and serialization read the exact same data (OBS-01, OBS-F01).
 */
export async function exportSession(format: ExportFormat, input: ReportInput, options: ExportOptions = {}): Promise<SaveResult | null> {
    const snapshot = snapshotAndValidateExportInput(input);
    if (snapshot.events.length === 0) {
        return null;
    }
    const assessment = assessExportSensitivity(snapshot.events, snapshot.range);
    if (assessment.sensitive && options.acknowledgeSensitive !== true) {
        throw new SensitiveExportError(assessment);
    }
    const out = renderExport(format, snapshot, options.cursorCount);
    return saveText(out.fileName, out.content, format, options);
}

/**
 * exportSession() with the warning step: when the export is sensitive,
 * `confirm` is awaited (e.g. confirmSensitiveExport) and nothing is written
 * unless it resolves true. Immediately after `await confirm(...)`, takes a
 * fresh validated immutable snapshot and re-scans synchronously with zero
 * awaits before rendering from that exact post-confirm snapshot; returns null
 * if newly sensitive data or categories appeared during confirmation (OBS-01, OBS-F01).
 */
export async function exportWithConfirmation(
    format: ExportFormat,
    input: ReportInput,
    confirm: (assessment: ExportSensitivity) => Promise<boolean>,
    options: Pick<ExportOptions, keyof SaveOptions | "cursorCount"> = {},
): Promise<SaveResult | null> {
    const snapshot1 = snapshotAndValidateExportInput(input);
    if (snapshot1.events.length === 0) {
        return null;
    }
    const initial = assessExportSensitivity(snapshot1.events, snapshot1.range);
    let finalSnapshot = snapshot1;
    if (initial.sensitive) {
        const accepted = await confirm(initial);
        if (!accepted) {
            return null;
        }
        const snapshot2 = snapshotAndValidateExportInput(input);
        if (snapshot2.events.length === 0) {
            return null;
        }
        const recheck = assessExportSensitivity(snapshot2.events, snapshot2.range);
        if (hasNewSensitivityCategory(initial, recheck)) {
            return null;
        }
        finalSnapshot = snapshot2;
    }
    const out = renderExport(format, finalSnapshot, options.cursorCount);
    return saveText(out.fileName, out.content, format, options);
}
