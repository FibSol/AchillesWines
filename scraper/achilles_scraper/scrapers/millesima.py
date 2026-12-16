"""
Millesima.fr scraper — retail price ingestion from the catalogue listing pages.

Millesima runs on the Next.js App Router: product data is embedded in the
React flight payload of /tous-nos-vins.html (the old /_next/data/{buildId}/
JSON feed no longer exists). Each page returns 43 products; total catalogue
~11 000, walked once per colour facet.
"""
import hashlib
import json
import logging
import random
import re
import time
import uuid
import sqlite3
from datetime import datetime
from typing import Optional

try:
    import httpx
    from selectolax.parser import HTMLParser
    HAS_DEPS = True
except ImportError:
    HAS_DEPS = False

from .base import BaseScraper, ScrapeResult
from ..identity import normalize_producer, normalize_cuvee, compute_wine_key, norm_text
from ..dlq import write_dlq, insert_staging_candidate
from ..critic_ratings import parse_critic_score, upsert_critic_rating

_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36"
)

SOURCE_KEY = 2  # millesima in dim_source

_BASE = "https://www.millesima.fr"
_CATALOGUE_SLUG = "tous-nos-vins.html"

_logger = logging.getLogger(__name__)


# Listing pages are filtered by the "couleur" facet so every product comes with
# a colour (the product records themselves carry none). Facet ids are the same
# on millesima.fr and millesima.be. "Rouge et Blanc" mixed cases are ignored.
_COLOR_FACETS = (("8", "red"), ("5", "white"), ("2", "rosé"))

_FLIGHT_RE = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')


def _human_pause(low: float, high: float) -> None:
    """Sleep a random duration so requests are not evenly spaced."""
    time.sleep(random.uniform(low, high))


def _extract_products(html: str) -> list[dict]:
    """Return the product list embedded in a Millesima listing page.

    The site runs on the Next.js App Router: page data is no longer in
    __NEXT_DATA__ / _next/data but in the React flight payload, emitted as
    ``self.__next_f.push([1, "<json-escaped string>"])`` script calls. The
    listing state holds a ``"products":[…]`` JSON array.
    """
    flight = "".join(json.loads(chunk) for chunk in _FLIGHT_RE.findall(html))
    m = re.search(r'"products":\[', flight)
    if not m:
        return []
    try:
        products, _ = json.JSONDecoder().raw_decode(flight, m.end() - 1)
    except json.JSONDecodeError:
        return []
    return [p for p in products if isinstance(p, dict)]


def iter_listing_pages(get, base: str):
    """Yield (url, color, products) for every catalogue page of every colour.

    ``get`` is a callable(url) → Response that raises on HTTP errors.
    """
    for facet_id, color in _COLOR_FACETS:
        page = 1
        while True:
            url = f"{base}/{_CATALOGUE_SLUG}?facets=couleur:{facet_id}&page={page}"
            products = _extract_products(get(url).text)
            if not products:
                break
            yield url, color, products
            page += 1
            _human_pause(1.5, 4.5)


def _extract_vintage(text: str) -> Optional[int]:
    m = re.search(r"\b(199\d|20[0-3]\d)\b", text or "")
    return int(m.group(1)) if m else None


def _bottle_price(items: list) -> Optional[float]:
    """Price in EUR of one 75 cl bottle, or None if the product has no 75 cl item.

    Prefers the single-bottle item; otherwise the per-bottle price of a 75 cl
    case. Other formats (magnum, half…) are ignored — the wine_key has no format.
    """
    best: Optional[float] = None
    for item in items or []:
        facts = item.get("trackingFacts") or {}
        if (facts.get("formatShortLabel") or "").upper() != "75CL":
            continue
        price = item.get("price")
        if not isinstance(price, (int, float)) or price <= 0:
            continue
        try:
            units = int(facts.get("unitCount") or 1)
        except ValueError:
            continue
        if units == 1:
            return float(price)
        if best is None and units > 1:
            best = round(price / units, 2)
    return best


