"""Reasoning-effort vocabulary shared by core validation and the service layer."""


VALID_REASONING_EFFORTS: tuple[str, ...] = (
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)


def normalize_reasoning_effort(value: object) -> str | None:
    """Trim and lowercase an override; blank (or ``None``) means "no override"."""
    if value is None:
        return None
    normalized = str(value).strip().lower()
    return normalized or None


__all__ = [
    "VALID_REASONING_EFFORTS",
    "normalize_reasoning_effort",
]
