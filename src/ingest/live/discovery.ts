/**
 * Producer URL classification and discovery for live ingest
 * (live producer protocol v1, docs/TELEMETRY_PROTOCOL.md).
 *
 * - An http(s) URL with an empty path or "/" is a base URL: the discovery
 *   document is fetched from /.well-known/sonder-telemetry on it.
 * - A URL ending in /.well-known/sonder-telemetry is a discovery URL.
 * - Anything else (including every ws(s) URL) is a stream URL.
 */
import {
    WELL_KNOWN_DISCOVERY_PATH,
    parseDiscovery,
    type ProducerDiscovery,
    type StreamTransport,
} from "../../protocol/discovery";
import { formatIssues } from "../../protocol/validate";
import { endpointPolicyViolation, isLoopbackHost, type TransportPreference } from "./endpoint";
import { NO_CREDENTIALS, NO_REDIRECTS, REDIRECT_REFUSED, isRedirect, type FetchLike } from "./transports";

export type ProducerUrlKind = "base" | "discovery" | "stream";

export interface ClassifiedProducerUrl {
    ok: boolean;
    kind: ProducerUrlKind | null;
    /** Where the discovery document lives (base and discovery URLs). */
    discoveryUrl: string | null;
    message: string | null;
}

/** Stream preference order when no transport is forced. */
export const TRANSPORT_ORDER: readonly StreamTransport[] = ["sse", "ndjson", "websocket"];

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5000;

/** Largest discovery document read; a bigger one is refused unread. */
export const MAX_DISCOVERY_BYTES = 64 * 1024;

export function classifyProducerUrl(url: string): ClassifiedProducerUrl {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return { ok: false, kind: null, discoveryUrl: null, message: "not a valid URL" };
    }
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    const isWs = parsed.protocol === "ws:" || parsed.protocol === "wss:";
    if (!isHttp && !isWs) {
        return { ok: false, kind: null, discoveryUrl: null, message: "must use ws://, wss://, http:// or https://" };
    }
    const violation = endpointPolicyViolation(parsed);
    if (violation !== null) {
        return { ok: false, kind: null, discoveryUrl: null, message: violation };
    }
    if (isHttp && (parsed.pathname === "" || parsed.pathname === "/")) {
        const discovery = new URL(WELL_KNOWN_DISCOVERY_PATH, parsed);
        return { ok: true, kind: "base", discoveryUrl: discovery.toString(), message: null };
    }
    if (isHttp && parsed.pathname.replace(/\/+$/, "").endsWith(WELL_KNOWN_DISCOVERY_PATH)) {
        return { ok: true, kind: "discovery", discoveryUrl: parsed.toString(), message: null };
    }
    return { ok: true, kind: "stream", discoveryUrl: null, message: null };
}

/** Parses a Retry-After value (delta-seconds or HTTP date) into ms, or null when absent/invalid. */
function parseRetryAfterMs(value: string | null): number | null {
    if (value === null) {
        return null;
    }
    const text = value.trim();
    if (/^\d{1,9}$/.test(text)) {
        return Number(text) * 1000;
    }
    const at = Date.parse(text);
    return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

export interface DiscoveryFetchResult {
    ok: boolean;
    discovery: ProducerDiscovery | null;
    /** HTTP status when a response arrived. */
    status: number | null;
    error: string | null;
    /** The request failed at the network level from a page (typical of a CORS refusal). */
    corsSuspected: boolean;
    /** True when retrying discovery later could succeed (network error, timeout, 408/425/429, or 5xx). */
    transient: boolean;
    /** Server-requested wait from a Retry-After header (seconds form or HTTP date), in ms; null when absent or unparsable. */
    retryAfterMs?: number | null;
}

export interface DiscoveryFetchOptions {
    token?: string;
    fetch?: FetchLike;
    timeoutMs?: number;
    /** Optional caller abort signal (e.g. client.stop()) to cancel an in-flight discovery request. */
    signal?: AbortSignal;
}

/** The origin the viewer runs on, for CORS hints ("this page's origin" outside a browser). */
export function viewerOrigin(): string {
    const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin;
    return typeof origin === "string" && origin !== "" && origin !== "null" ? origin : "this page's origin";
}

/**
 * Operator guidance when a producer refused (or did not answer) a
 * cross-origin request: which allowlist to change, per producer. The
 * Runtime-wide SONDER_CORS_ORIGINS fallback is named with its cost: it opens
 * every Runtime route, admin routes included in local-open mode, to that
 * origin (and the dev, preview and Tauri origins are shared with other apps).
 */
export function corsHint(origin: string = viewerOrigin()): string {
    return (
        `if the producer is running, allow ${origin}: Sonder Runtime lists it in SONDER_OBSERVATORY_ORIGINS ` +
        `(telemetry routes only; on runtimes without that setting SONDER_CORS_ORIGINS works too, but it also ` +
        `allows that origin to call admin routes); Sonder-Inference takes --cors-origin ${origin}`
    );
}

export type BoundedRead = { ok: true; text: string } | { ok: false; error: string };

/** Reads a response body as text, refusing more than `limit` bytes. */
export async function readBoundedText(response: Response, limit: number): Promise<BoundedRead> {
    const tooLarge = { ok: false as const, error: `larger than ${Math.round(limit / 1024)} KiB` };
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) {
        await response.body?.cancel().catch(() => undefined);
        return tooLarge;
    }
    if (!response.body) {
        const text = await response.text();
        return new TextEncoder().encode(text).length > limit ? tooLarge : { ok: true, text };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            if (!value) {
                continue;
            }
            size += value.byteLength;
            if (size > limit) {
                await reader.cancel().catch(() => undefined);
                return tooLarge;
            }
            text += decoder.decode(value, { stream: true });
        }
        return { ok: true, text: text + decoder.decode() };
    } finally {
        reader.releaseLock();
    }
}