def parse_product(p: dict, base: str, color: str) -> Optional[dict]:
    """
    Convert a Millesima listing product dict to a normalised card dict.
    Returns None if essential fields are missing.
    """
    raw_name = p.get("name")
    raw_name = raw_name.strip() if isinstance(raw_name, str) else ""
    if not raw_name:
        return None

    price_eur = _bottle_price(p.get("items"))
    if price_eur is None:
        return None

    def _text(key: str) -> str:
        # Absent values are serialised as the literal string "$undefined".
        v = p.get(key)
        return v.strip() if isinstance(v, str) and not v.startswith("$") else ""

    vintage = _extract_vintage(_text("vintage")) or _extract_vintage(raw_name)
    region = _text("region")
    if region.lower() == "champagne":
        color = "sparkling"

    # Republished James Suckling score.
    note_js = ""
    for note in p.get("criticNotes") or []:
        if isinstance(note, dict) and note.get("critic") == "JS":
            note_js = str(note.get("value") or "").strip()

    url_path = _text("url")
    return {
        "name": raw_name,
        "vintage": vintage,
        "price_eur": price_eur,
        "source_url": f"{base}{url_path}" if url_path else base,
        "appellation": _text("appellation"),
        "region": region,
        "color": color,
        "note_js": note_js,
        "card_hash": hashlib.sha256(
            json.dumps([p.get("partnumber"), price_eur], sort_keys=True).encode()
        ).hexdigest(),
    }


def _find_appellation_key(conn: sqlite3.Connection, appellation_norm: str) -> Optional[int]:
    """Return appellation_key for a normalised appellation name, or None if not found."""
    if not appellation_norm:
        return None
    row = conn.execute(
        "SELECT appellation_key FROM dim_appellation WHERE appellation_norm = ?",
        (appellation_norm,),
    ).fetchone()
    return row[0] if row else None


def _ensure_appellation(
    conn: sqlite3.Connection,
    appellation_name: str,
    appellation_norm: str,
    region: str,
) -> Optional[int]:
    """
    Return appellation_key, creating the row if it doesn't exist.
    Uses level='regional' and country_code='FR' for scraper-created rows.
    """
    existing = _find_appellation_key(conn, appellation_norm)
    if existing:
        return existing
    if not appellation_name or not region:
        return None
    try:
        cur = conn.execute(
            """INSERT OR IGNORE INTO dim_appellation
               (country_code, region, appellation_name, appellation_norm, level)
               VALUES ('FR', ?, ?, ?, 'regional')""",
            (region, appellation_name, appellation_norm),
        )
        conn.commit()
        if cur.lastrowid:
            return cur.lastrowid
        # Race: someone else inserted — fetch it
        return _find_appellation_key(conn, appellation_norm)
    except Exception:
        return None


def _ensure_wine(
    conn: sqlite3.Connection,
    wine_key: str,
    producer_norm: str,
    cuvee_name: str,
    cuvee_norm: str,
    appellation_name: str,
    appellation_norm: str,
    region: str,
    vintage: Optional[int],
    color: str,
) -> bool:
    """
    Ensure dim_wine row exists. Returns True on success, False if required FK
    (producer or appellation) cannot be resolved.
    """
    # Fast path: already exists
    if conn.execute("SELECT 1 FROM dim_wine WHERE wine_key = ?", (wine_key,)).fetchone():
        return True

    producer_row = conn.execute(
        "SELECT producer_key FROM dim_producer WHERE producer_norm = ? AND country_code = 'FR'",
        (producer_norm,),
    ).fetchone()
    if not producer_row:
        return False

    appellation_key = _ensure_appellation(conn, appellation_name, appellation_norm, region)
    if appellation_key is None:
        return False

    is_nv = 1 if vintage is None else 0
    try:
        conn.execute(
            """INSERT OR IGNORE INTO dim_wine
               (wine_key, producer_key, appellation_key, cuvee_name, cuvee_norm,
                color, vintage, is_non_vintage, bottle_ml, canonical_name)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 750, ?)""",
            (
                wine_key,
                producer_row[0],
                appellation_key,
                cuvee_name,
                cuvee_norm,
                color,
                vintage,
                is_nv,
                cuvee_name,
            ),
        )
        conn.commit()
        return True
    except Exception:
        return False


