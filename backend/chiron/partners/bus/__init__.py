"""Message bus module for decoupled channel-agent communication."""

from chiron.partners.bus.events import InboundMessage, OutboundMessage
from chiron.partners.bus.queue import MessageBus

__all__ = ["MessageBus", "InboundMessage", "OutboundMessage"]