async function readErrorCode(response: Response): Promise<string | null> {
    try {
        const read = await readBoundedText(response, 4096);
        if (!read.ok) {
            return null;
        }
        const body = JSON.parse(read.text) as { error?: { code?: unknown } };
        return typeof body?.error?.code === "string" ? body.error.code : null;
    } catch {
        return null;
    }
}

/** Fetches and validates a discovery document. Never throws. */
export async function fetchDiscovery(url: string, options: DiscoveryFetchOptions = {}): Promise<DiscoveryFetchResult> {
    const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const onCallerAbort = () => controller.abort();
    if (options.signal) {
        if (options.signal.aborted) {
            controller.abort();
        } else {
            options.signal.addEventListener("abort", onCallerAbort, { once: true });
        }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-store" };
    if (options.token !== undefined) {
        headers.Authorization = `Bearer ${options.token}`;
    }
    const fail = (
        error: string,
        status: number | null = null,
        corsSuspected = false,
        transient = false,
    ): DiscoveryFetchResult => ({
        ok: false,
        discovery: null,
        status,
        error,
        corsSuspected,
        transient,
    });
    try {
        let response: Response;
        try {
            response = await fetchImpl(url, {
                headers,
                signal: controller.signal,
                cache: "no-store",
                credentials: NO_CREDENTIALS,
                redirect: NO_REDIRECTS,
            });
        } catch (error) {
            if ((error as { name?: string })?.name === "AbortError") {
                const callerAborted = options.signal?.aborted === true;
                return fail(
                    callerAborted
                        ? `discovery aborted at ${url}`
                        : `discovery timed out after ${timeoutMs} ms at ${url}`,
                    null,
                    false,
                    !callerAborted,
                );
            }
            return fail(`could not reach ${url} (${(error as Error)?.message ?? String(error)}); ${corsHint()}`, null, true, true);
        }
        if (isRedirect(response)) {
            await response.body?.cancel().catch(() => undefined);
            return fail(`discovery at ${url}: ${REDIRECT_REFUSED}`, response.status || null);
        }
        if (response.status === 401) {
            await response.body?.cancel().catch(() => undefined);
            return fail(
                options.token === undefined
                    ? "the producer requires a bearer token; add one to this connection"
                    : "the producer rejected the bearer token",
                401,
            );
        }
        if (response.status === 403) {
            const code = await readErrorCode(response);
            if (code === "forbidden_origin") {
                return fail(`the producer refused this origin (forbidden_origin); ${corsHint()}`, 403, true);
            }
            return fail(`the producer refused the request (HTTP 403${code ? ` ${code}` : ""})`, 403);
        }
        if (response.status === 404) {
            await response.body?.cancel().catch(() => undefined);
            return fail(
                `no discovery document at ${url} (HTTP 404); the producer may not publish telemetry — enter its stream URL instead`,
                404,
            );
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            const transient =
                response.status === 408 ||
                response.status === 425 ||
                response.status === 429 ||
                response.status >= 500;
            const failed = fail(`discovery failed with HTTP ${response.status} at ${url}`, response.status, false, transient);
            failed.retryAfterMs = response.status === 429 || response.status === 503
                ? parseRetryAfterMs(response.headers.get("retry-after"))
                : null;
            return failed;
        }
        let body: unknown;
        try {
            const read = await readBoundedText(response, MAX_DISCOVERY_BYTES);
            if (!read.ok) {
                return fail(`the discovery document at ${url} is ${read.error}; refused`, response.status);
            }
            body = JSON.parse(read.text);
        } catch (error) {
            if ((error as { name?: string })?.name === "AbortError") {
                const callerAborted = options.signal?.aborted === true;
                return fail(
                    callerAborted
                        ? `discovery aborted at ${url}`
                        : `discovery timed out after ${timeoutMs} ms at ${url}`,
                    null,
                    false,
                    !callerAborted,
                );
            }
            return fail(`the discovery document at ${url} is not JSON`, response.status);
        }
        const parsed = parseDiscovery(body);
        if (!parsed.ok) {
            return fail(
                `discovery document rejected: ${formatIssues(parsed.issues)}; you can still enter a stream URL directly`,
                response.status,
            );
        }
        return { ok: true, discovery: parsed.discovery, status: response.status, error: null, corsSuspected: false, transient: false };
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onCallerAbort);
    }
}