def _appellation_from_title(conn: sqlite3.Connection, title: str) -> tuple[str, str]:
    """Match the longest known French appellation in the wine title.
    Falls back to ('Vin de France', 'vin de france') when nothing matches."""
    title_up = title.upper()
    rows = conn.execute(
        "SELECT appellation_name, appellation_norm FROM dim_appellation"
        " WHERE country_code = 'FR' ORDER BY length(appellation_name) DESC"
    ).fetchall()
    for name, norm in rows:
        if name.upper() in title_up:
            return name, norm
    return "Vin de France", "vin de france"


def _ensure_producer(conn: sqlite3.Connection, producer_norm: str, producer_name: str) -> bool:
    """
    Look up producer by producer_norm. If missing, insert as pending_review.
    Returns True if producer exists (active or pending), False on DB error.
    """
    row = conn.execute(
        "SELECT producer_key FROM dim_producer WHERE producer_norm = ? AND country_code = 'FR'",
        (producer_norm,)
    ).fetchone()
    if row:
        return True
    try:
        conn.execute(
            """INSERT OR IGNORE INTO dim_producer
               (producer_name, producer_norm, country_code, allowed_appellations, aliases, status)
               VALUES (?, ?, 'FR', '[]', '[]', 'pending_review')""",
            (producer_name, producer_norm)
        )
        conn.commit()
        return True
    except Exception:
        return False


