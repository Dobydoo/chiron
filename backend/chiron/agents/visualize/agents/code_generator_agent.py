"""Code generation stage: produce SVG or Chart.js code from the analysis."""

from __future__ import annotations

import json

from chiron.agents.base_agent import BaseAgent
from chiron.core.trace import build_trace_metadata, new_call_id

from ..models import VisualizationAnalysis
from ..utils import extract_code_block


class CodeGeneratorAgent(BaseAgent):
    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        api_version: str | None = None,
        language: str = "zh",
    ) -> None:
        super().__init__(
            module_name="visualize",
            agent_name="code_generator_agent",
            api_key=api_key,
            base_url=base_url,
            api_version=api_version,
            language=language,
        )

    async def process(
        self,
        *,
        user_input: str,
        history_context: str,
        analysis: VisualizationAnalysis,
    ) -> str:


        system_parts = (
            self.get_prompt("system_base"),
            self.get_prompt("rules_general"),
            self.get_prompt(f"rules_{analysis.render_type}"),
        )
        system_prompt = "\n\n".join(part.strip() for part in system_parts if part and part.strip())
        user_template = self.get_prompt("user_template")
        if not system_prompt or not user_template:
            raise ValueError("CodeGeneratorAgent prompts are not configured.")

        user_prompt = user_template.format(
            user_input=user_input.strip(),
            history_context=history_context.strip() or "(none)",
            render_type=analysis.render_type,
            analysis_json=json.dumps(analysis.model_dump(), ensure_ascii=False, indent=2),
        )


        response = await self.call_llm(
            user_prompt=user_prompt,
            system_prompt=system_prompt,
            stage="generating",
            trace_meta=build_trace_metadata(
                call_id=new_call_id("viz-codegen"),
                phase="generating",
                label="Code generation",
                call_kind="viz_code_generation",
                trace_role="generate",
                trace_kind="llm_output",
            ),
        )

        if analysis.render_type == "svg":
            lang_hint = "svg"
        elif analysis.render_type in ("mermaid", "mindmap"):
            lang_hint = "mermaid"
        elif analysis.render_type == "html":
            lang_hint = "html"
        else:
            lang_hint = "javascript"

        extracted = extract_code_block(response, lang_hint) or extract_code_block(response)


        if analysis.render_type == "html" and not extracted:
            stripped = (response or "").strip()
            lowered = stripped.lower()
            if lowered.startswith("<!doctype") or lowered.startswith("<html"):
                return stripped


        if extracted:
            if analysis.render_type == "svg":
                lower = extracted.lower()
                start = lower.find("<svg")
                end = lower.rfind("</svg>")
                if start != -1 and end != -1 and end > start:
                    extracted = extracted[start : end + len("</svg>")]
            elif analysis.render_type == "html":
                lower = extracted.lower()
                start = lower.find("<!doctype")
                if start == -1:
                    start = lower.find("<html")
                end = lower.rfind("</html>")
                if start != -1 and end != -1 and end > start:
                    extracted = extracted[start : end + len("</html>")]

        return extracted
