#!/usr/bin/env python3
"""Unit tests for resolve_lineup_and_points: the function that turns FPL picks into the points behind every prize."""

import unittest

import sync_live_fpl

TYPES = {1: "GKP", 2: "DEF", 3: "MID", 4: "FWD"}
# Squad in FPL pick order: 1 GKP, 4 DEF, 4 MID, 2 FWD, then bench GKP, DEF, MID, FWD.
SQUAD_TYPES = [1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 1, 2, 3, 4]
CAPTAIN, VICE = 10, 6


def resolve(squad_types=SQUAD_TYPES, chip=None, auto_subs=None, mins=None, points=None, finished=True,
            finished_tids=(), unstarted_tids=(), captain=CAPTAIN, vice=VICE, multipliers=None):
    """Player N sits in position N, belongs to club N and scores N points unless told otherwise."""
    count = len(squad_types)
    elements = {
        n: {"web_name": f"P{n}", "team": n, "element_type": squad_types[n - 1], "team_code": n}
        for n in range(1, count + 1)
    }
    picks = []
    for n in range(1, count + 1):
        default = 1 if n <= 11 or chip == "bboost" else 0
        if n == captain:
            default = 3 if chip == "3xc" else 2
        picks.append({
            "element": n, "position": n, "multiplier": (multipliers or {}).get(n, default),
            "is_captain": n == captain, "is_vice_captain": n == vice,
        })
    live_mins = {n: 90 for n in elements}
    live_mins.update(mins or {})
    live_points = {n: n for n in elements}
    live_points.update(points or {})
    _, starters, bench, subs, raw, bench_points, captain_name = sync_live_fpl.resolve_lineup_and_points(
        picks, chip, auto_subs, elements, {n: f"T{n}" for n in elements}, TYPES,
        live_points, live_mins, finished, set(finished_tids), set(unstarted_tids),
    )
    return {
        "starters": [p["id"] for p in starters], "bench": [p["id"] for p in bench], "subs": subs,
        "raw": raw, "bench_points": bench_points, "captain": captain_name,
        "by_id": {p["id"]: p for p in starters + bench},
    }