class MillesimaScraper(BaseScraper):
    source_code = "millesima"

    def __init__(self, conn: sqlite3.Connection):
        self.conn = conn
        # Optional: injected by JobRunner so logs/<batch_id>.log lines up with this run.
        self.batch_id: Optional[str] = None

    def run(self, limit: Optional[int] = None) -> ScrapeResult:
        if not HAS_DEPS:
            return ScrapeResult(error="Missing dependencies: httpx or selectolax not installed")

        batch_id = self.batch_id or f"millesima-{datetime.utcnow().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}"
        result = ScrapeResult(batch_id=batch_id)

        headers = {
            "User-Agent": _USER_AGENT,
            "Accept": "application/json, text/html, */*",
            "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
        }

        total_fetched = 0
        ratings_upserted = 0

        with httpx.Client(headers=headers, timeout=30, follow_redirects=True) as client:
            # Wrap client.get so all HTTP calls go through the retry wrapper.
            def _get(url: str):
                resp = self._fetch(lambda: client.get(url))
                resp.raise_for_status()
                return resp

            pages = iter_listing_pages(_get, _BASE)
            while True:
                try:
                    url, color, products_raw = next(pages)
                except StopIteration:
                    break  # end of catalogue
                except Exception as e:
                    result.error = f"HTTP error while paging the catalogue: {e}"
                    write_dlq(self.conn, SOURCE_KEY, batch_id, "auth_error", str(e), {})
                    result.rows_dlq += 1
                    break

                page_hash = hashlib.sha256(
                    json.dumps(products_raw, sort_keys=True).encode()
                ).hexdigest()

                # Content-hash check: skip page if unchanged
                cached = self.conn.execute(
                    "SELECT last_hash FROM ops_content_hashes WHERE url = ?", (url,)
                ).fetchone()
                if cached and cached["last_hash"] == page_hash:
                    result.rows_skipped_unchanged += len(products_raw)
                    if limit is not None and total_fetched + len(products_raw) >= limit:
                        break
                    continue

                self.conn.execute(
                    """INSERT OR REPLACE INTO ops_content_hashes
                       (url, source_key, last_hash, last_fetched_at, last_changed_at, fetch_count)
                       VALUES (?, ?, ?, ?, ?,
                         COALESCE((SELECT fetch_count + 1 FROM ops_content_hashes WHERE url = ?), 1))""",
                    (url, SOURCE_KEY, page_hash, int(time.time()), int(time.time()), url),
                )
                self.conn.commit()

                for raw_product in products_raw:
                    if limit is not None and total_fetched >= limit:
                        break

                    if raw_product.get("items") and _bottle_price(raw_product["items"]) is None:
                        result.rows_skipped_unchanged += 1  # no 75 cl format on offer
                        continue

                    card = parse_product(raw_product, _BASE, color)
                    if card is None:
                        write_dlq(
                            self.conn, SOURCE_KEY, batch_id,
                            "parse_error", "Missing name or price",
                            {"partnumber": raw_product.get("partnumber")},
                        )
                        result.rows_dlq += 1
                        continue

                    total_fetched += 1
                    result.rows_fetched += 1

                    raw_name = card["name"]
                    price_eur = card["price_eur"]
                    vintage = card["vintage"]
                    source_url = card["source_url"]
                    appellation = card["appellation"]
                    region = card["region"]
                    color = card["color"]
                    card_hash = card["card_hash"]

                    # Fall back to title-search when the API returns no appellation
                    if not appellation:
                        appellation, _ = _appellation_from_title(self.conn, raw_name)
                        if not region:
                            region = appellation
                    producer_norm = normalize_producer(raw_name)
                    appellation_norm = norm_text(appellation) if appellation else ""
                    cuvee_norm = normalize_cuvee(raw_name, strip_words=[producer_norm, appellation_norm])

                    if not producer_norm:
                        write_dlq(
                            self.conn, SOURCE_KEY, batch_id,
                            "parse_error", f"Empty producer_norm for: {raw_name!r}",
                            {"raw_name": raw_name, "url": source_url},
                        )
                        result.rows_dlq += 1
                        continue
                    # cuvee_norm can be empty for single-estate wines (e.g. "Château Pétrus 2010"
                    # where the château itself IS the wine — no separate cuvée name).

                    wine_key = compute_wine_key(producer_norm, cuvee_norm, vintage, appellation_norm)
                    _ensure_producer(self.conn, producer_norm, raw_name)

                    if not _ensure_wine(
                        self.conn, wine_key, producer_norm, raw_name,
                        cuvee_norm, appellation, appellation_norm, region, vintage, color,
                    ):
                        write_dlq(
                            self.conn, SOURCE_KEY, batch_id,
                            "unresolved_dim", "Could not resolve producer or appellation for dim_wine",
                            {"raw_name": raw_name, "appellation": appellation, "wine_key": wine_key},
                        )
                        result.rows_dlq += 1
                        continue

                    # Capture the republished James Suckling score (note_js),
                    # which the catalogue JSON carries but we previously discarded.
                    js_score = parse_critic_score(card.get("note_js", ""))
                    if js_score is not None:
                        try:
                            if upsert_critic_rating(
                                self.conn, wine_key=wine_key, source_key=SOURCE_KEY,
                                critic_code="JS", score=js_score,
                                source_url=source_url, batch_id=batch_id,
                            ):
                                ratings_upserted += 1
                                self.conn.commit()
                        except Exception as e:
                            write_dlq(
                                self.conn, SOURCE_KEY, batch_id,
                                "validation_error", f"JS rating upsert failed: {e}",
                                {"wine_key": wine_key, "note_js": card.get("note_js")},
                            )

                    try:
                        inserted = insert_staging_candidate(
                            self.conn,
                            wine_key=wine_key, source_key=SOURCE_KEY, retailer="millesima",
                            recorded_at=int(time.time()), amount_local=price_eur,
                            amount_eur=price_eur, source_url=source_url,
                            content_hash=card_hash, batch_id=batch_id,
                        )
                        if inserted:
                            result.rows_inserted += 1
                        else:
                            result.rows_skipped_unchanged += 1
                    except Exception as e:
                        write_dlq(
                            self.conn, SOURCE_KEY, batch_id,
                            "validation_error", str(e),
                            {"wine_key": wine_key, "price_eur": price_eur, "url": source_url},
                        )
                        result.rows_dlq += 1

                if limit is not None and total_fetched >= limit:
                    break


        if ratings_upserted:
            _logger.info("millesima: upserted %d James Suckling ratings", ratings_upserted)
        return result
