#!/usr/bin/env python3
"""Config guard for the GW 20-38 weekly side-pool (features.weekly_addon)."""

import copy
import json
import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def weekly_addon_errors(league_cfg, league_data):
    """Return every reason why a league's weekly_addon config would mis-charge or mis-pay."""
    wa = league_cfg["features"]["weekly_addon"]
    errors = []
    ids = wa.get("eligible_teams") or []
    prizes = [wa["prizes"][k] for k in ("1st", "2nd", "3rd")]
    pool = len(ids) * wa["entry_fee_per_gw"]

    if not ids:
        errors.append("eligible_teams must list every side-pool team")
    if wa.get("excluded_teams"):
        errors.append("excluded_teams auto-enrolls new league members")
    if len(ids) != len(set(ids)):
        errors.append("duplicate team id")
    if sum(prizes) != pool:
        errors.append(f"prizes {sum(prizes)} != teams x fee {pool}")
    if [p * 100 for p in prizes] != [pool * 50, pool * 30, pool * 20]:
        errors.append("prizes are not a 50/30/20 split")
    known = {int(t["entry_id"]) for t in league_data["teams"]} | {int(k) for k in league_data.get("departed_teams") or {}}
    if set(ids) - known:
        errors.append(f"unknown team ids {sorted(set(ids) - known)}")
    if set(ids) & set(league_cfg.get("non_prize_teams") or []):
        errors.append("a side-pool team is also in non_prize_teams")
    if not 1 <= wa["start_gw"] <= wa["end_gw"] <= 38:
        errors.append("invalid GW range")
    if wa.get("tie_breaker") != "captain_vc_players":
        errors.append("unexpected tie_breaker")
    return errors


class TestWeeklyAddonConfig(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(os.path.join(ROOT, "config", "leagues_config.json"), encoding="utf-8") as f:
            cls.config = json.load(f)
        with open(os.path.join(ROOT, "multi_fpl_data.json"), encoding="utf-8") as f:
            cls.data = json.load(f)["leagues"]
        cls.addon_ids = [
            lid for lid, c in cls.config.items()
            if ((c.get("features") or {}).get("weekly_addon") or {}).get("enabled")
        ]

    def test_every_weekly_addon_config_is_zero_sum_and_explicit(self):
        self.assertEqual(sorted(self.addon_ids), ["187827", "5349"])
        for lid in self.addon_ids:
            with self.subTest(league=lid):
                self.assertEqual(weekly_addon_errors(self.config[lid], self.data[lid]), [])

    def test_expected_line_ups(self):
        shi62 = self.config["187827"]["features"]["weekly_addon"]["eligible_teams"]
        bramann = self.config["5349"]["features"]["weekly_addon"]["eligible_teams"]
        self.assertEqual(len(shi62), 11)
        self.assertNotIn(5340913, shi62)
        self.assertEqual(len(bramann), 13)
        self.assertIn(2477350, bramann)

    def test_rules_text_states_the_special_cases(self):
        for lid in self.addon_ids:
            for key, words in (
                ("rules_cards", ["ออกจากลีกกลางคัน", "กัปตันไม่ลงสนาม", "15 ตัว", "สตางค์"]),
                ("rules_cards_en", ["leaves mid-season", "Captain does not play", "all 15 players", "satang"]),
            ):
                text = json.dumps(self.config[lid][key], ensure_ascii=False)
                for word in words:
                    with self.subTest(league=lid, key=key, word=word):
                        self.assertIn(word, text)

    def test_guard_catches_broken_configs(self):
        def broken(change):
            cfg = copy.deepcopy(self.config["187827"])
            change(cfg, cfg["features"]["weekly_addon"])
            return weekly_addon_errors(cfg, self.data["187827"])

        self.assertTrue(broken(lambda c, wa: wa["eligible_teams"].pop()))
        self.assertTrue(broken(lambda c, wa: wa["eligible_teams"].append(wa["eligible_teams"][0])))
        self.assertTrue(broken(lambda c, wa: wa["eligible_teams"].__setitem__(0, 999999999)))
        self.assertTrue(broken(lambda c, wa: wa["prizes"].__setitem__("1st", 560)))
        self.assertTrue(broken(lambda c, wa: wa["prizes"].update({"1st": 540, "2nd": 340})))
        self.assertTrue(broken(lambda c, wa: wa.update(excluded_teams=[5340913])))
        self.assertTrue(broken(lambda c, wa: c["non_prize_teams"].append(wa["eligible_teams"][0])))


if __name__ == "__main__":
    unittest.main()
