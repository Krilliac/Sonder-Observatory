import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The header of .github/dependabot.yml promises that each ecosystem's group
// only carries minor/patch updates and that major versions arrive as their own
// PRs. auto-merge.yml classes a grouped PR by its largest update, so a group
// without `update-types: [minor, patch]` lets one major bump hold every
// minor/patch update in that PR back from auto-merge.
const text = readFileSync(fileURLToPath(new URL("../.github/dependabot.yml", import.meta.url)), "utf8");

interface Group {
    ecosystem: string;
    name: string;
    body: string[];
}

function groupsOf(source: string): Group[] {
    const groups: Group[] = [];
    let ecosystem = "";
    let inGroups = false;
    let current: Group | null = null;
    for (const raw of source.split(/\r?\n/)) {
        const line = raw.replace(/\s+#.*$/, "");
        if (line.trim() === "" || line.trim().startsWith("#")) {
            continue;
        }
        const indent = line.length - line.trimStart().length;
        const eco = /^\s*-\s*package-ecosystem:\s*(\S+)/.exec(line);
        if (eco) {
            ecosystem = eco[1]!;
            inGroups = false;
            current = null;
            continue;
        }
        if (indent === 4) {
            inGroups = line.trim() === "groups:";
            current = null;
            continue;
        }
        if (!inGroups) {
            continue;
        }
        if (indent === 6) {
            current = { ecosystem, name: line.trim().replace(/:$/, ""), body: [] };
            groups.push(current);
        } else if (indent > 6 && current) {
            current.body.push(line.trim());
        }
    }
    return groups;
}

describe("dependabot grouping", () => {
    it("restricts every group to minor/patch so majors come as their own PRs", () => {
        const groups = groupsOf(text);
        expect(groups.map((g) => g.ecosystem).sort()).toEqual(["cargo", "github-actions", "npm"]);
        const unrestricted = groups
            .filter((g) => !g.body.some((l) => /^update-types:\s*\[\s*minor\s*,\s*patch\s*\]$/.test(l)))
            .map((g) => `${g.ecosystem}/${g.name}`);
        expect(unrestricted).toEqual([]);
    });
});
