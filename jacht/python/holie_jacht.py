"""Gedeelde jachtmotor van Holie: zoekertjes ophalen en opvolgen (Platenjacht, Hardwarejacht, later Domus).

Draait op de VPS uit /opt/holie/lib/python (holie-skills `jobs/holie_ai_py.py`, zoals holie_kaart), lokaal uit
holie-tools/jacht/python. Standaardbibliotheek, plus `curl_cffi` als die er is (browserprofiel voor de zoeksites).
Wat hier staat kent geen product: welke zoekertjes passen (vinyl, 128 GB, ...) beslist de jacht die de module gebruikt.

Onderdelen:
- ophalen: `haal` (time-out, budget per run, proxy per host via PROXY/PROXY_HOSTS, weigeringsteller per host),
  `lees_cookies` / `bewaar_cookies` / `haal_met_cookies` (exports in Netscape-formaat in COOKIE_MAP);
- tekst: `norm`, `woorden_erin`, `plat`, `getal`;
- bronnen, elk met een lijst zoekertjes als dict (zie `zoekertje`), zonder productfilter:
  `marktplaats` (ook 2dehands), `kleinanzeigen`, `leboncoin`, `ebay`, `tweakers`, `shopify_producten`;
- afstand: `km` (hemelsbreed), `geocode` (Nominatim, met cache);
- geheugen: `Geheugen` (SQLite: zoekertjes, prijsverloop, toestand, bronstoringen);
- melding: `verstuur_resend`.

Proxy: PROXY=http://127.0.0.1:1080 (tunnel `domus_tunnel` van Home Assistant, thuis-IP) en
PROXY_HOSTS=ebay.de,leboncoin.fr,... ; een host telt ook voor zijn subdomeinen.

Tests: `python -m unittest discover -s jacht/python -p "test_holie_jacht.py"` (geen netwerk).
"""
from __future__ import annotations

import hashlib
import html as _html
import json
import math
import os
import re
import sqlite3
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

try:
    from curl_cffi import requests as _cffi
except ImportError:  # pragma: no cover
    _cffi = None

UA = "HolieJacht/1.0 (+persoonlijke prijswacht)"
TIMEOUT_S = 20
WEIGER_MAX = 2  # na zoveel 403/429 van een host in deze run: niet meer proberen

_deadline: float | None = None
_geweigerd: dict[str, list[int]] = {}
_vrije_hosts: set[str] = set()  # hosts waarvan een 403/429 niet telt (bv. een API die zelf herkanst)


class BudgetOp(Exception):
    """Het wandklok-budget van de run is op; er vertrekt geen aanroep meer."""


class BronFout(Exception):
    """Een bron gaf geen bruikbaar antwoord (status, time-out, controlepagina, gewijzigde structuur)."""


# ── ophalen ──────────────────────────────────────────────────────────────────

def zet_budget(seconden: float | None) -> None:
    global _deadline
    _deadline = None if seconden is None else time.time() + seconden


def reset_weigeringen() -> None:
    _geweigerd.clear()


def weigering_telt_niet(host: str) -> None:
    _vrije_hosts.add(host.lower())


def proxy_voor(url: str) -> str | None:
    proxy = os.environ.get("PROXY", "").strip()
    if not proxy:
        return None
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    for h in os.environ.get("PROXY_HOSTS", "").split(","):
        h = h.strip().lower()
        if h and (host == h or host.endswith("." + h)):
            return proxy
    return None


def _onthoud_weigering(host: str, status: int) -> None:
    if status in (403, 429) and host not in _vrije_hosts:
        _geweigerd.setdefault(host, []).append(status)


