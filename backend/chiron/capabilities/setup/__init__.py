"""Setup loop capability — Chiron inspecting and changing its own configuration."""

from chiron.capabilities.setup.capability import SetupCapability
from chiron.capabilities.setup.tools import SETUP_TOOL_NAMES, SETUP_TOOL_TYPES

__all__ = ["SETUP_TOOL_NAMES", "SETUP_TOOL_TYPES", "SetupCapability"]
