"""
Regression test for the iDealwine JWT renewal hook.

The API token lives 300 s; catalogue runs died with 401 around page 30
(2026-12). The hook must log in again on a 401, replay the request, and keep
using the new token afterwards. No network — httpx.MockTransport only.
"""
import unittest
from unittest.mock import patch

import httpx

from achilles_scraper.auth import Credentials
from achilles_scraper.scrapers.idealwine import _jwt_refresh_auth


class JwtRefreshAuthTests(unittest.TestCase):
    def _run(self, login_status: int = 200):
        calls: list[tuple[str, str]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append((request.url.path, request.headers.get("Authorization", "")))
            if request.url.path.endswith("/authentication-token"):
                return httpx.Response(login_status, json={"token": "fresh"})
            if request.headers.get("Authorization") == "Bearer fresh":
                return httpx.Response(200, json={"ok": True})
            return httpx.Response(401, json={"message": "Expired JWT Token"})

        creds = Credentials(username="u", password="p")
        with patch("achilles_scraper.auth.get_credentials", return_value=creds):
            with httpx.Client(
                transport=httpx.MockTransport(handler),
                headers={"Authorization": "Bearer stale"},
            ) as client:
                client.auth = _jwt_refresh_auth()
                first = client.get("https://www.idealwine.com/api/v2/shop/products?page=30")
                second = client.get("https://www.idealwine.com/api/v2/shop/products?page=31")
        return first, second, calls

    def test_renews_token_on_401_and_reuses_it(self):
        first, second, calls = self._run()
        self.assertEqual(first.status_code, 200)
        self.assertEqual(second.status_code, 200)
        # stale request, login, replay — then page 31 goes straight through.
        self.assertEqual(len(calls), 4)
        self.assertEqual(calls[3][1], "Bearer fresh")

    def test_gives_up_when_login_fails(self):
        first, _second, _calls = self._run(login_status=401)
        self.assertEqual(first.status_code, 401)


if __name__ == "__main__":
    unittest.main()
