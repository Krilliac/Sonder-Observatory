"""Independent JSON contract checks for the preload plan and optional link sample.

The Python validators need only the standard library. Pytest also runs the
actual TypeScript model and Vitest suite when their local tools are available.
"""

import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
RENDERER_DIR = REPO_ROOT / "src" / "renderer"
GIB = 1 << 30
SAFE = (1 << 53) - 1
STAGES = {"main": "Main RTX 5070 Ti", "node1": "Node1 RX 9060 XT"}


def _require(condition, field):
    if not condition:
        raise ValueError(f"Invalid {field}")


def _integer(obj, key, minimum=0):
    value = obj.get(key)
    _require(type(value) in (int, float) and minimum <= value <= SAFE and int(value) == value, key)
    return int(value)


def validate_plan(plan):
    """Validate the used fields of results[i].plan, including cache and split arithmetic."""
    _require(isinstance(plan, dict), "plan")
    _require(plan.get("quant") in ("BF16", "Q8_0", "Q6_K", "Q5_K_M", "Q4_K_M"), "quant")
    _require(plan.get("size_source") in ("adapter", "roadmap"), "size_source")
    n = _integer(plan, "experts", 1)
    size = _integer(plan, "expert_bytes", 1)
    _require(_integer(plan, "library_bytes", 1) == n * size, "library_bytes")

    cursor = 0
    hot = cached = n
    spill = vram_total = ram_total = 0
    for key, device in STAGES.items():
        stage = plan.get(key)
        _require(isinstance(stage, dict) and stage.get("device") == device, key)
        _require(_integer(stage, "start_layer") == cursor, "start_layer")
        end = cursor + _integer(stage, "layers", 1)
        shard = _integer(stage, "shard_bytes", 1)
        _require(shard == size * end // 20 - size * cursor // 20, "shard_bytes")
        cursor = end
        vram = _integer(stage, "vram_gib", 1) * GIB
        ram = _integer(stage, "ram_gib", 1) * GIB
        vram_total += vram
        ram_total += ram
        _require(max(vram_total, ram_total) <= SAFE, "cache budget")
        _require(_integer(stage, "vram_slots") == vram // shard, "vram_slots")
        _require(_integer(stage, "ram_slots") == ram // shard, "ram_slots")
        v = _integer(stage, "vram_count")
        r = _integer(stage, "ram_count")
        d = _integer(stage, "nvme_count")
        _require(v == min(n, vram // shard), "vram_count")
        _require(r == min(n - v, ram // shard), "ram_count")
        _require(v + r + d == n, "shard count")
        hot = min(hot, v)
        cached = min(cached, v + r)
        spill += d * shard
    _require(cursor == 20, "layer coverage")
    _require(_integer(plan, "hot") == hot, "hot")
    _require(_integer(plan, "warm") == cached - hot, "warm")
    _require(_integer(plan, "cold") == n - cached, "cold")
    _require(_integer(plan, "overflow_bytes") == spill, "overflow_bytes")


def validate_link(link):
    """Return the display state at the cursor. Missing evidence is permitted."""
    if link is None:
        return "unknown"
    _require(isinstance(link, dict) and link.get("peer") == "10.77.0.2", "peer")
    _require(link.get("state") in ("up", "degraded", "down"), "state")
    _require(type(link.get("synthetic")) is bool, "synthetic")
    age = _integer(link, "age_ms")
    limit = _integer(link, "max_age_ms", 1)
    _require("rtt_ms" in link, "rtt_ms")
    rtt = link["rtt_ms"]
    _require(rtt is None or (type(rtt) in (int, float) and 0 <= rtt <= sys.float_info.max), "rtt_ms")
    return "stale" if age > limit else link["state"]


def _plan():
    # Synthetic 128x1B Q6_K, automatic 8/12 cut, from the planner's JSON.
    return {
        "experts": 128, "quant": "Q6_K", "size_source": "roadmap", "expert_bytes": 569083167,
        "hot": 44, "warm": 84, "cold": 0, "library_bytes": 72842645376, "overflow_bytes": 0,
        "main": {
            "device": "Main RTX 5070 Ti", "start_layer": 0, "layers": 8, "shard_bytes": 227633266,
            "vram_gib": 12, "ram_gib": 16, "vram_slots": 56, "ram_slots": 75,
            "vram_count": 56, "ram_count": 72, "nvme_count": 0,
        },
        "node1": {
            "device": "Node1 RX 9060 XT", "start_layer": 8, "layers": 12, "shard_bytes": 341449901,
            "vram_gib": 14, "ram_gib": 38, "vram_slots": 44, "ram_slots": 119,
            "vram_count": 44, "ram_count": 84, "nvme_count": 0,
        },
    }


LINK = {"peer": "10.77.0.2", "state": "up", "rtt_ms": 0, "age_ms": 5, "max_age_ms": 5, "synthetic": True}
BAD_PLANS = [
    ("experts", True), ("experts", "128"), ("experts", SAFE + 1), ("expert_bytes", -1),
    ("quant", "unknown"), ("size_source", "measured"), ("library_bytes", 128), ("overflow_bytes", 1),
    ("hot", 100), ("warm", 83), ("cold", 1), ("main", None), ("node1.device", "Main RTX 5070 Ti"),
    ("main.layers", 0), ("main.start_layer", 1), ("node1.start_layer", 7), ("node1.start_layer", 9),
    ("node1.layers", 11), ("main.shard_bytes", 227633267), ("main.vram_gib", 0),
    ("node1.ram_gib", 1.25), ("main.vram_slots", 55), ("node1.ram_slots", 0),
    ("main.vram_count", 57), ("node1.ram_count", 83), ("main.nvme_count", 1),
]
BAD_LINKS = [
    {"peer": "10.77.0.1"}, {"state": "online"}, {"max_age_ms": 0}, {"age_ms": -1},
    {"rtt_ms": -1}, {"rtt_ms": "0"}, {"synthetic": 1},
]


def _changed(path, value):
    plan = _plan()
    parent, _, field = path.rpartition(".")
    (plan[parent] if parent else plan)[field] = value
    return plan


@pytest.mark.parametrize(("path", "value"), BAD_PLANS)
def test_rejects_inconsistent_plan(path, value):
    with pytest.raises(ValueError):
        validate_plan(_changed(path, value))


@pytest.mark.parametrize("patch", BAD_LINKS + [{"rtt_ms": math.nan}, {"rtt_ms": math.inf}])
def test_rejects_invalid_link(patch):
    with pytest.raises(ValueError):
        validate_link(LINK | patch)


def test_preload_and_link_are_independent():
    validate_plan(_plan())
    assert validate_link(None) == "unknown"
    assert validate_link(LINK) == "up"
    assert validate_link(LINK | {"age_ms": 6}) == "stale"
    assert validate_link(LINK | {"state": "down", "rtt_ms": None}) == "down"
    assert validate_link(LINK | {"state": "degraded"}) == "degraded"


def _node(*args, cwd=RENDERER_DIR, stdin=None):
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required for the TypeScript integration checks")
    run = subprocess.run(
        [node, *args], cwd=cwd, env={**os.environ, "CUDA_VISIBLE_DEVICES": "-1", "NO_COLOR": "1"},
        input=stdin, capture_output=True, text=True, encoding="utf-8", timeout=60, check=False,
    )
    assert run.returncode == 0, run.stdout + run.stderr
    return run.stdout


def test_typescript_matches_python_contract():
    plans = [_plan()]
    # Accept an additional real planner --json document without depending on its location.
    if filename := os.environ.get("RESIDENCY_PLANNER_JSON"):
        rows = json.loads(Path(filename).read_text(encoding="utf-8"))["results"]
        assert rows
        plans.extend(row["plan"] for row in rows)
    for plan in plans:
        validate_plan(plan)
    bad = [_changed(*case) for case in BAD_PLANS]
    links = [None, LINK, LINK | {"age_ms": 6}, LINK | {"state": "down"}, LINK | {"state": "degraded"}]
    data = {"plans": plans + bad, "links": links + [LINK | patch for patch in BAD_LINKS]}
    result = json.loads(_node("--experimental-strip-types", "--input-type=module", "-e", """
        import { readFileSync } from 'node:fs';
        import { threeTierResidencyModel, layerLinkHealth } from './threeTierResidencyModel.ts';
        const { plans, links } = JSON.parse(readFileSync(0, 'utf8'));
        console.log(JSON.stringify({
            models: plans.map(p => threeTierResidencyModel(p)),
            states: links.map(l => layerLinkHealth(l).state),
        }));
    """, stdin=json.dumps(data, allow_nan=False)))
    assert result["states"] == [validate_link(link) for link in links] + ["invalid"] * len(BAD_LINKS)
    assert len(result["models"]) == len(plans) + len(bad)
    for model, plan in zip(result["models"][:len(plans)], plans, strict=True):
        assert model["state"] == "ready"
        assert [t["experts"] for t in model["tiers"]] == [plan[k] for k in ("hot", "warm", "cold")]
        assert sum(t["bytes"] for t in model["tiers"]) == plan["library_bytes"]
        assert model["tiers"][2]["bytes"] == plan["overflow_bytes"]
    assert all(m["state"] in ("invalid", "invalid-split") for m in result["models"][len(plans):])


def test_vitest_suite():
    cli = Path(os.environ.get("VITEST_CLI", REPO_ROOT / "node_modules/vitest/vitest.mjs"))
    if "VITEST_CLI" not in os.environ and not cli.is_file():
        pytest.skip("Set VITEST_CLI to a local vitest.mjs to run the renderer suite")
    vitest_dir = cli.resolve().parent
    script = """
        import { join } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const vitestDir = process.env.VITEST_PKG_DIR;
        const { startVitest } = await import(pathToFileURL(join(vitestDir, 'dist', 'node.js')).href);
        const ctx = await startVitest('test', ['threeTierResidencyModel.test.ts'], {
            run: true, config: false, maxWorkers: 1, pool: 'threads', environment: 'node', cache: false,
        }, {
            resolve: { alias: { vitest: join(vitestDir, 'dist', 'index.js') } },
        });
        const failed = ctx.state.getFiles().some((f) => f.result?.state === 'fail');
        await ctx.close();
        if (failed) process.exit(1);
    """
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required for the TypeScript integration checks")
    run = subprocess.run(
        [node, "--input-type=module", "-e", script],
        cwd=RENDERER_DIR,
        env={**os.environ, "CUDA_VISIBLE_DEVICES": "-1", "NO_COLOR": "1", "VITEST_PKG_DIR": str(vitest_dir)},
        capture_output=True, text=True, encoding="utf-8", timeout=60, check=False,
    )
    assert run.returncode == 0, run.stdout + run.stderr
