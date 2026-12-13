"""
Web Search Tool - Simple entry point for agents

This module provides a simple interface to the web search service.
All search logic is implemented in chiron/services/search/.

Usage:
    from chiron.tools.web_search import web_search

    # Simple usage
    result = web_search("What is AI?")

    # With provider
    result = web_search("What is AI?", provider="tavily")

Configuration:
    Search profiles live in data/user/settings/model_catalog.json.

Available Providers:
    Defined once in ``SEARCH_PROVIDERS``
    (``chiron/services/config/provider_runtime.py``); call
    ``get_providers_info()`` for the live list with its credential requirements.
"""


from chiron.services.search import (
    PROVIDER_TEMPLATES,
    SEARCH_API_KEY_ENV,
    AnswerConsolidator,
    BaseSearchProvider,
    Citation,
    SearchProvider,
    SearchResult,
    WebSearchResponse,
    get_available_providers,
    get_current_config,
    get_default_provider,
    get_provider,
    get_providers_info,
    list_providers,
    web_search,
)

__all__ = [

    "web_search",
    "get_current_config",

    "get_provider",
    "list_providers",
    "get_available_providers",
    "get_default_provider",
    "get_providers_info",

    "WebSearchResponse",
    "Citation",
    "SearchResult",

    "AnswerConsolidator",
    "PROVIDER_TEMPLATES",

    "BaseSearchProvider",
    "SearchProvider",
    "SEARCH_API_KEY_ENV",
]
