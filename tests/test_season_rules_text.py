#!/usr/bin/env python3
"""The written season rules must match FPL's classic-league rules and what the site pays."""

import json
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FPL_RANK_LEAGUES = ["40700", "38491", "1101958", "187827", "5349"]


class TestSeasonRulesText(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(os.path.join(ROOT, "config", "leagues_config.json"), encoding="utf-8") as f:
            cls.config = json.load(f)

    def descriptions(self, lid, key):
        return [i["desc"] for card in self.config[lid].get(key) or [] for i in card["items"]]

    def test_goals_are_never_a_classic_league_tie_breaker(self):
        for lid in self.config:
            for desc in self.descriptions(lid, "rules_cards") + self.descriptions(lid, "rules_cards_en"):
                for wrong in ("ประตูได้", "ประตูเสีย", "ประตูที่", "Goals Scored", "Goals Conceded", "Total Goals"):
                    with self.subTest(league=lid, text=wrong):
                        self.assertNotIn(wrong, desc)

    def test_leagues_decided_by_fpl_rank_say_so_in_both_languages(self):
        flagged = [lid for lid, c in self.config.items() if (c.get("features") or {}).get("season_tie_breaker") == "fpl_rank"]
        self.assertEqual(sorted(flagged), sorted(FPL_RANK_LEAGUES))
        for lid in FPL_RANK_LEAGUES:
            with self.subTest(league=lid):
                th = [d for d in self.descriptions(lid, "rules_cards") if "ย้ายตัวน้อยกว่า" in d]
                en = [d for d in self.descriptions(lid, "rules_cards_en") if "fewer transfers" in d]
                self.assertEqual((len(th), len(en)), (1, 1))
                for word in ("Wildcard", "Free Hit"):
                    self.assertIn(word, th[0])
                    self.assertIn(word, en[0])

    def test_bramann_says_early_leavers_get_no_prize_2(self):
        self.assertTrue(any("ไม่มีสิทธิ์รับ Prize 2" in d for d in self.descriptions("5349", "rules_cards")))
        self.assertTrue(any("gets no Prize 2" in d for d in self.descriptions("5349", "rules_cards_en")))


if __name__ == "__main__":
    unittest.main()