class TestResolveLineupAndPoints(unittest.TestCase):
    def test_plain_week_counts_eleven_players_and_doubles_the_captain(self):
        r = resolve()
        self.assertEqual(r["raw"], sum(range(1, 12)) + 10)
        self.assertEqual(r["bench_points"], 12 + 13 + 14 + 15)
        self.assertEqual(r["captain"], "P10")
        self.assertEqual(r["subs"], [])

    def test_triple_captain(self):
        self.assertEqual(resolve(chip="3xc")["raw"], sum(range(1, 12)) + 20)

    def test_bench_boost_counts_all_fifteen_and_never_substitutes(self):
        r = resolve(chip="bboost", mins={2: 0}, points={2: 0})
        self.assertEqual(r["raw"], sum(range(1, 16)) - 2 + 10)
        self.assertEqual(r["bench_points"], 0)
        self.assertEqual(r["subs"], [])

    def test_absent_outfielder_is_replaced_in_bench_order(self):
        r = resolve(mins={7: 0}, points={7: 0})
        self.assertIn(13, r["starters"])
        self.assertIn(7, r["bench"])
        self.assertEqual([(s["element_in"], s["element_out"]) for s in r["subs"]], [(13, 7)])
        self.assertEqual(r["raw"], sum(range(1, 12)) - 7 + 13 + 10)

    def test_bench_player_who_did_not_play_is_skipped(self):
        r = resolve(mins={7: 0, 13: 0}, points={7: 0, 13: 0})
        self.assertIn(14, r["starters"])

    def test_goalkeeper_is_only_replaced_by_goalkeeper(self):
        r = resolve(mins={1: 0}, points={1: 0})
        self.assertEqual([(s["element_in"], s["element_out"]) for s in r["subs"]], [(12, 1)])
        r = resolve(mins={1: 0, 12: 0}, points={1: 0, 12: 0})
        self.assertEqual(r["subs"], [])

    def test_formation_keeps_three_defenders(self):
        # 3-5-2 with bench order MID, FWD, DEF: an absent defender needs the last bench player
        r = resolve([1, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 1, 3, 4, 2], mins={2: 0}, points={2: 0})
        self.assertEqual([(s["element_in"], s["element_out"]) for s in r["subs"]], [(15, 2)])

    def test_formation_keeps_one_forward(self):
        # 4-5-1 with bench order DEF, MID, FWD: an absent lone forward needs the bench forward
        r = resolve([1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 1, 2, 3, 4], mins={11: 0}, points={11: 0})
        self.assertEqual([(s["element_in"], s["element_out"]) for s in r["subs"]], [(15, 11)])

    def test_no_substitution_before_the_absent_players_match_is_over(self):
        r = resolve(finished=False, mins={7: 0}, points={7: 0}, finished_tids=set(range(1, 16)) - {7}, unstarted_tids={7})
        self.assertEqual(r["subs"], [])
        self.assertTrue(r["by_id"][7]["not_played_yet"])

    def test_waiting_bench_player_keeps_his_place_in_the_queue(self):
        # First bench player has not kicked off: the second must not jump ahead of him
        r = resolve(finished=False, mins={7: 0, 13: 0}, points={7: 0, 13: 0},
                    finished_tids=set(range(1, 16)) - {13}, unstarted_tids={13})
        self.assertEqual(r["subs"], [])

    def test_official_auto_subs_are_used_as_given(self):
        r = resolve(auto_subs=[{"element_in": 14, "element_out": 7}], mins={7: 0}, points={7: 0})
        self.assertIn(14, r["starters"])
        self.assertNotIn(13, r["starters"])
        self.assertEqual(r["raw"], sum(range(1, 12)) - 7 + 14 + 10)

    def test_vice_captain_takes_over_when_captain_does_not_play(self):
        r = resolve(mins={10: 0}, points={10: 0})
        self.assertEqual(r["captain"], "P6")
        self.assertEqual(r["by_id"][6]["multiplier"], 2)
        # captain out, bench 13 in, vice doubled
        self.assertEqual(r["raw"], sum(range(1, 12)) - 10 + 13 + 6)

    def test_triple_captain_moves_to_the_vice_captain(self):
        r = resolve(chip="3xc", mins={10: 0}, points={10: 0})
        self.assertEqual(r["by_id"][6]["multiplier"], 3)
        self.assertEqual(r["raw"], sum(range(1, 12)) - 10 + 13 + 12)

    def test_nobody_is_doubled_when_captain_and_vice_both_miss(self):
        r = resolve(mins={10: 0, 6: 0}, points={10: 0, 6: 0})
        self.assertTrue(all(r["by_id"][n]["multiplier"] <= 1 for n in r["starters"]))

    def test_captain_still_to_play_keeps_the_armband(self):
        r = resolve(finished=False, mins={10: 0}, points={10: 0},
                    finished_tids=set(range(1, 16)) - {10}, unstarted_tids={10})
        self.assertEqual(r["captain"], "P10")
        self.assertEqual(r["by_id"][6]["multiplier"], 1)

    def test_a_carded_player_who_never_came_on_counts_as_playing(self):
        live = {"elements": [
            {"id": 1, "stats": {"total_points": -1, "minutes": 0, "yellow_cards": 1}},
            {"id": 2, "stats": {"total_points": -3, "minutes": 0, "red_cards": 1}},
            {"id": 3, "stats": {"total_points": 0, "minutes": 0}},
            {"id": 4, "stats": {"total_points": 2, "minutes": 70}},
        ]}
        points, mins = sync_live_fpl.extract_live_points_and_mins(live)
        self.assertEqual(mins, {1: 1, 2: 1, 3: 0, 4: 70})
        self.assertEqual(points[1], -1)
        r = resolve(points={10: -1}, mins={10: mins[1]})
        self.assertEqual((r["captain"], r["subs"]), ("P10", []))

    def test_captain_with_negative_points_is_still_doubled(self):
        self.assertEqual(resolve(points={10: -1})["raw"], sum(range(1, 12)) - 10 - 2)

    def test_official_data_where_fpl_already_promoted_the_vice_captain(self):
        r = resolve(auto_subs=[{"element_in": 13, "element_out": 10}], mins={10: 0}, points={10: 0},
                    multipliers={10: 0, 6: 2, 13: 1})
        self.assertEqual(r["captain"], "P6")
        self.assertEqual(r["raw"], sum(range(1, 12)) - 10 + 13 + 6)


if __name__ == "__main__":
    unittest.main()
