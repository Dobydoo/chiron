from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys


def test_api_import_keeps_optional_heavy_dependencies_cold() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    probe = """
import json
import sys

import chiron.api.main  # noqa: F401

heavy_roots = {
    "anthropic",
    "docx",
    "fitz",
    "graphrag",
    "llama_index",
    "matplotlib",
    "networkx",
    "numpy",
    "openpyxl",
    "pandas",
    "pptx",
    "pypdf",
}
loaded = sorted(name for name in heavy_roots if name in sys.modules)
heavy_internal = {
    "chiron.agents.chat.agentic_pipeline",
    "chiron.agents.question.coordinator",
    "chiron.book.agents.page_planner",
    "chiron.book.engine",
    "chiron.co_writer.edit_agent",
    "chiron.services.embedding.client",
}
loaded_internal = sorted(name for name in heavy_internal if name in sys.modules)
print(json.dumps({"third_party": loaded, "internal": loaded_internal}))
"""

    result = subprocess.run(
        [sys.executable, "-c", probe],
        cwd=repo_root,
        capture_output=True,
        check=True,
        text=True,
    )

    assert json.loads(result.stdout) == {"third_party": [], "internal": []}
