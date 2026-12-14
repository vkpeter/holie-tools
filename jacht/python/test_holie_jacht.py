"""Tests voor holie_jacht, zonder netwerk."""
import json
import os
import tempfile
import unittest

import holie_jacht as hj


def _next(data: dict) -> str:
    return f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(data)}</script></html>'


class Tekst(unittest.TestCase):
    def test_norm_en_woorden(self):
        self.assertEqual(hj.norm("GMKtec EVO-X2 Ryzen™ AI Max+"), "gmktec evo x2 ryzen ai max")
        self.assertTrue(hj.woorden_erin("GMKtec EVO-X2 128GB", "evo x2"))
        self.assertFalse(hj.woorden_erin("GMKtec EVO-X1", "evo x2"))

    def test_getal(self):
        self.assertEqual(hj.getal("2.999,00 € VB", True), 2999.0)
        self.assertEqual(hj.getal("EUR 1.234,50", True), 1234.5)
        self.assertEqual(hj.getal("3449.99", False), 3449.99)
        self.assertIsNone(hj.getal("VB", True))

    def test_km(self):
        self.assertAlmostEqual(hj.km(51.163, 4.604, 51.2194, 4.4025), 15.4, delta=1.5)
        self.assertIsNone(hj.km(51.1, 4.6, None, 4.4))


class Bronnen(unittest.TestCase):
    def test_marktplaats(self):
        data = {"props": {"pageProps": {"searchRequestAndResponse": {"listings": [
            {"itemId": "m1", "title": "GMKtec EVO-X2 128GB", "vipUrl": "/v/a/m1",
             "priceInfo": {"priceCents": 250000, "priceType": "FIXED"},
             "location": {"cityName": "Breda", "countryAbbreviation": "NL", "latitude": 51.59, "longitude": 4.78},
             "description": "zo goed als nieuw"},
            {"itemId": "m2", "title": "Bieden", "vipUrl": "https://x/m2", "priceInfo": {"priceType": "FAST_BID"},
             "location": {"latitude": 0, "longitude": 0}}]}}}}
        a, b = hj.lees_marktplaats(_next(data), "marktplaats")
        self.assertEqual((a["prijs"], a["land"], a["url"]), (2500.0, "NL", "https://www.marktplaats.nl/v/a/m1"))
        self.assertIsNone(b["prijs"])
        self.assertIsNone(b["lat"])  # 0 = onbekend

    def test_marktplaats_gewijzigd(self):
        with self.assertRaises(hj.BronFout):
            hj.lees_marktplaats("<html></html>", "2dehands")

    def test_leboncoin(self):
        data = {"props": {"pageProps": {"searchData": {"total": 1, "ads": [
            {"list_id": 7, "subject": "Bosgame M5 128 Go", "url": "/ad/7", "price": [2100],
             "location": {"city": "Lille", "zipcode": "59000", "lat": 50.63, "lng": 3.06}}]}}}}
        z = hj.lees_leboncoin(_next(data))[0]
        self.assertEqual((z["prijs"], z["plaats"], z["lon"]), (2100.0, "Lille 59000", 3.06))
        with self.assertRaises(hj.BronFout):
            hj.lees_leboncoin("<html>captcha-delivery</html>")

    def test_kleinanzeigen(self):
        tekst = ('<html><title>kleinanzeigen</title><article class="aditem" data-adid="42" '
                 'data-href="/s-anzeige/evo/42-228-1"><div class="text-onSurfaceNonessential"> <span>10115 Mitte</span>'
                 '</div><h3><a>GMKtec EVO-X2 128GB</a></h3><p class="text-onSurfaceSubdued">Top</p>'
                 '<p class="font-strong text-secondary">2.400 € VB</p></article></html>')
        z = hj.lees_kleinanzeigen(tekst)[0]
        self.assertEqual((z["bron_id"], z["prijs"], z["prijstype"], z["plaats"]), ("42", 2400.0, "VB", "10115 Mitte"))

    def test_tweakers(self):
        tekst = ('<table class="listing valisting useVisitedState"><tr>\n<td class="pwimage large"><a></a></td><td>'
                 '<p class="title ellipsis"><a href="https://tweakers.net/aanbod/4266776/evo-x2.html" title="x">GMKtec '
                 'EVO-X2 128GB</a></p><p class="lead"><span class="date">29 nov</span> - Zo goed als nieuw</p></td>'
                 '<td class="location city"><p class="ellipsis">Brasschaat</p><p class="subtitle">38 km</p></td>'
                 '<td class="vaprice"><p><a href="x">€ 2.650,-</a></p></td></tr></table>')
        z = hj.lees_tweakers(tekst)[0]
        self.assertEqual((z["bron_id"], z["prijs"], z["plaats"], z["km_tweakers"], z["beschrijving"]),
                         ("4266776", 2650.0, "Brasschaat", 38.0, "Zo goed als nieuw"))
        with self.assertRaises(hj.BronFout):
            hj.lees_tweakers("<html><title>DPG Media Privacy Gate</title></html>")

    def test_proxy_voor(self):
        os.environ.update(PROXY="http://127.0.0.1:1080", PROXY_HOSTS="ebay.de,leboncoin.fr")
        try:
            self.assertEqual(hj.proxy_voor("https://www.ebay.de/sch"), "http://127.0.0.1:1080")
            self.assertIsNone(hj.proxy_voor("https://www.marktplaats.nl/q/x/"))
        finally:
            del os.environ["PROXY"], os.environ["PROXY_HOSTS"]


class GeheugenTest(unittest.TestCase):
    def test_zie_melding_en_storing(self):
        with tempfile.TemporaryDirectory() as d:
            g = hj.Geheugen(os.path.join(d, "x.db"))
            z = hj.zoekertje("marktplaats", "1", "EVO-X2", "u", prijs=2500.0)
            self.assertIsNone(g.zie(z, "t1"))
            self.assertEqual(g.melding_vorige(z), (None, None))
            g.gemeld(z, "t1")
            self.assertEqual(g.zie(dict(z, prijs=2400.0), "t2")["prijs"], 2500.0)
            self.assertEqual([p for _, p in g.prijsverloop("marktplaats", "1")], [2500.0, 2400.0])
            self.assertEqual(g.melding_vorige(z)[0], 2500.0)
            self.assertEqual([g.bron_uitkomst("ebay", "403", "t") for _ in range(4)][2:], ["ebay faalt al 3 runs na elkaar: 403", None])
            self.assertEqual(g.bron_uitkomst("ebay", None, "t"), "ebay werkt weer")
            g.geocache["emblem|BE"] = (51.1, 4.6)
            g.sluit()
            g2 = hj.Geheugen(os.path.join(d, "x.db"))
            self.assertEqual(g2.geocache["emblem|BE"], (51.1, 4.6))
            g2.sluit()


if __name__ == "__main__":
    unittest.main()
