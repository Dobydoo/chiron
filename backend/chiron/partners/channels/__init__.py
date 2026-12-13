"""Chat channels module with plugin architecture."""

from chiron.partners.channels.base import BaseChannel
from chiron.partners.channels.manager import ChannelManager

__all__ = ["BaseChannel", "ChannelManager"]
