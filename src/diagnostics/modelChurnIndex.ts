import type { ObservatoryEvent } from "../protocol/events";
import type { DiagnosticsConfig, Finding } from "./types";
import { safeSpanMs } from "./detectors/shared";
import { str } from "./util";
import { DiagnosticMap, DiagnosticRows } from "./persistent";

class ChurnBurst {
    first: ObservatoryEvent;
    last: ObservatoryEvent;
    end: number;
    count = 0;
    loads = 0;
    ids = new DiagnosticRows<string>();
    models = new DiagnosticRows<string>();
    // Long churn episodes keep one entry per contributing event.
    seenIds = new DiagnosticMap<true>(1023);
    seenModels = new DiagnosticMap<true>();
    finding: Finding | undefined;

    constructor(event: ObservatoryEvent, end: number) {
        this.first = event;
        this.last = event;
        this.end = end;
    }

    fork(): ChurnBurst {
        const copy = new ChurnBurst(this.first, this.end);
        copy.last = this.last;
        copy.count = this.count;
        copy.loads = this.loads;
        copy.ids = this.ids.fork();
        copy.models = this.models.fork();
        copy.seenIds = this.seenIds.fork();
        copy.seenModels = this.seenModels.fork();
        copy.finding = this.finding;
        return copy;
    }

    add(event: ObservatoryEvent, end: number): void {
        this.last = event;
        this.end = end;
        this.count += 1;
        if (event.event_type === "model.load.completed") this.loads += 1;
        if (this.seenIds.get(event.event_id) === undefined) {
            this.seenIds.set(event.event_id, true);
            this.ids.push(event.event_id);
        }
        const model = event.model_instance_id ?? str(event, "model") ?? "unknown";
        if (this.seenModels.get(model) === undefined) {
            this.seenModels.set(model, true);
            this.models.push(model);
        }
        this.finding = undefined;
    }

    report(cfg: DiagnosticsConfig["modelChurn"]): Finding {
        if (this.finding !== undefined) return this.finding;
        const unloads = this.count - this.loads;
        const span = safeSpanMs(this.first.mono_ns, this.last.mono_ns);
        return this.finding = {
            id: `model-churn:${this.first.event_id}`,
            kind: "model-churn",
            severity: this.count >= cfg.count * 2 ? "critical" : "warning",
            startNs: this.first.mono_ns,
            endNs: this.last.mono_ns,
            summary: `${this.loads} model load(s) and ${unloads} unload(s) within ${span} ms across ${this.models.length} model instance(s) (threshold ${cfg.count} per ${cfg.windowMs} ms).`,
            evidenceEventIds: this.ids.array(),
            facts: { loads: this.loads, unloads, span_ms: span, models: this.models.array().join(", ") },
            provenance: "derived",
        };
    }
}

/** Online union of all qualifying windows, matching findBurstsLinear's marking. */
export class ModelChurnIndex {
    private transitions = new DiagnosticRows<ObservatoryEvent>();
    private closed = new DiagnosticRows<Finding>();
    private firstInWindow = 0;
    private burst: ChurnBurst | undefined;
    private ownBurst = true;

    fork(): ModelChurnIndex {
        const copy = new ModelChurnIndex();
        copy.transitions = this.transitions.fork();
        copy.closed = this.closed.fork();
        copy.firstInWindow = this.firstInWindow;
        copy.burst = this.burst;
        copy.ownBurst = false;
        this.ownBurst = false;
        return copy;
    }

    extend(events: readonly ObservatoryEvent[], cfg: DiagnosticsConfig["modelChurn"]): Finding[] {
        if (!Number.isFinite(cfg.count) || cfg.count < 1 || !Number.isFinite(cfg.windowMs) || cfg.windowMs < 0) return [];
        const threshold = Math.ceil(cfg.count);
        const windowNs = cfg.windowMs * 1e6;
        for (const event of events) {
            if (!Number.isFinite(event.mono_ns)) continue;
            const end = this.transitions.length;
            this.transitions.push(event);
            while (this.firstInWindow < end && event.mono_ns - this.transitions.at(this.firstInWindow).mono_ns > windowNs) {
                this.firstInWindow += 1;
            }
            if (end - this.firstInWindow + 1 < threshold) continue;
            const first = this.transitions.at(this.firstInWindow);
            const joins = this.burst !== undefined && this.burst.end + 1 >= this.firstInWindow &&
                first.mono_ns - this.burst.last.mono_ns <= windowNs;
            if (!joins) {
                if (this.burst !== undefined) this.closed.push(this.burst.report(cfg));
                this.burst = new ChurnBurst(first, this.firstInWindow - 1);
                this.ownBurst = true;
            } else if (!this.ownBurst) {
                this.burst = this.burst!.fork();
                this.ownBurst = true;
            }
            for (let i = this.burst!.end + 1; i <= end; i += 1) this.burst!.add(this.transitions.at(i), i);
        }
        return this.burst === undefined ? this.closed.array() : [...this.closed.array(), this.burst.report(cfg)];
    }
}