export interface SelectedStream {
    ok: boolean;
    url: string | null;
    transport: StreamTransport | null;
    message: string | null;
}

function isSameDiscoveryOrigin(discovery: URL, resolved: URL, transport: StreamTransport): boolean {
    if (transport === "websocket") {
        const expectedProtocol = discovery.protocol === "https:" ? "wss:" : "ws:";
        return resolved.protocol === expectedProtocol && resolved.host === discovery.host;
    }
    return resolved.origin === discovery.origin;
}

/**
 * Picks the stream to open from a discovery document: SSE, then NDJSON,
 * then WebSocket, unless a transport is forced. Relative stream URLs are
 * resolved against the discovery URL. With a token, WebSocket streams are
 * skipped (a browser cannot send Authorization on the handshake) and a
 * stream on a different origin is refused, so the token never leaves the
 * producer that asked for it. Loopback discovery documents (and callers with
 * `sameOriginOnly`) must stay on the discovery host+port, and remote
 * discovery documents are never permitted to pivot onto a loopback host.
 */
export function selectStream(
    discovery: ProducerDiscovery,
    discoveryUrl: string,
    options: { transport?: TransportPreference; hasToken?: boolean; sameOriginOnly?: boolean } = {},
): SelectedStream {
    const forced = options.transport && options.transport !== "auto" ? options.transport : null;
    const order = forced ? [forced] : TRANSPORT_ORDER;
    const discoveryParsed = new URL(discoveryUrl);
    const origin = discoveryParsed.origin;
    const discoveryLoopback = isLoopbackHost(discoveryParsed.hostname);
    const problems: string[] = [];
    for (const transport of order) {
        const stream = discovery.streams.find((s) => s.transport === transport);
        if (!stream) {
            continue;
        }
        if (transport === "websocket" && options.hasToken) {
            problems.push("the websocket stream cannot carry a bearer token");
            continue;
        }
        let resolved: URL;
        try {
            resolved = new URL(stream.url, discoveryUrl);
        } catch {
            problems.push(`${transport} stream URL ${JSON.stringify(stream.url)} is not valid`);
            continue;
        }
        const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(stream.url.trim());
        if (transport === "websocket" && !hasExplicitScheme && (resolved.protocol === "http:" || resolved.protocol === "https:")) {
            // A relative WebSocket path resolves against the http(s) discovery URL.
            resolved.protocol = resolved.protocol === "https:" ? "wss:" : "ws:";
        }
        const violation = endpointPolicyViolation(resolved);
        if (violation !== null) {
            problems.push(`${transport} stream refused: ${violation}`);
            continue;
        }
        const isHttp = resolved.protocol === "http:" || resolved.protocol === "https:";
        const isWs = resolved.protocol === "ws:" || resolved.protocol === "wss:";
        if (transport === "websocket" ? !isWs : !isHttp) {
            problems.push(
                `${transport} stream refused: ${transport} needs ${transport === "websocket" ? "a ws(s)://" : "an http(s)://"} URL`,
            );
            continue;
        }
        if (options.hasToken && resolved.origin !== origin) {
            problems.push(`${transport} stream is on another origin (${resolved.origin}); refusing to send the token there`);
            continue;
        }
        if (!discoveryLoopback && isLoopbackHost(resolved.hostname)) {
            problems.push(`${transport} stream targets loopback (${resolved.origin}) from a remote discovery document; refusing loopback pivot`);
            continue;
        }
        if ((discoveryLoopback || options.sameOriginOnly) && !isSameDiscoveryOrigin(discoveryParsed, resolved, transport)) {
            problems.push(`${transport} stream is on another origin (${resolved.origin}); discovered streams must stay on ${origin}`);
            continue;
        }
        return { ok: true, url: resolved.toString(), transport, message: null };
    }
    const wanted = forced ? `${forced} stream` : "usable stream";
    return {
        ok: false,
        url: null,
        transport: null,
        message: `the producer offers no ${wanted}${problems.length > 0 ? ` (${problems.join("; ")})` : ""}`,
    };
}
