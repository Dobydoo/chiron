"""
Serper Google SERP Provider

API: https://serper.dev
Endpoint: https://google.serper.dev/{mode}

Features:
- Real-time Google search results (1-2 seconds)
- Modes: search, scholar
- Knowledge graph extraction
- People Also Ask extraction
- Related searches
- Very cheap: $1/1000 queries at scale
"""

from datetime import datetime
import json
from typing import Any

import requests

from ..base import BaseSearchProvider
from ..types import Citation, SearchResult, WebSearchResponse
from . import register_provider


class SerperAPIError(Exception):
    """Serper API error"""

    pass


@register_provider("serper")
class SerperProvider(BaseSearchProvider):
    """Serper Google SERP provider"""

    description = "Google SERP results"
    BASE_URL = "https://google.serper.dev"

    def search(
        self,
        query: str,
        mode: str = "search",
        num: int = 10,
        max_results: int | None = None,
        gl: str = "us",
        hl: str = "en",
        page: int = 1,
        autocorrect: bool = True,
        timeout: int = 30,
        **kwargs: Any,
    ) -> WebSearchResponse:
        """
        Perform Google SERP search using Serper API.

        Args:
            query: Search query.
            mode: Search mode - "search" or "scholar".
            num: Number of results (default 10, max 100).
            max_results: Result cap from the resolved search config; when set it
                wins over ``num``, which is Serper's own name for the same knob.
            gl: Country code (default "us").
            hl: Language code (default "en").
            page: Page number for pagination.
            autocorrect: Enable autocorrect (default True).
            timeout: Request timeout in seconds.
            **kwargs: Additional options.

        Returns:
            WebSearchResponse: Standardized search response.
        """
        if max_results is not None:
            num = max(1, int(max_results))
        self.logger.debug(f"Calling Serper API mode={mode}, num={num}")
        headers = {
            "X-API-KEY": self.api_key,
            "Content-Type": "application/json",
        }

        payload: dict[str, Any] = {
            "q": query,
            "num": num,
            "gl": gl,
            "hl": hl,
            "page": page,
            "autocorrect": autocorrect,
        }

        url = f"{self.BASE_URL}/{mode}"
        request_kwargs: dict[str, Any] = {"headers": headers, "json": payload}
        if self.proxy:
            request_kwargs["proxies"] = {"http": self.proxy, "https": self.proxy}
        response = requests.post(url, timeout=timeout, **request_kwargs)

        if response.status_code != 200:
            try:
                error_data = response.json()
            except (json.JSONDecodeError, ValueError):
                error_data = {"message": response.text}
            self.logger.error(f"Serper API error: {response.status_code} - {error_data}")
            raise SerperAPIError(
                f"Serper API error: {response.status_code} - "
                f"{error_data.get('message', response.text)}"
            )

        data = response.json()
        self.logger.debug(f"Serper returned {len(data.get('organic', []))} results")


        citations: list[Citation] = []
        search_results: list[SearchResult] = []


        results_key = "organic"

        for i, result in enumerate(data.get(results_key, []), 1):

            title = result.get("title", "")
            url_val = result.get("link", result.get("url", ""))
            snippet = result.get("snippet", result.get("description", ""))
            date = result.get("date", "")


            sitelinks = []
            if result.get("sitelinks"):
                for sl in result["sitelinks"]:
                    sitelinks.append({"title": sl.get("title", ""), "link": sl.get("link", "")})


            attributes: dict[str, Any] = result.get("attributes", {})


            if mode == "scholar":

                if result.get("publicationInfo"):
                    attributes["publicationInfo"] = result["publicationInfo"]

                if result.get("citedBy") is not None:
                    attributes["citedBy"] = result["citedBy"]

                if result.get("pdfUrl"):
                    attributes["pdfUrl"] = result["pdfUrl"]

                if result.get("year") is not None:
                    attributes["year"] = result["year"]

                if result.get("id"):
                    attributes["paperId"] = result["id"]

            sr = SearchResult(
                title=title,
                url=url_val,
                snippet=snippet,
                date=date,
                source=result.get("source", ""),
                sitelinks=sitelinks,
                attributes=attributes,
            )
            search_results.append(sr)

            citations.append(
                Citation(
                    id=i,
                    reference=f"[{i}]",
                    url=url_val,
                    title=title,
                    snippet=snippet,
                    date=date,
                    source=result.get("source", ""),
                )
            )


        metadata: dict[str, Any] = {
            "finish_reason": "stop",
            "mode": mode,
            "searchParameters": data.get("searchParameters", {}),
        }


        if data.get("knowledgeGraph"):
            metadata["knowledgeGraph"] = data["knowledgeGraph"]


        if data.get("answerBox"):
            metadata["answerBox"] = data["answerBox"]


        if data.get("peopleAlsoAsk"):
            metadata["peopleAlsoAsk"] = data["peopleAlsoAsk"]


        if data.get("relatedSearches"):
            metadata["relatedSearches"] = data["relatedSearches"]


        answer = ""
        if data.get("answerBox"):
            ab = data["answerBox"]
            answer = ab.get("answer", ab.get("snippet", ""))
        elif data.get("knowledgeGraph"):
            kg = data["knowledgeGraph"]
            answer = kg.get("description", "")

        return WebSearchResponse(
            query=query,
            answer=answer,
            provider="serper_scholar" if mode == "scholar" else "serper",
            timestamp=datetime.now().isoformat(),
            model=f"serper-{mode}",
            citations=citations,
            search_results=search_results,
            usage={},
            metadata=metadata,
        )
