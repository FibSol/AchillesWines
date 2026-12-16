"""
Unit tests for the Millesima listing-page extraction (Next.js App Router).

Replaces test_millesima_build_id.py: the /_next/data/{buildId}/ JSON feed and
its buildId cache were removed when the site moved product data into the React
flight payload (2026-12). No network.
"""
import json
import unittest

from achilles_scraper.scrapers.millesima import (
    _bottle_price,
    _extract_products,
    iter_listing_pages,
    parse_product,
)


def _item(label: str, units: int, price) -> dict:
    return {
        "price": price,
        "trackingFacts": {"unitCount": str(units), "formatShortLabel": label},
    }


_PRODUCT = {
    "partnumber": "1593/14",
    "name": "Château Peyrabon 2014",
    "vintage": "2014",
    "appellation": "Haut-Médoc",
    "region": "Bordeaux",
    "url": "/chateau-peyrabon-2014.html",
    "rating": "$undefined",
    "items": [_item("75CL", 12, 215), _item("75CL", 1, 19.7)],
    "criticNotes": [{"critic": "RP", "value": "89"}, {"critic": "JS", "value": "91"}],
}


def _page(products: list) -> str:
    flight = '7f:{"listing":{"products":' + json.dumps(products) + ',"totalCount":1}}'
    return f"<html><script>self.__next_f.push([1,{json.dumps(flight)}])</script></html>"


class ExtractProductsTests(unittest.TestCase):
    def test_extracts_products_from_flight_payload(self):
        self.assertEqual(_extract_products(_page([_PRODUCT]))[0]["partnumber"], "1593/14")

    def test_returns_empty_list_when_no_listing(self):
        self.assertEqual(_extract_products("<html></html>"), [])
        self.assertEqual(_extract_products(_page([])), [])


class BottlePriceTests(unittest.TestCase):
    def test_prefers_single_bottle(self):
        self.assertEqual(_bottle_price(_PRODUCT["items"]), 19.7)

    def test_case_price_is_divided_by_unit_count(self):
        self.assertEqual(_bottle_price([_item("75CL", 6, 120)]), 20.0)

    def test_other_formats_and_missing_prices_are_ignored(self):
        self.assertIsNone(_bottle_price([_item("150CL", 1, 80), _item("75CL", 1, "$undefined")]))


class ParseProductTests(unittest.TestCase):
    def test_parses_card(self):
        card = parse_product(_PRODUCT, "https://www.millesima.fr", "red")
        self.assertEqual(card["name"], "Château Peyrabon 2014")
        self.assertEqual(card["vintage"], 2014)
        self.assertEqual(card["price_eur"], 19.7)
        self.assertEqual(card["appellation"], "Haut-Médoc")
        self.assertEqual(card["color"], "red")
        self.assertEqual(card["note_js"], "91")
        self.assertEqual(card["source_url"], "https://www.millesima.fr/chateau-peyrabon-2014.html")

    def test_champagne_is_sparkling_and_undefined_is_blank(self):
        p = {**_PRODUCT, "region": "Champagne", "appellation": "$undefined"}
        card = parse_product(p, "https://www.millesima.fr", "white")
        self.assertEqual(card["color"], "sparkling")
        self.assertEqual(card["appellation"], "")

    def test_none_without_name_or_bottle_price(self):
        self.assertIsNone(parse_product({**_PRODUCT, "name": ""}, "b", "red"))
        self.assertIsNone(parse_product({**_PRODUCT, "items": []}, "b", "red"))


class IterListingPagesTests(unittest.TestCase):
    def test_walks_every_colour_until_an_empty_page(self):
        from unittest.mock import patch

        class _Resp:
            def __init__(self, text):
                self.text = text

        def get(url):
            return _Resp(_page([_PRODUCT]) if url.endswith("page=1") else _page([]))

        with patch("achilles_scraper.scrapers.millesima._human_pause"):
            pages = list(iter_listing_pages(get, "https://x"))

        self.assertEqual([c for _, c, _ in pages], ["red", "white", "rosé"])
        self.assertEqual(pages[0][0], "https://x/tous-nos-vins.html?facets=couleur:8&page=1")


if __name__ == "__main__":
    unittest.main()
