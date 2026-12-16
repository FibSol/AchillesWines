"""
Unit tests for the ventealapropriete Algolia-key extraction.

Regression for the 2026-12 breakage: the site moved the session dict inside
__NUXT_DATA__ (it was hard-coded at index 12) and exposes it as JSON at
/api/_auth/session. No real network — httpx.MockTransport only.
"""
import json
import unittest

import httpx

from achilles_scraper.scrapers.ventealapropriete import (
    _get_algolia_key,
    _is_standard_bottle,
)

_KEY = "k" * 64


def _client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True)


def _nuxt_page(payload: list) -> str:
    return (
        '<html><body><script type="application/json" id="__NUXT_DATA__">'
        f"{json.dumps(payload)}</script></body></html>"
    )


class GetAlgoliaKeyTests(unittest.TestCase):
    def test_reads_key_from_session_endpoint(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/_auth/session":
                return httpx.Response(200, json={"user": {}, "algoliaKey": _KEY})
            return httpx.Response(500)

        with _client(handler) as client:
            self.assertEqual(_get_algolia_key(client), _KEY)

    def test_falls_back_to_nuxt_payload_at_any_index(self):
        # Session dict deliberately NOT at index 12; /compte answers 404 with
        # the payload embedded, as the live site does.
        payload = ["pad"] * 40 + [{"user": 1, "algoliaKey": 41}, _KEY]

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/_auth/session":
                return httpx.Response(204)
            return httpx.Response(404, text=_nuxt_page(payload))

        with _client(handler) as client:
            self.assertEqual(_get_algolia_key(client), _KEY)

    def test_returns_none_when_not_logged_in(self):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/api/_auth/session":
                return httpx.Response(200, json={})
            return httpx.Response(200, text=_nuxt_page(["pad", {"user": 0}]))

        with _client(handler) as client:
            self.assertIsNone(_get_algolia_key(client))


class StandardBottleTests(unittest.TestCase):
    def test_formats(self):
        self.assertTrue(_is_standard_bottle("France - Bordeaux - Rouge - 2022 - 75 cl"))
        self.assertTrue(_is_standard_bottle("Rouge - 2025"))  # no format stated
        self.assertFalse(_is_standard_bottle("France - Provence - Rouge - 2022 - 150 cl"))
        self.assertFalse(_is_standard_bottle("France - Bordeaux - Blanc - 2016 - 37,5 cl"))


if __name__ == "__main__":
    unittest.main()