def haal(url: str, *, browser: bool = False, cookies: dict | None = None, cookie_uit: dict | None = None,
         koppen: dict | None = None) -> str:
    """GET met time-out; de tekst bij HTTP 200, anders BronFout. `browser=True` bootst Chrome na (curl_cffi)."""
    if _deadline is not None and time.time() > _deadline:
        raise BudgetOp(url)
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if len(_geweigerd.get(host, [])) >= WEIGER_MAX:
        raise BronFout(f"HTTP {_geweigerd[host][-1]} {url} (host weigerde al {WEIGER_MAX} keer deze run, niet opnieuw geprobeerd)")
    proxy = proxy_voor(url)
    try:
        if browser and _cffi is not None:
            r = _cffi.get(url, impersonate="chrome", timeout=TIMEOUT_S, cookies=cookies or None, headers=koppen or None,
                          proxies={"http": proxy, "https": proxy} if proxy else None)
            status, tekst = r.status_code, r.text
            if cookie_uit is not None:
                try:
                    cookie_uit.update({str(k): str(v) for k, v in r.cookies.items()})
                except Exception:
                    pass
        else:
            k = {"User-Agent": UA, "Accept": "application/json, text/html"}
            k.update(koppen or {})
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy} if proxy else {}))
            with opener.open(urllib.request.Request(url, headers=k), timeout=TIMEOUT_S) as r:
                status, tekst = r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        _onthoud_weigering(host, e.code)
        raise BronFout(f"HTTP {e.code} {url}") from e
    except BudgetOp:
        raise
    except Exception as e:  # netwerk, time-out, TLS
        raise BronFout(f"{type(e).__name__}: {str(e)[:120]} {url}") from e
    if status != 200:
        _onthoud_weigering(host, status)
        raise BronFout(f"HTTP {status} {url}")
    return tekst


def lees_cookies(domein: str) -> dict | None:
    """Cookies van één site uit COOKIE_MAP/<domein>_cookies.txt (Netscape-export of een kopie van document.cookie),
    aangevuld met wat de site zelf ververste (<domein>_bijgewerkt.json, als dat nieuwer is). None als er niets is."""
    map_ = os.environ.get("COOKIE_MAP", "").strip()
    pad = os.path.join(map_, f"{domein}_cookies.txt") if map_ else ""
    if not pad or not os.path.isfile(pad):
        return None
    uit: dict[str, str] = {}
    with open(pad, encoding="utf-8", errors="replace") as fh:
        for regel in fh:
            if regel.startswith("#HttpOnly_"):
                regel = regel[len("#HttpOnly_"):]
            elif regel.startswith("#") or not regel.strip():
                continue
            delen = regel.rstrip("\n").split("\t")
            if len(delen) >= 7:
                uit[delen[5]] = delen[6]
            elif "\t" not in regel and "=" in regel:
                for stuk in regel.strip().split(";"):
                    naam, gelijk, waarde = stuk.strip().partition("=")
                    if naam and gelijk:
                        uit[naam] = waarde
    bij = _pad_bijgewerkt(domein)
    try:
        if os.path.getmtime(bij) > os.path.getmtime(pad):
            with open(bij, encoding="utf-8") as fh:
                uit.update({str(k): str(v) for k, v in json.load(fh).items()})
    except (OSError, ValueError):
        pass
    return uit or None


def _pad_bijgewerkt(domein: str) -> str:
    return os.path.join(os.environ.get("COOKIE_MAP", "").strip(), f"{domein}_bijgewerkt.json")


def bewaar_cookies(domein: str, nieuw: dict) -> None:
    if not nieuw or not os.environ.get("COOKIE_MAP", "").strip():
        return
    pad = _pad_bijgewerkt(domein)
    try:
        oud = {}
        if os.path.isfile(pad):
            with open(pad, encoding="utf-8") as fh:
                oud = json.load(fh)
        oud.update(nieuw)
        tmp = pad + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as fh:
            json.dump(oud, fh)
        os.replace(tmp, pad)
    except (OSError, ValueError):
        pass  # niet kunnen bewaren mag de run niet breken


def haal_met_cookies(site: str, domein: str, url: str, *, verplicht: bool = True) -> str:
    """Zoals haal(browser=True), met de cookies van `domein`. Zonder cookiebestand: BronFout als `verplicht`,
    anders gewoon zonder cookies."""
    cookies = lees_cookies(domein)
    if cookies is None and verplicht:
        raise BronFout(f"{site}: geen cookiebestand voor {domein}")
    try:
        ververst: dict = {}
        tekst = haal(url, browser=True, cookies=cookies, cookie_uit=ververst)
        if cookies is not None:
            bewaar_cookies(domein, ververst)
        return tekst
    except BronFout as e:
        if "HTTP 403" in str(e) and cookies is not None:
            raise BronFout(f"{site}: geweigerd, cookies vervallen (opnieuw exporteren uit Brave)") from e
        raise


# ── tekst ────────────────────────────────────────────────────────────────────

def norm(tekst: str) -> str:
    """Kleine letters, zonder accenten en leestekens (de " blijft: 12")."""
    t = re.sub(r"[\u2122\u00ae\u00a9]", " ", tekst or "")  # ™ ® © (NFKD maakt van ™ anders "TM": "ryzentm")
    t = unicodedata.normalize("NFKD", t).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9\"]+", " ", t.lower()).strip()


