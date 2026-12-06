import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

/** Read Linux process states; an unreadable census remains unknown. */
function linuxProcesses() {
    try {
        const entries = [];
        for (const pid of readdirSync("/proc")) {
            if (!/^\d+$/.test(pid)) {
                continue;
            }
            try {
                const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
                // comm may contain spaces/parentheses; fields follow its last ')'.
                const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
                const group = Number(fields[2]);
                if (!Number.isSafeInteger(group) || !fields[0]) {
                    return null;
                }
                entries.push({ pid: Number(pid), group, state: fields[0] });
            } catch (error) {
                if (error.code !== "ENOENT" && error.code !== "ESRCH") {
                    return null;
                }
            }
        }
        return entries;
    } catch {
        return null;
    }
}

/** Zombies await their parent/init reaper and cannot run or receive signals.
 * Live/stopped members, permissions errors and unknown censuses remain alive.
 * Other POSIX platforms retain the conservative kill(0) observation.
 */
export function groupAlive(pgid, {
    platform = process.platform,
    kill = process.kill.bind(process),
    processes = linuxProcesses,
} = {}) {
    try {
        kill(-pgid, 0);
    } catch (error) {
        return error.code !== "ESRCH";
    }
    if (platform !== "linux") {
        return true;
    }
    const census = processes();
    if (census === null) {
        return true;
    }
    const members = census.filter((entry) => entry.group === pgid);
    if (members.length === 0) {
        // Absence from a census is not evidence of zombie-only membership.
        try {
            kill(-pgid, 0);
            return true;
        } catch (error) {
            return error.code !== "ESRCH";
        }
    }
    if (members.some((entry) => entry.state !== "Z" && entry.state !== "X")) {
        return true;
    }
    const repeated = processes();
    // Confirm the same zombie membership twice after the supervised leader
    // exited. /proc is observational, not an atomic census during spawning.
    return repeated === null || JSON.stringify(members) !== JSON.stringify(repeated.filter((entry) => entry.group === pgid));
}

function runPs(pid) {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** Identify one process across pid reuse: { bootId, startTime } or null when
 * the process is gone or unreadable. On Linux startTime is field 22 of
 * /proc/<pid>/stat (clock ticks since boot) and bootId the kernel boot id; on
 * other POSIX platforms startTime is `ps -o lstart=` and bootId is null.
 */
export function processIdentity(pid, {
    platform = process.platform,
    readFile = (file) => readFileSync(file, "utf8"),
    ps = runPs,
} = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || platform === "win32") {
        return null;
    }
    try {
        if (platform === "linux") {
            const stat = readFile(`/proc/${pid}/stat`);
            // comm may contain spaces/parentheses; fields follow its last ')'.
            const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
            const startTime = fields[19];
            const bootId = readFile("/proc/sys/kernel/random/boot_id").trim();
            return startTime && /^\d+$/.test(startTime) && bootId ? { bootId, startTime } : null;
        }
        const startTime = ps(pid).trim();
        return startTime ? { bootId: null, startTime } : null;
    } catch {
        return null;
    }
}

/** Decide whether a group recorded by a --keep-running run may be signalled.
 * Only a valid pgid whose leader still carries the recorded identity passes;
 * a missing record, a gone leader or any mismatch is refused (if the leader
 * exited while descendants keep the group, they are left running).
 */
export function keptGroupCheck(entry, { identity = processIdentity } = {}) {
    const pgid = entry?.pgid;
    if (!Number.isSafeInteger(pgid) || pgid <= 1) {
        return { ok: false, reason: `invalid pgid ${JSON.stringify(pgid)}` };
    }
    const stored = entry.identity;
    if (!stored || typeof stored.startTime !== "string" || !stored.startTime) {
        return { ok: false, reason: "no recorded process identity" };
    }
    const current = identity(pgid);
    if (!current) {
        return { ok: false, reason: "its leader process is gone" };
    }
    if (current.startTime !== stored.startTime || (current.bootId ?? null) !== (stored.bootId ?? null)) {
        return { ok: false, reason: "it is no longer the process this run started" };
    }
    return { ok: true };
}
