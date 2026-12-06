import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { groupAlive, keptGroupCheck, processIdentity, type ProcessIdentity } from "../scripts/process-group.mjs";

describe("ecosystem process-group cleanup", () => {
    const kill = () => undefined;

    it("does not report init-owned zombie-only groups as running", () => {
        expect(groupAlive(12, { platform: "linux", kill, processes: () => [{ group: 12, state: "Z" }] })).toBe(false);
    });

    it("still reports an active or stopped descendant beside a zombie", () => {
        for (const state of ["R", "S", "T"]) {
            expect(groupAlive(12, {
                platform: "linux", kill,
                processes: () => [{ group: 12, state: "Z" }, { group: 12, state }],
            })).toBe(true);
        }
    });

    it("preserves refusal when process visibility or permission is unknown", () => {
        expect(groupAlive(12, { platform: "linux", kill, processes: () => null })).toBe(true);
        expect(groupAlive(12, { kill: () => { throw Object.assign(new Error(), { code: "EPERM" }); } })).toBe(true);
        expect(groupAlive(12, { platform: "darwin", kill })).toBe(true);
        expect(groupAlive(12, { kill: () => { throw Object.assign(new Error(), { code: "ESRCH" }); } })).toBe(false);
    });

    it("does not infer zombie-only membership from a missing or changing census", () => {
        expect(groupAlive(12, { platform: "linux", kill, processes: () => [] })).toBe(true);
        expect(groupAlive(12, { platform: "linux", kill, processes: () => [{ group: 13, state: "Z" }] })).toBe(true);
        let reads = 0;
        expect(groupAlive(12, {
            platform: "linux", kill,
            processes: () => [{ pid: ++reads, group: 12, state: "Z" }],
        })).toBe(true);
        let signals = 0;
        expect(groupAlive(12, {
            platform: "linux", processes: () => [],
            kill: () => { if (++signals === 2) throw Object.assign(new Error(), { code: "ESRCH" }); },
        })).toBe(false);
    });

    it.skipIf(process.platform === "win32")("observes a real detached child until its exit", async () => {
        const child = spawn(process.execPath, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], { detached: true });
        try {
            await new Promise<void>((resolve, reject) => {
                child.stdout!.once("data", () => resolve());
                child.once("error", reject);
            });
            expect(groupAlive(child.pid!)).toBe(true);
        } finally {
            const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
            process.kill(-child.pid!, "SIGTERM");
            await exited;
        }
        expect(groupAlive(child.pid!)).toBe(false);
    });
});

describe("ecosystem --stop identity check", () => {
    const leader = { bootId: "boot-a", startTime: "4242" };
    const sameLeader = (): ProcessIdentity | null => ({ ...leader });

    it("allows signalling only the recorded leader", () => {
        expect(keptGroupCheck({ pgid: 4321, identity: leader }, { identity: sameLeader })).toEqual({ ok: true });
        const allowed = (entry: Parameters<typeof keptGroupCheck>[0], identity = sameLeader) =>
            keptGroupCheck(entry, { identity }).ok;
        expect(allowed({ pgid: 4321, identity: { ...leader, startTime: "9999" } })).toBe(false);
        expect(allowed({ pgid: 4321, identity: { ...leader, bootId: "boot-b" } })).toBe(false);
        expect(allowed({ pgid: 4321 })).toBe(false);
        expect(allowed({ pgid: 4321, identity: null })).toBe(false);
        expect(allowed({ pgid: 4321, identity: leader }, () => null)).toBe(false);
        for (const pgid of [0, 1, -5, 1.5, "4321", null, undefined, Number.NaN]) {
            expect(allowed({ pgid, identity: leader })).toBe(false);
        }
    });

    it("reads the Linux start time after the last ')' of /proc/<pid>/stat", () => {
        const stat = "77 (a (b) c) S 1 77 77 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 123456 0 0";
        const files: Record<string, string> = { "/proc/77/stat": stat, "/proc/sys/kernel/random/boot_id": "boot-a\n" };
        const readFile = (file: string) => {
            const value = files[file];
            if (value === undefined) {
                throw Object.assign(new Error("gone"), { code: "ENOENT" });
            }
            return value;
        };
        expect(processIdentity(77, { platform: "linux", readFile })).toEqual({ bootId: "boot-a", startTime: "123456" });
        expect(processIdentity(78, { platform: "linux", readFile })).toBeNull();
        expect(processIdentity(77, { platform: "darwin", ps: () => "Sun Dec  6 10:00:00 2026\n" }))
            .toEqual({ bootId: null, startTime: "Sun Dec  6 10:00:00 2026" });
        expect(processIdentity(77, { platform: "darwin", ps: () => "" })).toBeNull();
        expect(processIdentity(0, { platform: "linux", readFile })).toBeNull();
    });

    const script = fileURLToPath(new URL("../scripts/ecosystem-e2e.mjs", import.meta.url));

    async function withKeptChild(run: (pid: number, workdir: string) => void | Promise<void>) {
        const workdir = mkdtempSync(path.join(os.tmpdir(), "obs-stop-"));
        const child = spawn(process.execPath, ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"], { detached: true });
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        try {
            await new Promise<void>((resolve, reject) => {
                child.stdout!.once("data", () => resolve());
                child.once("error", reject);
            });
            await run(child.pid!, workdir);
        } finally {
            if (groupAlive(child.pid!)) {
                process.kill(-child.pid!, "SIGKILL");
            }
            await exited;
            rmSync(workdir, { recursive: true, force: true });
        }
    }

    function stop(workdir: string, processes: unknown[]) {
        writeFileSync(path.join(workdir, "stack.json"), JSON.stringify({ workdir, processes }));
        return spawnSync(process.execPath, [script, "--stop"], {
            env: { ...process.env, E2E_WORKDIR: workdir },
            encoding: "utf8",
            timeout: 10_000,
        });
    }

    it.skipIf(process.platform === "win32")("refuses to signal a group whose leader identity was not recorded", async () => {
        await withKeptChild((pid, workdir) => {
            const r = stop(workdir, [{ name: "inference", pgid: pid, log: "x.log" }]);
            expect(r.stderr).toMatch(/refusing to signal inference/);
            expect(r.status).toBe(1);
            expect(groupAlive(pid)).toBe(true);
        });
    });

    it.skipIf(process.platform === "win32")("stops a group whose leader still matches the record", async () => {
        await withKeptChild((pid, workdir) => {
            const r = stop(workdir, [{ name: "inference", pgid: pid, log: "x.log", identity: processIdentity(pid) }]);
            expect(r.stdout).toMatch(/stopped inference/);
            expect(r.status).toBe(0);
        });
    });
});
