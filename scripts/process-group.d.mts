export function groupAlive(pgid: number, options?: {
    platform?: string;
    kill?: (pid: number, signal: number) => unknown;
    processes?: () => { pid?: number; group: number; state: string }[] | null;
}): boolean;
export interface ProcessIdentity {
    bootId: string | null;
    startTime: string;
}
export function processIdentity(pid: number, options?: {
    platform?: string;
    readFile?: (file: string) => string;
    ps?: (pid: number) => string;
}): ProcessIdentity | null;
export function keptGroupCheck(
    entry: { pgid?: unknown; identity?: Partial<ProcessIdentity> | null } | null | undefined,
    options?: { identity?: (pid: number) => ProcessIdentity | null },
): { ok: true } | { ok: false; reason: string };
