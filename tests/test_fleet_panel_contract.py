"""Static source contracts complementing the executable TypeScript and DOM tests.

Reads the integrated renderer modules directly from src/renderer relative to the
repository root with zero machine-specific paths.
"""

from pathlib import Path
import re

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
RENDERER_DIR = REPO_ROOT / "src" / "renderer"


@pytest.fixture(scope="module")
def model_source():
    return (RENDERER_DIR / "orreryTrainingFleetModel.ts").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def panel_source():
    return (RENDERER_DIR / "OrreryTrainingFleetPanel.tsx").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def selector_source():
    return (RENDERER_DIR / "orreryPanelSelectors.ts").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def main_source():
    return (RENDERER_DIR / "main.ts").read_text(encoding="utf-8")


def test_requested_model_exports_are_public(model_source):
    for symbol in ("EXPERT_IDS", "deriveOrreryTrainingFleet", "formatGpuTemperature", "formatEta"):
        assert re.search(rf"export\s+(?:const|function)\s+{symbol}\b", model_source), symbol


def test_pure_model_has_no_dom_network_timer_or_execution_dependencies(model_source):
    assert not re.search(r"\b(?:document|window|fetch|WebSocket|XMLHttpRequest|setInterval|setTimeout)\b", model_source)
    assert not re.search(r"(?:from\s*|import\s*)['\"](?:node:|react|three|torch|@tauri-apps)", model_source)


def test_panel_exposes_creation_update_and_observatory_adapter_entry_points(panel_source):
    for symbol in ("OrreryTrainingFleetPanel", "renderOrreryTrainingFleetPanel", "createOrreryTrainingFleetPanel"):
        assert re.search(rf"export\s+(?:function|const)\s+{symbol}\b", panel_source), symbol


def test_panel_consumes_model_instead_of_reimplementing_arithmetic(panel_source):
    assert re.search(r'from\s+["\']\./orreryTrainingFleetModel["\']', panel_source)
    assert re.search(r"\bderiveOrreryTrainingFleet\s*\(", panel_source)
    assert re.search(r"\bformatEta\s*\(", panel_source)


def test_telemetry_text_uses_safe_dom_insertion(panel_source, selector_source):
    assert re.search(r"\.textContent\s*=", panel_source)
    for src in (panel_source, selector_source):
        assert not re.search(r"\b(?:innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|eval)\b", src)


def test_progress_has_native_semantics_and_a_label(panel_source):
    assert re.search(r'(?:createElement|element|el|h)\s*\(\s*["\']progress["\']', panel_source)
    assert "aria-label" in panel_source or "aria-labelledby" in panel_source
    assert "progressPercent" in panel_source


def test_panel_displays_semantic_table_headers(panel_source):
    assert re.search(r'(?:createElement|element|el|h)\s*\(\s*["\']table["\']', panel_source)
    assert re.search(r'(?:createElement|element|el|h)\s*\(\s*["\']th["\']', panel_source)
    assert "scope" in panel_source


def test_panel_displays_coverage_and_temperature_without_starting_work(panel_source):
    assert "knownExpertCount" in panel_source
    assert "temperature" in panel_source
    assert "replaceChildren" in panel_source
    assert not re.search(r"\b(?:fetch|WebSocket|XMLHttpRequest|Worker|WebGLRenderingContext|GPUDevice)\s*\(", panel_source)
    assert not re.search(r"from\s*['\"](?:node:child_process|@tauri-apps|three)", panel_source)


def test_selector_seam_and_main_panel_registry_are_wired(selector_source, main_source):
    for symbol in (
        "REGISTERED_PANEL_IDS",
        "selectThreeTierResidencyInputs",
        "selectOrreryTrainingFleetSnapshot",
        "createObservatoryThreeTierResidencyPanel",
        "createObservatoryTrainingFleetPanel",
        "createRegisteredPanels",
    ):
        assert re.search(rf"export\s+(?:const|function)\s+{symbol}\b", selector_source), symbol
    assert "createRegisteredPanels()" in main_source