def woorden_erin(tekst: str, zoekterm: str) -> bool:
    woorden = norm(zoekterm).split()
    aanwezig = norm(tekst).split()
    return bool(woorden) and all(w in aanwezig for w in woorden)


def plat(stuk: str) -> list[str]:
    """Een stuk html als lijst tekstdelen, zonder lege delen."""
    tekst = re.sub(r"<(script|style|svg)\b.*?</\1>", " ", stuk or "", flags=re.S)
    delen = (re.sub(r"\s+", " ", _html.unescape(x)).strip() for x in re.split(r"<[^>]+>", tekst))
    return [d for d in delen if d]


def tekst_uit_html(stuk: str) -> str:
    return " ".join(plat(stuk))


def getal(tekst: str, duits: bool = True) -> float | None:
    """Eerste bedrag in de tekst. `duits`: 1.234,56 (punt = duizendtal); anders 1,234.56."""
    m = re.search(r"\d[\d.,   ]*", tekst or "")
    if not m:
        return None
    g = re.sub(r"[   ]", "", m.group(0)).rstrip(".,")
    g = g.replace(".", "").replace(",", ".") if duits else g.replace(",", "")
    try:
        return round(float(g), 2)
    except ValueError:
        return None


def zoekertje(bron: str, bron_id, titel: str, url: str, *, prijs: float | None = None, prijstype: str = "",
              plaats: str = "", land: str = "", lat: float | None = None, lon: float | None = None,
              beschrijving: str = "", **extra) -> dict:
    """De vorm die elke bron teruggeeft."""
    z = {"bron": bron, "bron_id": str(bron_id), "titel": (titel or "").strip(), "url": url, "prijs": prijs,
         "prijstype": prijstype, "plaats": plaats, "land": land, "lat": lat, "lon": lon,
         "beschrijving": (beschrijving or "").strip()}
    z.update(extra)
    return z


# ── bronnen ──────────────────────────────────────────────────────────────────

