"""Pluggable document-parsing engines.

Each engine implements the :class:`~chiron.services.parsing.base.Parser`
contract and is selected by name through :mod:`chiron.services.parsing.engines.factory`.
Third-party imports are lazy so an engine whose dependency is absent simply
reports ``is_available() is False`` instead of breaking import.
"""
