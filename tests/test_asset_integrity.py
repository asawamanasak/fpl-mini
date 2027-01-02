"""Every script the pages load is on this site and matches its integrity hash, and no CDN is allowed (audit A17).

Also covers the end date of the seasonal theme (A24), the smaller big-league file (Low #43) and team counts in the rules (Low #10).
"""
import base64
import datetime
import glob
import hashlib
import json
import os
import re
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import update_preview  # noqa: E402

# Loaded from their own sites because they change without notice, so they cannot carry a hash
ALLOWED_EXTERNAL_SCRIPTS = ("https://challenges.cloudflare.com/turnstile/", "https://static.cloudflareinsights.com/")


def read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


def sri(rel):
    with open(os.path.join(ROOT, rel), "rb") as f:
        return "sha384-" + base64.b64encode(hashlib.sha384(f.read()).digest()).decode("ascii")


def pages():
    found = ["index.html", "preview.html", "404.html", "pay/index.html"]
    return found + sorted(os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, "[0-9]*", "index.html")))


class AssetIntegrityTests(unittest.TestCase):
    def test_tags_in_pages_match_the_files(self):
        checked = 0
        for page in pages():
            for tag in re.findall(r"<(?:script|link)\b[^>]*>", read(page)):
                url = re.search(r'\b(?:src|href)="([^"]+)"', tag)
                if not url:
                    continue
                url = url.group(1)
                hashed = re.search(r'integrity="([^"]+)"', tag)
                if tag.startswith("<script") and url.startswith(("http:", "https:", "//")):
                    self.assertTrue(url.startswith(ALLOWED_EXTERNAL_SCRIPTS), f"{page} loads {url}")
                elif hashed:
                    rel = re.search(r"assets/[^?]+", url).group(0)
                    self.assertEqual(hashed.group(1), sri(rel), f"{page}: {rel}")
                    self.assertIn('crossorigin="anonymous"', tag)
                    checked += 1
                elif tag.startswith("<script"):
                    self.fail(f"{page}: {url} has no integrity hash")
        self.assertGreater(checked, len(pages()))

    def test_scripts_loaded_later_match_the_files(self):
        app = read("assets/dashboard-app.js")
        chunks = re.findall(r'file:"(chunk-[a-z-]+\.js)"[^}]*?sri:"(sha384-[^"]+)"', app)
        self.assertEqual(sorted(name for name, _ in chunks), sorted(os.path.basename(p) for p in glob.glob(os.path.join(ROOT, "assets", "chunk-*.js"))))
        for name, expected in chunks:
            self.assertEqual(expected, sri(f"assets/{name}"), name)
        self.assertEqual(update_preview.XLSX_SRI, sri("assets/xlsx.full.min.js"))
        self.assertIn(update_preview.XLSX_SRI, app)

    def test_no_cdn_is_allowed_or_used(self):
        for page in pages():
            html = read(page)
            policy = re.search(r'http-equiv="Content-Security-Policy" content="([^"]+)"', html).group(1)
            allowed = re.search(r"script-src ([^;]+);", policy).group(1).split()
            for source in allowed:
                self.assertIn(source, ("'self'", "'unsafe-inline'", "https://challenges.cloudflare.com", "https://static.cloudflareinsights.com"), page)
            self.assertNotIn("jsdelivr", html, page)
        for path in ["assets/dashboard-app.js"] + [os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, "assets", "chunk-*.js"))]:
            self.assertNotIn("cdn.jsdelivr.net", read(path), path)


class SeasonalThemeTests(unittest.TestCase):
    def tags(self, today, **extra):
        cfg = {"seasonal_theme": {"active": "christmas", "surfaces": {"landing": True}, **extra}}
        return update_preview.build_seasonal_theme_tags(cfg, ROOT, "landing", "./", today=datetime.date.fromisoformat(today))

    def test_theme_ends_after_its_last_day(self):
        attrs, head = self.tags("2027-01-06", ends_on="2027-01-06")
        self.assertIn('data-season="christmas"', attrs)
        self.assertIn('data-season-ends="2027-01-06"', attrs)
        self.assertIn("seasonal-christmas.js", head)
        self.assertEqual(self.tags("2027-01-07", ends_on="2027-01-06"), ("", ""))

    def test_no_end_date_keeps_the_theme_and_a_typo_stops_the_build(self):
        self.assertIn("christmas", self.tags("2030-06-01")[0])
        with self.assertRaises(ValueError):
            self.tags("2027-01-01", ends_on="6 Jan")


class BigLeagueFileTests(unittest.TestCase):
    def test_only_values_the_gameweek_row_repeats_are_left_out(self):
        row = [7, 1, 2, 1, 900, 60, 56, 4, 12, 500, 444, None, "-", 3, None, None, 1]
        team = {"entry_id": 7, "entry_name": "A", "rank": 1, "last_rank": 2, "total_points": 500, "event_total": 56,
                "total_hits": 12, "prev_total": 440, "fpl_overall_rank": None}
        newcomer = {"entry_id": 8, "entry_name": "B", "rank": 2, "last_rank": 0, "total_points": 0, "event_total": 0}
        slim = update_preview.slim_tier2_teams([team, newcomer], {"_rc": 2, "results": [row]})
        self.assertEqual(slim[0], {"entry_id": 7, "entry_name": "A", "rank": 1, "total_points": 500, "prev_total": 440, "fpl_overall_rank": None})
        self.assertEqual(slim[1], newcomer)
        self.assertEqual(update_preview.slim_tier2_teams([team], None), [team])


class RuleCountTests(unittest.TestCase):
    def test_rules_do_not_name_a_guest_team_that_left(self):
        config, data = json.loads(read("config/leagues_config.json")), json.loads(read("multi_fpl_data.json"))
        for lid, cfg in config.items():
            league = data["leagues"].get(lid) or {}
            here = {t["entry_name"] for t in league.get("teams") or []}
            guests = {int(i) for i in cfg.get("non_prize_teams") or []}
            text = json.dumps([cfg.get("rules_cards"), cfg.get("rules_cards_en")], ensure_ascii=False)
            for team in (league.get("departed_teams") or {}).values():
                if int(team["entry_id"]) in guests and team["entry_name"] not in here:
                    with self.subTest(league=lid, team=team["entry_name"]):
                        self.assertNotIn(team["entry_name"], text)


if __name__ == "__main__":
    unittest.main()