RE_NEXT = re.compile(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', re.S)
MARKTPLAATSEN = {"marktplaats": ("https://www.marktplaats.nl", "NL"), "2dehands": ("https://www.2dehands.be", "BE")}


def lees_marktplaats(tekst: str, site: str) -> list[dict]:
    basis, land = MARKTPLAATSEN[site]
    m = RE_NEXT.search(tekst or "")
    if not m:
        raise BronFout(f"{site}: geen __NEXT_DATA__ op de zoekpagina")
    try:
        data = json.loads(m.group(1))
    except json.JSONDecodeError as e:
        raise BronFout(f"{site}: __NEXT_DATA__ is geen JSON") from e
    sr = (data.get("props") or {}).get("pageProps", {}).get("searchRequestAndResponse")
    if not isinstance(sr, dict) or "listings" not in sr:
        raise BronFout(f"{site}: geen listings in __NEXT_DATA__ (pagina gewijzigd?)")
    uit = []
    for raw in sr.get("listings") or []:
        p = raw.get("priceInfo") or {}
        cent = p.get("priceCents") or 0
        loc = raw.get("location") or {}
        vip = raw.get("vipUrl") or ""
        uit.append(zoekertje(
            site, raw.get("itemId") or vip, raw.get("title") or "", vip if vip.startswith("http") else basis + vip,
            prijs=round(cent / 100, 2) if cent else None, prijstype=p.get("priceType") or "",
            plaats=loc.get("cityName") or "", land=(loc.get("countryAbbreviation") or land).upper(),
            lat=loc.get("latitude") or None, lon=loc.get("longitude") or None, beschrijving=raw.get("description") or "",
            datum=raw.get("date") or "", verkoper=(raw.get("sellerInformation") or {}).get("sellerName") or ""))
    return uit


def marktplaats(zoekterm: str, site: str = "marktplaats") -> list[dict]:
    """Marktplaats of 2dehands (zelfde platform): de eerste resultatenpagina, alle rubrieken."""
    basis, _ = MARKTPLAATSEN[site]
    return lees_marktplaats(haal(f"{basis}/q/{urllib.parse.quote_plus(zoekterm)}/", browser=True), site)


_KA_BASIS = "https://www.kleinanzeigen.de"
_RE_KA_KAART = re.compile(r'<article\b([^>]*\bdata-adid="(\d+)"[^>]*)>(.*?)</article>', re.S)
_RE_KA_HREF = re.compile(r'\bdata-href="([^"]*)"')
_RE_KA_TITEL = re.compile(r"<h3\b[^>]*>(.*?)</h3>", re.S)
_RE_KA_BESCHR = re.compile(r'<p class="[^"]*text-onSurfaceSubdued[^"]*">(.*?)</p>', re.S)
_RE_KA_PRIJS = re.compile(r'<p class="(?![^"]*line-through)[^"]*font-strong text-secondary[^"]*">(.*?)</p>', re.S)
_RE_KA_KOP = re.compile(r'<div class="[^"]*text-onSurfaceNonessential[^"]*">\s*<span>(.*?)</span>', re.S)
_RE_KA_DATUM = re.compile(r"^(heute|gestern)\b|^\d{2}\.\d{2}\.\d{4}$", re.I)
_RE_KA_GEEN = re.compile(r"Es wurden (?:leider )?keine|keine Ergebnisse", re.I)


def kleinanzeigen_slug(zoekterm: str) -> str:
    t = zoekterm.lower()
    for a, b in (("ä", "ae"), ("ö", "oe"), ("ü", "ue"), ("ß", "ss")):
        t = t.replace(a, b)
    return "-".join(norm(t).replace('"', " ").split())


def lees_kleinanzeigen(tekst: str) -> list[dict]:
    if "kleinanzeigen" not in (tekst or "")[:4000].lower() or "<title>" not in tekst[:20000]:
        raise BronFout("kleinanzeigen: geen zoekpagina (controlepagina of gewijzigd?)")
    kaarten = _RE_KA_KAART.findall(tekst)
    if not kaarten:
        if _RE_KA_GEEN.search(_html.unescape(tekst)):
            return []
        raise BronFout("kleinanzeigen: geen zoekertjes en geen 'keine Ergebnisse' (structuur gewijzigd?)")
    uit = []
    for tag, ad_id, kaart in kaarten:
        kaart = re.sub(r"<svg\b.*?</svg>", "", kaart, flags=re.S)
        mt, mh = _RE_KA_TITEL.search(kaart), _RE_KA_HREF.search(tag)
        titel, href = (tekst_uit_html(mt.group(1)) if mt else ""), (mh.group(1) if mh else "")
        if not titel or not href.startswith("/s-anzeige/"):
            continue  # reclamekaart
        md, mp = _RE_KA_BESCHR.search(kaart), _RE_KA_PRIJS.search(kaart)
        prijstekst = tekst_uit_html(mp.group(1)) if mp else ""
        plaats = next((x for x in (tekst_uit_html(s) for s in _RE_KA_KOP.findall(kaart)) if x and not _RE_KA_DATUM.match(x)), "")
        uit.append(zoekertje("kleinanzeigen", ad_id, titel, _KA_BASIS + href,
                             prijs=None if re.search(r"verschenken", prijstekst, re.I) else getal(prijstekst, True),
                             prijstype="VB" if re.search(r"\bVB\b", prijstekst) else "", plaats=plaats, land="DE",
                             beschrijving=tekst_uit_html(md.group(1)) if md else ""))
    return uit


def kleinanzeigen(zoekterm: str, rubriek: str = "") -> list[dict]:
    """Kleinanzeigen.de, enkel aanbod. `rubriek` is de categoriecode zonder 'c' (bv. '228' = PCs), leeg = alles."""
    slug = kleinanzeigen_slug(zoekterm)
    if not slug:
        raise BronFout("kleinanzeigen: lege zoekterm")
    url = f"{_KA_BASIS}/s-anzeige:angebote/{slug}/k0" + (f"c{rubriek}" if rubriek else "")
    return lees_kleinanzeigen(haal(url, browser=True))


_LBC_BASIS = "https://www.leboncoin.fr"


def lees_leboncoin(tekst: str) -> list[dict]:
    m = RE_NEXT.search(tekst or "")
    if not m:
        controle = "captcha-delivery" in (tekst or "") or "datadome" in (tekst or "")[:5000].lower()
        raise BronFout("leboncoin: " + ("controlepagina (DataDome), thuis-IP of browsercookies nodig" if controle
                                        else "geen __NEXT_DATA__ (pagina gewijzigd?)"))
    zd = (json.loads(m.group(1)).get("props") or {}).get("pageProps", {}).get("searchData")
    if not isinstance(zd, dict) or not isinstance(zd.get("total"), int):
        raise BronFout("leboncoin: geen searchData in __NEXT_DATA__ (pagina gewijzigd?)")
    uit = []
    for adv in zd.get("ads") or []:
        if not isinstance(adv, dict) or not adv.get("list_id"):
            continue
        loc = adv.get("location") or {}
        cent = adv.get("price_cents")
        if cent is None and isinstance(adv.get("price"), list) and adv["price"]:
            cent = adv["price"][0] * 100
        url = adv.get("url") or ""
        uit.append(zoekertje("leboncoin", adv["list_id"], adv.get("subject") or "",
                             url if url.startswith("http") else _LBC_BASIS + url,
                             prijs=round(cent / 100, 2) if cent else None,
                             plaats=f"{loc.get('city') or ''} {loc.get('zipcode') or ''}".strip(), land="FR",
                             lat=loc.get("lat"), lon=loc.get("lng"), beschrijving=adv.get("body") or ""))
    return uit


def leboncoin(zoekterm: str, rubriek: str = "") -> list[dict]:
    """Leboncoin.fr (achter DataDome: via het thuis-IP). `rubriek` bv. '15' (informatique), leeg = alles."""
    url = f"{_LBC_BASIS}/recherche?text={urllib.parse.quote_plus(zoekterm)}" + (f"&category={rubriek}" if rubriek else "")
    return lees_leboncoin(haal_met_cookies("leboncoin", "www.leboncoin.fr", url, verplicht=False))


_RE_EBAY_KAART = re.compile(r'<li[^>]*class="?s-card[^>]*data-listingid="?(\d+)[^>]*>(.*?)</li>', re.S)
_EBAY_RUIS = {"Shop on eBay", "Neues Angebot", "Nieuwe aanbieding", "Wird in neuem Fenster oder Tab geöffnet",
              "Wordt geopend in een nieuw venster of tabblad", "Gesponsert", "Gesponsord", "Anzeige", "NIEUWE AANBIEDING"}
EBAY_LAND = {"www.ebay.de": "DE", "www.ebay.nl": "NL", "www.benl.ebay.be": "BE", "www.befr.ebay.be": "BE",
             "www.ebay.fr": "FR"}


def lees_ebay(tekst: str, domein: str) -> list[dict]:
    if "Pardon our interruption" in (tekst or "")[:3000] or "srp-" not in (tekst or ""):
        raise BronFout(f"{domein}: controlepagina in plaats van resultaten (cookies vervallen?)")
    uit = []
    for item_id, kaart in _RE_EBAY_KAART.findall(tekst):
        delen = plat(kaart)
        if not delen or delen[0] == "Shop on eBay":
            continue
        titel = next((d for d in delen if d not in _EBAY_RUIS), "")
        prijs_deel = next((d for d in delen if re.match(r"(EUR|€)\s*\d|\d[\d.,]*\s*(EUR|€)", d)), "")
        verzending = next((d for d in delen if re.search(r"Lieferung|Versand|verzend|Verzending|livraison", d, re.I)), "")
        herkomst = next((d for d in delen if re.match(r"(aus|uit|de|from) [A-Z]", d)), "")
        bieden = any(re.search(r"\b(Gebote?|biedingen?|bod|enchères?)\b", d, re.I) for d in delen)
        uit.append(zoekertje(domein, item_id, titel, f"https://{domein}/itm/{item_id}",
                             prijs=getal(prijs_deel, True), prijstype="veiling" if bieden else "",
                             plaats=", ".join(x for x in (herkomst, verzending) if x),
                             land=EBAY_LAND.get(domein, "")))
    return uit


def ebay(zoekterm: str, domein: str = "www.ebay.de", rubriek: str = "", *, enkel_europa: bool = True) -> list[dict]:
    """Een eBay-zoekpagina. eBay weigert zonder browsercookies (403): cookies in COOKIE_MAP/<domein>_cookies.txt."""
    q = {"_nkw": zoekterm}
    if rubriek:
        q["_sacat"] = rubriek
    if enkel_europa:
        q["LH_PrefLoc"] = "3"  # Europa
    url = f"https://{domein}/sch/i.html?{urllib.parse.urlencode(q)}"
    return lees_ebay(haal_met_cookies(domein, domein, url, verplicht=False), domein)


_RE_TW_RIJ = re.compile(r"<tr>\s*<td class=\"pwimage[^\"]*\">(.*?)</tr>", re.S)
_RE_TW_TITEL = re.compile(r'<p class="title[^"]*">\s*<a href="(https://tweakers\.net/aanbod/(\d+)/[^"]*)"[^>]*>(.*?)</a>', re.S)
_RE_TW_LEAD = re.compile(r'<p class="lead">(.*?)</p>', re.S)
_RE_TW_STAD = re.compile(r'<td class="location city">\s*<p class="ellipsis">(.*?)</p>(?:<p class="subtitle">(.*?)</p>)?', re.S)
_RE_TW_PRIJS = re.compile(r'<td class="vaprice">(.*?)</td>', re.S)


def lees_tweakers(tekst: str) -> list[dict]:
    """De advertenties van een zoekpagina van Tweakers Vraag & Aanbod. Zonder de toestemmingscookie (`authId` van
    de DPG-privacypoort) toont Tweakers de poort: BronFout."""
    if "Privacy Gate" in (tekst or "")[:9000]:
        raise BronFout("tweakers: privacypoort van DPG, cookie authId vervallen (opnieuw exporteren uit Brave)")
    if 'class="listing valisting' not in tekst:
        if "Geen advertenties gevonden" in tekst or "geen resultaten" in tekst.lower():
            return []
        raise BronFout("tweakers: geen advertentielijst op de pagina (structuur gewijzigd?)")
    uit = []
    for rij in _RE_TW_RIJ.findall(tekst):
        mt = _RE_TW_TITEL.search(rij)
        if not mt:
            continue
        ml, ms, mp = _RE_TW_LEAD.search(rij), _RE_TW_STAD.search(rij), _RE_TW_PRIJS.search(rij)
        lead = tekst_uit_html(ml.group(1)) if ml else ""
        prijstekst = tekst_uit_html(mp.group(1)) if mp else ""
        prijs = getal(prijstekst, True)
        km_tekst = tekst_uit_html(ms.group(2)) if ms and ms.group(2) else ""
        uit.append(zoekertje("tweakers", mt.group(2), tekst_uit_html(mt.group(3)), mt.group(1), prijs=prijs,
                             prijstype="" if prijs is not None else prijstekst,
                             plaats=tekst_uit_html(ms.group(1)) if ms else "", land="NL/BE",
                             beschrijving=re.sub(r"^\d{1,2} \w+ - ", "", lead),
                             km_tweakers=getal(km_tekst, True) if km_tekst else None))
    return uit


def tweakers(zoekterm: str) -> list[dict]:
    """Tweakers Vraag & Aanbod (NL en BE). Vraagt de cookie `authId` uit COOKIE_MAP/tweakers.net_cookies.txt."""
    url = f"https://tweakers.net/aanbod/zoeken/?keyword={urllib.parse.quote_plus(zoekterm)}"
    return lees_tweakers(haal_met_cookies("tweakers", "tweakers.net", url))


def shopify_producten(winkel: str) -> list[dict]:
    """Alle producten van een Shopify-winkel (products.json, publiek): [{handle, titel, varianten:[{titel, prijs,
    beschikbaar}]}]. Voor een referentieprijs (bv. de.gmktec.com)."""
    uit = []
    for pagina in range(1, 6):
        tekst = haal(f"https://{winkel}/products.json?limit=250&page={pagina}", browser=True)
        try:
            producten = json.loads(tekst).get("products") or []
        except (ValueError, AttributeError) as e:
            raise BronFout(f"{winkel}: products.json is geen JSON") from e
        for p in producten:
            uit.append({"handle": p.get("handle") or "", "titel": p.get("title") or "",
                        "url": f"https://{winkel}/products/{p.get('handle') or ''}",
                        "varianten": [{"titel": v.get("title") or "", "prijs": getal(str(v.get("price") or ""), False),
                                       "beschikbaar": bool(v.get("available"))} for v in p.get("variants") or []]})
        if len(producten) < 250:
            break
    return uit


# ── afstand ──────────────────────────────────────────────────────────────────

def km(lat1, lon1, lat2, lon2) -> float | None:
    """Hemelsbrede afstand in km, of None als een coördinaat ontbreekt."""
    if None in (lat1, lon1, lat2, lon2):
        return None
    p1, p2 = math.radians(float(lat1)), math.radians(float(lat2))
    dp, dl = p2 - p1, math.radians(float(lon2) - float(lon1))
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(6371 * 2 * math.asin(math.sqrt(a)), 1)


def geocode(plaats: str, land: str = "", cache: dict | None = None) -> tuple[float, float] | None:
    """(lat, lon) van een plaatsnaam via Nominatim (OpenStreetMap), of None. Eén aanroep per seconde; `cache`
    (bv. Geheugen.geocache) voorkomt dat dezelfde plaats opnieuw gevraagd wordt."""
    sleutel = f"{norm(plaats)}|{land.upper()}"
    if not norm(plaats):
        return None
    # land mag een lijst zijn: "nl,be" (Tweakers zegt niet in welk land de plaats ligt)
    if cache is not None and sleutel in cache:
        return cache[sleutel]
    q = {"q": plaats, "format": "json", "limit": "1"}
    if land:
        q["countrycodes"] = land.lower()
    time.sleep(1.1)
    try:
        data = json.loads(haal("https://nominatim.openstreetmap.org/search?" + urllib.parse.urlencode(q)))
        uit = (float(data[0]["lat"]), float(data[0]["lon"])) if data else None
    except (BronFout, ValueError, KeyError, IndexError):
        return None  # niet in de cache: volgende run opnieuw
    if cache is not None:
        cache[sleutel] = uit
    return uit


# ── geheugen ─────────────────────────────────────────────────────────────────

_SCHEMA = """
CREATE TABLE IF NOT EXISTS zoekertje (
  bron TEXT, bron_id TEXT, titel TEXT, url TEXT, prijs REAL, prijstype TEXT, plaats TEXT, land TEXT,
  lat REAL, lon REAL, data TEXT, eerst_gezien TEXT, laatst_gezien TEXT, gemeld_prijs REAL, gemeld_op TEXT,
  PRIMARY KEY (bron, bron_id));
CREATE TABLE IF NOT EXISTS prijs (bron TEXT, bron_id TEXT, op TEXT, prijs REAL);
CREATE TABLE IF NOT EXISTS toestand (sleutel TEXT PRIMARY KEY, waarde TEXT, op TEXT);
CREATE TABLE IF NOT EXISTS geocode (sleutel TEXT PRIMARY KEY, lat REAL, lon REAL);
"""


class _GeoCache(dict):
    def __init__(self, con):
        super().__init__()
        self.con = con
        for s, la, lo in con.execute("SELECT sleutel, lat, lon FROM geocode"):
            dict.__setitem__(self, s, None if la is None else (la, lo))

    def __setitem__(self, s, v):
        dict.__setitem__(self, s, v)
        self.con.execute("INSERT OR REPLACE INTO geocode VALUES (?,?,?)", (s, v[0] if v else None, v[1] if v else None))
        self.con.commit()


class Geheugen:
    """SQLite-geheugen van een jacht: welke zoekertjes al gezien en gemeld zijn, het prijsverloop, en toestand
    (vrije sleutels als JSON, bv. bronstoringen of de laatste run per bron)."""

    def __init__(self, pad: str):
        os.makedirs(os.path.dirname(os.path.abspath(pad)), exist_ok=True)
        self.con = sqlite3.connect(pad)
        self.con.executescript(_SCHEMA)
        self.geocache = _GeoCache(self.con)

    def sluit(self) -> None:
        self.con.close()

    def zie(self, z: dict, nu: str) -> dict | None:
        """Bewaart een zoekertje; geeft de vorige rij (dict) of None als het nieuw is. Een prijswijziging komt in
        de tabel prijs."""
        cur = self.con.execute("SELECT * FROM zoekertje WHERE bron=? AND bron_id=?", (z["bron"], z["bron_id"]))
        rij = cur.fetchone()
        vorige = dict(zip([c[0] for c in cur.description], rij)) if rij else None
        data = json.dumps({k: v for k, v in z.items() if k not in ("bron", "bron_id")}, ensure_ascii=False)
        if vorige is None:
            self.con.execute("INSERT INTO zoekertje VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
                             (z["bron"], z["bron_id"], z["titel"], z["url"], z.get("prijs"), z.get("prijstype"),
                              z.get("plaats"), z.get("land"), z.get("lat"), z.get("lon"), data, nu, nu))
            self.con.execute("INSERT INTO prijs VALUES (?,?,?,?)", (z["bron"], z["bron_id"], nu, z.get("prijs")))
        else:
            self.con.execute("UPDATE zoekertje SET titel=?, url=?, prijs=?, prijstype=?, plaats=?, land=?, lat=?, lon=?,"
                             " data=?, laatst_gezien=? WHERE bron=? AND bron_id=?",
                             (z["titel"], z["url"], z.get("prijs"), z.get("prijstype"), z.get("plaats"), z.get("land"),
                              z.get("lat"), z.get("lon"), data, nu, z["bron"], z["bron_id"]))
            if vorige.get("prijs") != z.get("prijs"):
                self.con.execute("INSERT INTO prijs VALUES (?,?,?,?)", (z["bron"], z["bron_id"], nu, z.get("prijs")))
        self.con.commit()
        return vorige

    def gemeld(self, z: dict, nu: str) -> None:
        self.con.execute("UPDATE zoekertje SET gemeld_prijs=?, gemeld_op=? WHERE bron=? AND bron_id=?",
                         (z.get("prijs") if z.get("prijs") is not None else -1, nu, z["bron"], z["bron_id"]))
        self.con.commit()

    def melding_vorige(self, z: dict) -> tuple[float | None, str | None]:
        """(gemelde prijs, gemeld op); prijs -1 = gemeld zonder prijs; (None, None) = nooit gemeld."""
        r = self.con.execute("SELECT gemeld_prijs, gemeld_op FROM zoekertje WHERE bron=? AND bron_id=?",
                             (z["bron"], z["bron_id"])).fetchone()
        return (r[0], r[1]) if r else (None, None)

    def prijsverloop(self, bron: str, bron_id: str) -> list[tuple[str, float | None]]:
        return list(self.con.execute("SELECT op, prijs FROM prijs WHERE bron=? AND bron_id=? ORDER BY op", (bron, bron_id)))

    def lees(self, sleutel: str, standaard=None):
        r = self.con.execute("SELECT waarde FROM toestand WHERE sleutel=?", (sleutel,)).fetchone()
        return json.loads(r[0]) if r else standaard

    def zet(self, sleutel: str, waarde, nu: str) -> None:
        self.con.execute("INSERT OR REPLACE INTO toestand VALUES (?,?,?)", (sleutel, json.dumps(waarde, ensure_ascii=False), nu))
        self.con.commit()

    def bron_uitkomst(self, bron: str, fout: str | None, nu: str, kapot_na: int = 3) -> str | None:
        """Houdt per bron de reeks mislukte runs bij. Geeft één keer een meldtekst als de bron `kapot_na` runs na
        elkaar faalt, en één keer als ze daarna weer werkt."""
        st = self.lees("bronstoring", {})
        r = st.get(bron, {"reeks": 0, "gemeld": False})
        melding = None
        if fout:
            r["reeks"] += 1
            r["fout"] = fout[:300]
            if r["reeks"] >= kapot_na and not r["gemeld"]:
                r["gemeld"] = True
                melding = f"{bron} faalt al {r['reeks']} runs na elkaar: {r['fout']}"
        else:
            if r.get("gemeld"):
                melding = f"{bron} werkt weer"
            r = {"reeks": 0, "gemeld": False}
        st[bron] = r
        self.zet("bronstoring", st, nu)
        return melding


# ── melding ──────────────────────────────────────────────────────────────────

def verstuur_resend(onderwerp: str, plat_tekst: str, html_body: str, naar: list[str], *,
                    afzender: str = "Holie <no-reply@holie.be>", sleutel_voorvoegsel: str = "jacht") -> None:
    """Mail via de Resend-API (RESEND_API_KEY). Dezelfde mail (onderwerp, ontvangers, tekst) vertrekt maar één keer
    (Idempotency-Key). Gooit RuntimeError als het niet lukt; de sleutel komt nooit in een fout."""
    sleutel = os.environ.get("RESEND_API_KEY", "").strip()
    if not (sleutel and naar):
        raise RuntimeError("mailinstellingen onvolledig: RESEND_API_KEY en een ontvanger zijn nodig")
    body = {"from": afzender, "to": naar, "subject": onderwerp, "html": html_body, "text": plat_tekst}
    idem = hashlib.sha256(json.dumps([onderwerp, naar, plat_tekst]).encode()).hexdigest()[:40]
    verzoek = urllib.request.Request(
        "https://api.resend.com/emails", data=json.dumps(body).encode(), method="POST",
        headers={"Authorization": f"Bearer {sleutel}", "Content-Type": "application/json",
                 "Idempotency-Key": f"{sleutel_voorvoegsel}-{idem}", "User-Agent": "holie-jacht"})
    try:
        with urllib.request.urlopen(verzoek, timeout=30) as r:
            if not 200 <= r.status < 300:
                raise RuntimeError(f"Resend: HTTP {r.status}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Resend: HTTP {e.code} {e.read()[:300].decode('utf-8', 'replace')}") from e
