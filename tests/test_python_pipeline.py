#!/usr/bin/env python3
"""Unit & regression tests for Python sync, rollover, onboarding, and minigame parsers."""

import json
import os
import sqlite3
import tempfile
import unittest

import onboard_league
import parse_bramann_games
import parse_shi62_special
import rollover_season
import sync_live_fpl
import update_preview
import verify_live_accuracy

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class TestPythonPipelineRegressions(unittest.TestCase):
    def test_rollover_d1_sql_executes_cleanly_against_schema(self):
        schema_path = os.path.join(ROOT, "workers", "schema.sql")
        with open(schema_path, "r", encoding="utf-8") as f:
            schema_sql = f.read()

        remapped = [
            ("5349", "905349", {"name": "Bramann League", "features": {"has_bramann_prediction": True}}),
            ("40700", "940700", {"name": "Flagship", "features": {}}),
        ]
        sql = rollover_season.build_d1_minigame_migration_sql(remapped, "2026/27", "2027/28")
        self.assertNotIn("must_change_pw", sql)
        self.assertNotIn("billing_note", sql)
        self.assertIn("password_version", sql)
        self.assertIn("SET enabled = 0", sql)

        db = sqlite3.connect(":memory:")
        try:
            db.executescript(schema_sql)
            db.execute(
                "INSERT INTO league_minigame_admins (league_id, username, display_name, password_hash, enabled, password_version) "
                "VALUES ('5349', 'boss', 'Boss', 'pbkdf2$hash', 1, 3)"
            )
            db.execute(
                "INSERT INTO league_admin_sessions (session_id, league_id, username, password_version, display_name, expires_at) "
                "VALUES ('sess1', '5349', 'boss', 3, 'Boss', '2099-01-01 00:00:00')"
            )
            db.execute(
                "INSERT INTO league_admin_login_lockouts (league_id, username, failed_attempts) VALUES ('5349', 'boss', 2)"
            )
            db.execute("INSERT INTO league_admin_notes (league_id, note) VALUES ('5349', 'VIP season 1')")
            db.execute("INSERT INTO league_admin_notes (league_id, note) VALUES ('40700', 'Flagship note')")

            db.executescript(sql)

            admins = {
                r[0]: (r[1], r[2], r[3])
                for r in db.execute(
                    "SELECT league_id, username, enabled, password_version FROM league_minigame_admins"
                )
            }
            self.assertEqual(admins["905349"], ("boss", 1, 3))
            self.assertEqual(admins["5349"], ("boss", 0, 3))
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM league_admin_sessions WHERE league_id = '5349'").fetchone()[0],
                0,
            )
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM league_admin_login_lockouts WHERE league_id = '5349'").fetchone()[0],
                0,
            )
            notes = dict(db.execute("SELECT league_id, note FROM league_admin_notes"))
            self.assertEqual(notes["905349"], "VIP season 1")
            self.assertEqual(notes["940700"], "Flagship note")
        finally:
            db.close()

    def test_onboard_comma_formatted_prizes_and_penalties(self):
        self.assertEqual(
            onboard_league.parse_season_prizes("1st:3,000,2nd:2,000,3rd:1,000", "THB"),
            {"1st": "3,000 THB", "2nd": "2,000 THB", "3rd": "1,000 THB"},
        )
        self.assertEqual(
            onboard_league.parse_season_prizes("1st: 1,500,000, 2nd: 500,000", "THB"),
            {"1st": "1,500,000 THB", "2nd": "500,000 THB"},
        )
        self.assertEqual(
            onboard_league.parse_penalty_tiers("300,200,100"),
            {"last_1": 300, "last_2": 200, "last_3": 100},
        )
        self.assertEqual(
            onboard_league.parse_penalty_tiers("1,000,500"),
            {"last_1": 1000, "last_2": 500},
        )
        self.assertEqual(
            onboard_league.parse_penalty_tiers("1,500,1,000,500"),
            {"last_1": 1500, "last_2": 1000, "last_3": 500},
        )
        self.assertEqual(
            onboard_league.parse_penalty_tiers("2,500, 1,500, 500"),
            {"last_1": 2500, "last_2": 1500, "last_3": 500},
        )
        self.assertEqual(
            onboard_league.parse_penalty_tiers("20,10,5"),
            {"last_1": 20, "last_2": 10, "last_3": 5},
        )
        self.assertEqual(
            onboard_league.parse_penalty_tiers("1,000 / 500 / 250"),
            {"last_1": 1000, "last_2": 500, "last_3": 250},
        )

    def test_provisional_bonus_no_double_count_on_live_explain_skew(self):
        # /event/live/ already has official bonus=3 in total_points & explain, while /fixtures/ bonus array is still empty
        live_payload = {
            "elements": [
                {
                    "id": 10,
                    "stats": {"total_points": 12, "minutes": 90, "bonus": 3, "bps": 45},
                    "explain": [{"fixture": 501, "stats": [{"identifier": "bonus", "value": 3, "points": 3}]}],
                },
                {
                    "id": 20,
                    "stats": {"total_points": 8, "minutes": 90, "bonus": 0, "bps": 30},
                    "explain": [{"fixture": 501, "stats": [{"identifier": "minutes", "value": 90, "points": 2}]}],
                },
            ]
        }
        fixtures_raw = [
            {
                "id": 501,
                "started": True,
                "postponed": False,
                "minutes": 90,
                "stats": [
                    {"identifier": "bonus", "h": [], "a": []},
                    {"identifier": "bps", "h": [{"element": 10, "value": 45}], "a": [{"element": 20, "value": 30}]},
                ],
            }
        ]
        pts_map, _ = sync_live_fpl.extract_live_points_and_mins(live_payload, fixtures_raw)
        self.assertEqual(pts_map[10], 12, "Player 10 must NOT receive +3 provisional bonus on top of official bonus")
        self.assertEqual(pts_map[20], 8)

    def test_check_data_has_changed_tracks_metadata_and_finalized(self):
        base = {
            "max_gw": 17,
            "sync_status": "ok",
            "season_finished": False,
            "next_deadline": {"id": 18, "deadline_epoch": 100},
            "events_deadlines": [{"id": 18, "deadline_epoch": 100}],
            "overall_cup_meta": {},
            "leagues": {
                "139836": {
                    "teams": [{"entry_id": 1}],
                    "departed_teams": {},
                    "cup": {},
                    "gameweeks": {
                        "17": {
                            "is_finished": True,
                            "is_started": True,
                            "data_checked": True,
                            "finalized": False,
                            "picks_synced": True,
                            "unstarted_teams": [],
                            "results": [],
                        }
                    },
                    "squads": {},
                }
            },
        }
        self.assertFalse(sync_live_fpl.check_data_has_changed(base, json.loads(json.dumps(base))))

        for mutator in [
            lambda d: d.__setitem__("sync_status", "offline"),
            lambda d: d.__setitem__("season_finished", True),
            lambda d: d.__setitem__("next_deadline", {"id": 19, "deadline_epoch": 200}),
            lambda d: d["leagues"]["139836"]["gameweeks"]["17"].__setitem__("finalized", True),
        ]:
            mod = json.loads(json.dumps(base))
            mutator(mod)
            self.assertTrue(sync_live_fpl.check_data_has_changed(base, mod))

    def test_minigame_python_parsers_split_handicap_invisible_and_zero_sum(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx_path = os.path.join(tmp, "fixtures.json")
            with open(fx_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "events": {
                            "17": [
                                {
                                    "id": 999,
                                    "home": "ARS",
                                    "away": "CHE",
                                    "home_score": 2,
                                    "away_score": 0,
                                    "started": True,
                                    "finished": True,
                                    "finished_provisional": True,
                                    "postponed": False,
                                }
                            ]
                        }
                    },
                    f,
                )

            bp_path = os.path.join(tmp, "bp.txt")
            with open(bp_path, "w", encoding="utf-8") as f:
                f.write("\u200bGW17\u200b\n\u200bARS -0.5/-1 : CHE\n\n\u200bARS\u00a0Oak\n\n\u200bCHE\u00a0Oo\n")
            bp = parse_bramann_games.parse_bramann_prediction_file(bp_path, fixtures_path=fx_path)
            self.assertEqual(len(bp["gameweeks"]), 1)
            m0 = bp["gameweeks"][0]["matches"][0]
            self.assertEqual(m0["side1_handicap"], "-0.5/-1")
            self.assertEqual(m0["settled_by"], "pending")
            self.assertIsNone(m0["winning_side"])

            sh_path = os.path.join(tmp, "sh.txt")
            with open(sh_path, "w", encoding="utf-8") as f:
                f.write("\u200bGW17\u200b\n\u200bARS -0.5/-1 v CHE\n\u200bARS / Oo\n\u200bCHE / Dow\n")
            sh = parse_shi62_special.parse_shi62_file(sh_path, fixtures_path=fx_path)
            self.assertEqual(sh["gameweeks"][0]["matches"][0]["settled_by"], "pending")

            # Challenge alias casing zero-sum check: "oak" and "Oak" on opposite/same sides must sum to 0
            ch_path = os.path.join(tmp, "ch.json")
            with open(ch_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "league_id": 5349,
                        "gameweeks": [
                            {
                                "gw": 17,
                                "matches": [
                                    {
                                        "team1_id": 1,
                                        "team2_id": 2,
                                        "stake_per_leg": 100,
                                        "side1_bets": [{"name": "oak", "legs": 1}],
                                        "side2_bets": [{"name": "Oak", "legs": 1}, {"name": "Oo", "legs": 1}],
                                    }
                                ],
                            }
                        ],
                    },
                    f,
                )
            multi_mock = {
                "leagues": {
                    "5349": {
                        "gameweeks": {
                            "17": {
                                "is_finished": True,
                                "results": [
                                    {"entry_id": 1, "team_name": "T1", "points": 70, "net_points": 70},
                                    {"entry_id": 2, "team_name": "T2", "points": 50, "net_points": 50},
                                ],
                            }
                        },
                        "squads": {},
                    }
                }
            }
            ch = parse_bramann_games.parse_bramann_challenge_file(ch_path, multi_data=multi_mock, league_id=5349)
            total_net = sum(c["net"] for c in ch["cumulative_standings"])
            self.assertEqual(total_net, 0, f"Cumulative challenge standings broke zero-sum: {ch['cumulative_standings']}")

    def test_verify_live_accuracy_hydrates_tier1_compact_rows(self):
        rows = verify_live_accuracy.hydrate_tier1_results(
            {"_rc": 1, "results": [[123, 65, 4, 61, "Salah", "3xc"]]},
            {123: {"entry_name": "Demo FC", "player_name": "Boss"}},
        )
        self.assertEqual(rows[0]["entry_id"], 123)
        self.assertEqual(rows[0]["points"], 65)
        self.assertEqual(rows[0]["net_points"], 61)
        self.assertEqual(rows[0]["team_name"], "Demo FC")

    def test_accuracy_check_finds_wrong_past_gameweeks(self):
        teams = [{"entry_id": 1, "entry_name": "A", "total_points": 100}, {"entry_id": 2, "entry_name": "B", "total_points": 30}]
        rows = {1: [{"entry_id": 1, "points": 60, "hits": 0, "net_points": 60}],
                2: [{"entry_id": 1, "points": 44, "hits": 4, "net_points": 40}, {"entry_id": 2, "points": 30, "net_points": 30}]}
        history = {"current": [{"event": 1, "points": 60, "event_transfers_cost": 0}, {"event": 2, "points": 44, "event_transfers_cost": 4}]}
        self.assertEqual(verify_live_accuracy.season_sum_errors(teams, rows), [])
        self.assertEqual(verify_live_accuracy.history_errors(1, rows, history, 2), [])
        rows[1][0].update(points=70, net_points=70)
        self.assertEqual(len(verify_live_accuracy.season_sum_errors(teams, rows)), 1)
        rows[2][0].update(points=34, net_points=30)  # the sum is right again, each Gameweek is not
        self.assertEqual(verify_live_accuracy.season_sum_errors(teams, rows), [])
        self.assertEqual(len(verify_live_accuracy.history_errors(1, rows, history, 2)), 2)
        self.assertEqual(len(verify_live_accuracy.history_errors(1, rows, history, 1)), 1, "an unconfirmed GW is left out")
        teams[1]["total_points"] = 80
        self.assertEqual(len(verify_live_accuracy.season_sum_errors(teams, rows)), 1)
        self.assertEqual(verify_live_accuracy.season_sum_errors(teams, rows, {2}), [], "joined in GW2")

    def test_accuracy_check_skips_season_sum_during_live_gw(self):
        # Live in-play GW with provisional auto-subs (+12 pts not yet in FPL standings total_points)
        teams = [{"entry_id": 8845986, "entry_name": "Live FC", "total_points": 903}]
        rows = {
            18: [{"entry_id": 8845986, "points": 850, "hits": 0, "net_points": 850}],
            19: [{"entry_id": 8845986, "points": 65, "hits": 0, "net_points": 65}],
        }
        self.assertEqual(len(verify_live_accuracy.season_sum_errors(teams, rows, current_checked=True)), 1)
        self.assertEqual(verify_live_accuracy.season_sum_errors(teams, rows, current_checked=False), [])

    def test_accuracy_check_samples_from_first_to_last(self):
        self.assertEqual(verify_live_accuracy.spread_sample(list(range(10)), 3), [0, 4, 9])
        self.assertEqual(verify_live_accuracy.spread_sample([1, 2], 3), [1, 2])

    def test_deadline_in_built_pages_is_a_date_not_a_countdown(self):
        self.assertEqual(update_preview.fixed_deadline_text(20, 1799172000), "เส้นตาย GW 20: 6 ม.ค. 01:00 น.")
        self.assertEqual(update_preview.fixed_deadline_text(20, None), "เส้นตาย GW 20")

    def test_transfer_suggestions_clamps_horizon_gws_to_38(self):
        res = sync_live_fpl.build_hybrid_transfer_suggestions(
            elements={1: {"id": 1, "web_name": "Salah", "element_type": 3, "team": 10, "now_cost": 130, "status": "a", "form": "8.0", "ep_next": "7.5", "selected_by_percent": "45.0", "total_points": 200}},
            teams_by_id={10: "LIV", 11: "ARS"},
            element_types={3: "MID"},
            max_gw=37,
            upcoming_gw=38,
            all_fixtures=[{"event": 38, "team_h": 10, "team_a": 11, "team_h_difficulty": 3, "team_a_difficulty": 4, "postponed": False}],
            azure_ts_data=None,
            leagues_output={},
        )
        self.assertEqual(res.get("horizon_gws"), [38])

    def test_onboard_monthly_schedule_has_budget_en(self):
        sched = onboard_league.build_default_monthly_schedule(800, 200, "THB")
        self.assertTrue(len(sched) >= 1)
        self.assertIn("budget_en", sched[0])
        self.assertIn("Champ 800", sched[0]["budget_en"])

    def test_attach_tiebreak_vectors_captain_vc_players(self):
        gameweeks = {
            "19": {
                "is_finished": True,
                "results": [
                    {"entry_id": 101, "points": 60, "net_points": 60},
                    {"entry_id": 102, "points": 60, "net_points": 60},
                ],
            },
            "20": {
                "is_finished": True,
                "results": [
                    {"entry_id": 101, "points": 80, "net_points": 80},
                    {"entry_id": 102, "points": 84, "hits": 4, "net_points": 80},
                    {"entry_id": 103, "points": 80, "net_points": 80},
                    {"entry_id": 104, "points": 80, "net_points": 80},
                ],
            },
        }
        squads = {
            # Team 101: Normal Captain (20 pts = 10x2), VC (8 pts), others [9, 7, 2]
            "101_20": {
                "chip": None,
                "starting": [
                    {"id": 1, "points": 20, "raw_points": 10, "multiplier": 2, "is_captain": True, "is_vice": False},
                    {"id": 2, "points": 8, "raw_points": 8, "multiplier": 1, "is_captain": False, "is_vice": True},
                    {"id": 3, "points": 7, "raw_points": 7, "multiplier": 1, "is_captain": False, "is_vice": False},
                    {"id": 4, "points": 9, "raw_points": 9, "multiplier": 1, "is_captain": False, "is_vice": False},
                    {"id": 5, "points": 2, "raw_points": 2, "multiplier": 1, "is_captain": False, "is_vice": False},
                ],
                "bench": [
                    {"id": 6, "points": 12, "raw_points": 12, "multiplier": 0, "is_captain": False, "is_vice": False},
                ],
            },
            # Team 102: Triple Captain (30 pts = 10x3), VC (6 pts), others [5, 4]
            "102_20": {
                "chip": "3xc",
                "starting": [
                    {"id": 11, "points": 30, "raw_points": 10, "multiplier": 3, "is_captain": True, "is_vice": False},
                    {"id": 12, "points": 6, "raw_points": 6, "multiplier": 1, "is_captain": False, "is_vice": True},
                    {"id": 13, "points": 4, "raw_points": 4, "multiplier": 1, "is_captain": False, "is_vice": False},
                    {"id": 14, "points": 5, "raw_points": 5, "multiplier": 1, "is_captain": False, "is_vice": False},
                ],
                "bench": [],
            },
            # Team 103: Original Captain DNP (on bench, 0 pts), VC promoted to active Captain (16 pts = 8x2) -> vc_pts = 0
            "103_20": {
                "chip": None,
                "starting": [
                    {"id": 22, "points": 16, "raw_points": 8, "multiplier": 2, "is_captain": False, "is_vice": True},
                    {"id": 23, "points": 11, "raw_points": 11, "multiplier": 1, "is_captain": False, "is_vice": False},
                    {"id": 24, "points": 3, "raw_points": 3, "multiplier": 1, "is_captain": False, "is_vice": False},
                ],
                "bench": [
                    {"id": 21, "points": 0, "raw_points": 0, "multiplier": 0, "is_captain": True, "is_vice": False},
                ],
            },
            # Team 104: Bench Boost active -> bench players included in other_scores desc
            "104_20": {
                "chip": "bboost",
                "starting": [
                    {"id": 31, "points": 20, "raw_points": 10, "multiplier": 2, "is_captain": True, "is_vice": False},
                    {"id": 32, "points": 8, "raw_points": 8, "multiplier": 1, "is_captain": False, "is_vice": True},
                    {"id": 33, "points": 6, "raw_points": 6, "multiplier": 1, "is_captain": False, "is_vice": False},
                ],
                "bench": [
                    {"id": 34, "points": 13, "raw_points": 13, "multiplier": 1, "is_captain": False, "is_vice": False},
                    {"id": 35, "points": 2, "raw_points": 2, "multiplier": 1, "is_captain": False, "is_vice": False},
                ],
            },
        }
        res = update_preview.attach_tiebreak_vectors(gameweeks, squads, tie_breaker="captain_vc_players", min_gw=20)
        # GW 19 (< min_gw=20) must not attach tb
        self.assertNotIn("tb", res["19"]["results"][0])
        by_eid = {r["entry_id"]: r.get("tb") for r in res["20"]["results"]}
        self.assertEqual(by_eid[101], [20, 8, 9, 7, 2])
        self.assertEqual(by_eid[102], [30, 6, 5, 4])
        self.assertEqual(by_eid[103], [16, 0, 11, 3])
        self.assertEqual(by_eid[104], [20, 8, 13, 6, 2])

    def test_minigame_data_never_publishes_real_names(self):
        """Med #29: mini-game money data carries nicknames and team names only."""
        for mapping in (parse_bramann_games.PLAYER_MAPPING, parse_shi62_special.PLAYER_MAPPING):
            for info in mapping.values():
                self.assertEqual(set(info) - {"is_guest"}, {"entry_id", "display_name", "team_name"})
        for get_info in (parse_bramann_games.get_player_info, parse_shi62_special.get_player_info):
            self.assertNotIn("manager", get_info("someone new"))

        for lid, files in (
            ("5349", ("bramann_prediction.json", "bramann_challenge.json")),
            ("187827", ("shi62_special.json",)),
        ):
            with open(os.path.join(ROOT, "data", "leagues", f"{lid}.json"), encoding="utf-8") as f:
                teams = json.load(f)["teams"]
            # A name identical to the member's own team name is already public as a team name.
            real_names = {t["player_name"] for t in teams if t["player_name"] != t["entry_name"]}
            for fname in files:
                with open(os.path.join(ROOT, "data", fname), encoding="utf-8") as f:
                    raw = f.read()
                for key in ('"manager"', '"team1_player"', '"team2_player"', '"player_name"'):
                    self.assertNotIn(key, raw, f"{fname} publishes {key}")
                self.assertEqual([n for n in real_names if n in raw], [], f"{fname} publishes real names")


if __name__ == "__main__":
    unittest.main()
