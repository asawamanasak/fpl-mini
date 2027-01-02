#!/usr/bin/env python3
"""Season rollover: nothing is lost, skipped or carried over by mistake (audit High #6, Med #27, Med #28)."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

import rollover_season as ro
from parse_bramann_games import parse_bramann_challenge_file, parse_bramann_prediction_file
from parse_shi62_special import parse_shi62_file
from sync_guard import find_season_held_leagues

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OLD, NEW = "2026/27", "2027/28"


def league(lid, **extra):
    return {"id": int(lid), "name": f"League {lid}", "season": OLD, "visibility": "showcase",
            "status": "active", "non_prize_teams": [11], "features": {}, **extra}


class RolloverCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = tmp.name
        self.write("config/leagues_config.json", {
            "101": league("101", is_default=True, monthly_schedule=[
                {"id": 1, "month": "ธันวาคม 2026", "month_en": "Dec 2026", "gw_list": [13], "status": "จบการแข่งขันแล้ว"},
                {"id": 2, "month": "มกราคม 2027", "month_en": "Jan 2027", "gw_list": [19]},
            ]),
            "102": league("102", features={"has_bramann_prediction": True, "has_bramann_challenge": True, "weekly_addon": {
                "enabled": True, "prizes": {"1st": 650}, "eligible_teams": [1, 2], "excluded_teams": [3]}}),
            "103": league("103", settlement_phases=[{"phase": 1, "gws": "GW 1 - 6", "status": "จบรอบแล้ว"}],
                          rules_cards=[{"desc": "เสื้อฤดูกาล 2026/27"}]),
        })
        self.write("multi_fpl_data.json", {
            "season": OLD, "max_gw": 38, "season_finished": True, "league_order": ["101", "102", "103"],
            "leagues": {lid: {"teams": [{"entry_id": 1}], "gameweeks": {"38": {"results": [{"entry_id": 1}]}}}
                        for lid in ("101", "102", "103")},
        })
        self.write("config/shi62_special.txt", "GW14\nCHE v LIV\nCHE / Nod Oo\nd / Dow Totti\nLIV / Boy Sia\n")
        self.write("config/bramann_prediction.txt", "GW1\nHUL vs MUN -1.5\nHUL jrj Dotmanx5 ✅\nMUN OAKx5 4OURx5\n")
        self.write("config/bramann_challenge.json", {
            "league_id": 102, "title": "T", "gameweeks": [{"name": "GW4", "gw": 4, "matches": []}]})
        self.write("data/leagues/102/gw1.json", {"gw": 1})
        self.write("data/leagues/102.json", {"id": 102})
        self.write("data/players.json", {})
        self.write("data/cup_opponents_gw38.json", {})
        for lid in ("101", "102", "103"):
            self.write(f"{lid}/index.html", "<html></html>")

    def path(self, rel):
        return os.path.join(self.base, rel)

    def write(self, rel, content):
        os.makedirs(os.path.dirname(self.path(rel)), exist_ok=True)
        with open(self.path(rel), "w", encoding="utf-8") as f:
            f.write(content if isinstance(content, str) else json.dumps(content, ensure_ascii=False))

    def read(self, rel):
        with open(self.path(rel), encoding="utf-8") as f:
            return json.load(f)

    def snapshot(self):
        files = {}
        for root, _, names in os.walk(self.base):
            for name in names:
                full = os.path.join(root, name)
                with open(full, "rb") as f:
                    files[os.path.relpath(full, self.base)] = f.read()
        return files

    def quiet(self, func, *args, **kwargs):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            result = func(*args, **kwargs)
        self.output = out.getvalue()
        return result

    def close(self, remap=None, **kwargs):
        kwargs.setdefault("execute", True)
        return self.quiet(ro.close_season, self.base, kwargs.pop("season", OLD), remap, **kwargs)

    def add_ids(self, remap, **kwargs):
        kwargs.setdefault("execute", True)
        return self.quiet(ro.add_league_ids, self.base, remap, **kwargs)

    def assert_refused(self, message, func, *args, **kwargs):
        before = self.snapshot()
        with self.assertRaisesRegex(ro.RolloverError, message):
            func(*args, **kwargs)
        self.assertEqual(self.snapshot(), before, "a refused command must not change any file")


ALL = {"101": "901", "102": "902", "103": "903"}


class TestClose(RolloverCase):
    def test_archive_holds_the_whole_season_and_live_data_is_cleared(self):
        before = self.snapshot()
        res = self.close(ALL)
        with tarfile.open(res["archive_tar_path"]) as tf:
            archived = {m.name: tf.extractfile(m).read() for m in tf if m.isfile()}
        self.assertEqual(archived, {k: v for k, v in before.items() if not k.endswith("index.html")})

        master = self.read("multi_fpl_data.json")
        self.assertEqual((master["season"], master["max_gw"], master["leagues"]), (NEW, 0, {}))
        self.assertEqual(master["league_order"], ["901", "902", "903"])
        self.assertEqual(os.listdir(self.path("data")), ["leagues"])
        self.assertEqual(os.listdir(self.path("data/leagues")), [])
        self.assertFalse(os.path.exists(self.path("102")))

    def test_second_close_cannot_touch_the_archive_or_skip_a_season(self):
        self.close({"101": "901"}, allow_unmapped=True)
        self.assert_refused("already closed", self.close, {"102": "902"}, allow_unmapped=True)
        self.assert_refused("not on 2027/28|no gameweeks", self.close, {"102": "902"}, season=NEW, allow_unmapped=True,
                            allow_unfinished=True)
        self.assertEqual(os.listdir(self.path("archives/seasons")), ["2026-27"])

    def test_empty_new_season_is_never_archived(self):
        self.close(ALL)
        self.assert_refused("no gameweeks", self.close, season=NEW, allow_unmapped=True, allow_unfinished=True)

    def test_existing_archive_of_the_same_season_is_never_overwritten(self):
        self.write("archives/seasons/2026-27/season_snapshot.tar.gz", "first")
        self.assert_refused("will not be overwritten", self.close, ALL)

    def test_wrong_season_label_is_refused(self):
        self.assert_refused("Saved data is for 2026/27", self.close, ALL, season="2025/26")
        self.assert_refused("Invalid season", self.close, ALL, season="2026")
        self.assert_refused("Invalid season", self.close, ALL, season="2026/28")

    def test_data_of_strangers_saved_under_old_config_is_refused(self):
        self.write("multi_fpl_data.json", {**self.read("multi_fpl_data.json"), "season": NEW})
        self.assert_refused("not on 2027/28", self.close, season=NEW, allow_unmapped=True)

    def test_unfinished_season_needs_confirmation(self):
        self.write("multi_fpl_data.json", {**self.read("multi_fpl_data.json"), "season_finished": False, "max_gw": 18})
        self.assert_refused("not finished", self.close, ALL)
        self.close(ALL, allow_unfinished=True)

    def test_unmapped_leagues_are_listed_and_stay_on_the_old_season(self):
        before = self.snapshot()
        res = self.close({"101": "901"}, execute=False)
        self.assertEqual(self.snapshot(), before, "a dry-run must not change any file")
        self.assertEqual(res["unmapped_ids"], ["102", "103"])
        self.assertIn("No new ID : 102 (League 102)", self.output)
        self.assert_refused("no new ID", self.close, {"101": "901"})

        self.close({"101": "901"}, allow_unmapped=True)
        cfg = self.read("config/leagues_config.json")
        self.assertEqual({lid: c["season"] for lid, c in cfg.items()}, {"901": NEW, "102": OLD, "103": OLD})
        self.assertEqual(find_season_held_leagues(cfg, NEW, list(cfg)), {"102": OLD, "103": OLD})

    def test_old_minigame_money_does_not_come_back(self):
        self.assertTrue(parse_shi62_file(self.path("config/shi62_special.txt"))["gameweeks"])
        self.assertTrue(parse_bramann_prediction_file(self.path("config/bramann_prediction.txt"))["cumulative_standings"])
        self.close(ALL)
        for data in (
            parse_shi62_file(self.path("config/shi62_special.txt")),
            parse_bramann_prediction_file(self.path("config/bramann_prediction.txt")),
            parse_bramann_challenge_file(self.path("config/bramann_challenge.json"), league_id="902"),
        ):
            self.assertEqual((data["gameweeks"], data["cumulative_standings"]), ([], []))
        self.assertEqual(self.read("config/bramann_challenge.json")["title"], "T")

    def test_old_team_ids_and_dates_are_reset(self):
        self.close(ALL)
        cfg = self.read("config/leagues_config.json")
        self.assertEqual([c["non_prize_teams"] for c in cfg.values()], [[], [], []])
        self.assertEqual(cfg["902"]["features"]["weekly_addon"],
                         {"enabled": False, "prizes": {"1st": 650}, "eligible_teams": []})
        self.assertEqual(cfg["903"]["settlement_phases"][0]["status"], ro.NOT_STARTED)
        months = cfg["901"]["monthly_schedule"]
        self.assertEqual([(m["month"], m["month_en"]) for m in months],
                         [("ธันวาคม 2027", "Dec 2027"), ("มกราคม 2028", "Jan 2028")])
        self.assertEqual(months[0]["status"], ro.NOT_STARTED)
        self.assertNotIn("status", months[1])
        self.assertIn("text that still says 2026/27", self.output)

    def test_bad_remap_is_refused(self):
        self.assert_refused("not in config", self.close, {**ALL, "999": "909"})
        self.assert_refused("maps to itself", self.close, {**ALL, "101": "101"})
        self.assert_refused("used by two leagues", self.close, {"101": "102"}, allow_unmapped=True)

    def test_failed_archive_leaves_everything_in_place(self):
        original = ro.create_archive

        def broken(*_args):
            raise ro.RolloverError("Archive check failed for x")
        ro.create_archive = broken
        self.addCleanup(setattr, ro, "create_archive", original)
        self.assert_refused("Archive check failed", self.close, ALL)
        self.assertEqual(os.listdir(self.path("archives/seasons")), [])

    def test_archive_that_does_not_match_the_files_stops_the_close(self):
        original = ro.tarfile.TarFile.extractfile

        def damaged(tar, member):
            data = original(tar, member).read()
            return io.BytesIO(data[:-1] if member.name == "data/leagues/102.json" else data)
        with mock.patch.object(ro.tarfile.TarFile, "extractfile", damaged):
            self.assert_refused("Archive check failed for data/leagues/102.json", self.close, ALL)

    def test_old_archives_are_pruned_unless_larger(self):
        self.write("archives/seasons/2024-25/season_snapshot.tar.gz", "small")
        self.write("archives/seasons/2025-26/season_snapshot.tar.gz", "x" * 500_000)
        self.write("archives/seasons/my-notes/a.txt", "keep")
        res = self.close(ALL)
        self.assertEqual(sorted(os.listdir(self.path("archives/seasons"))), ["2025-26", "2026-27", "my-notes"])
        self.assertEqual([os.path.basename(p) for p in res["larger_archives_kept"]], ["2025-26"])

    def test_removed_league_and_default_league(self):
        self.close({**ALL, "101": None})
        cfg = self.read("config/leagues_config.json")
        self.assertEqual(list(cfg), ["902", "903"])
        self.assertTrue(cfg["902"]["is_default"])


class TestAddIds(RolloverCase):
    def test_several_rounds_keep_the_archive_and_finished_leagues(self):
        first = self.close({"101": "901"}, allow_unmapped=True)
        master = self.read("multi_fpl_data.json")
        master["leagues"] = {"901": {"teams": [{"entry_id": 5}], "gameweeks": {"1": {}}}, "102": {"teams": []}}
        self.write("multi_fpl_data.json", master)
        cfg = self.read("config/leagues_config.json")
        cfg["901"]["non_prize_teams"] = [77]  # filled in by hand for the new season
        self.write("config/leagues_config.json", cfg)
        self.write("config/shi62_special.txt", "GW1\nARS v CHE")
        self.write("data/leagues/102.json", {})
        archive = {k: v for k, v in self.snapshot().items() if k.startswith("archives")}

        second = self.add_ids({"102": "902"})
        third = self.add_ids({"103": "903"})

        after = self.snapshot()
        self.assertEqual({k: after[k] for k in archive}, archive)
        self.assertEqual([os.path.basename(r["d1_migration_sql_path"]) for r in (first, second, third)],
                         ["migrate_d1_minigames.sql", "migrate_d1_minigames_2.sql", "migrate_d1_minigames_3.sql"])
        cfg = self.read("config/leagues_config.json")
        self.assertEqual({lid: c["season"] for lid, c in cfg.items()}, {"901": NEW, "902": NEW, "903": NEW})
        self.assertEqual((cfg["901"]["non_prize_teams"], cfg["902"]["non_prize_teams"]), ([77], []))
        master = self.read("multi_fpl_data.json")
        self.assertEqual((master["season"], master["league_order"]), (NEW, ["901", "902", "903"]))
        self.assertEqual(master["leagues"], {"901": {"teams": [{"entry_id": 5}], "gameweeks": {"1": {}}}})
        self.assertEqual(after["config/shi62_special.txt"].decode(), "GW1\nARS v CHE")
        self.assertNotIn("data/leagues/102.json", after)
        self.assertNotIn("102/index.html", after)

    def test_dry_run_lists_waiting_leagues_and_changes_nothing(self):
        self.close({"101": "901"}, allow_unmapped=True)
        before = self.snapshot()
        res = self.add_ids({"102": "902"}, execute=False)
        self.assertEqual(self.snapshot(), before, "a dry-run must not change any file")
        self.assertEqual(res["unmapped_ids"], ["103"])
        self.assertIn("No new ID : 103 (League 103)", self.output)

    def test_refused_before_close_and_for_finished_leagues(self):
        self.assert_refused("Run close for 2026/27 first|already on", self.add_ids, {"101": "901"})
        self.close({"101": "901"}, allow_unmapped=True)
        self.assert_refused("not in config", self.add_ids, {"101": "901"})
        self.assert_refused("already on 2027/28", self.add_ids, {"901": "905"})
        self.assert_refused("already on 2027/28", self.add_ids, {"901": None})
        self.assert_refused("used by two leagues", self.add_ids, {"102": "901"})
        self.assert_refused("no leagues", self.add_ids, {})


class TestCommandLine(RolloverCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, os.path.join(ROOT, "rollover_season.py"), *args, "--base-dir", self.base],
                              capture_output=True, text=True)

    def test_archive_season_is_required_and_dry_run_is_the_default(self):
        before = self.snapshot()
        self.assertEqual(self.run_cli("close").returncode, 2)
        self.assertEqual(self.run_cli("close", "--archive-season", OLD).returncode, 0)
        refused = self.run_cli("close", "--archive-season", OLD, "--execute")
        self.assertEqual(refused.returncode, 1)
        self.assertIn("no new ID", refused.stderr)
        self.assertEqual(self.snapshot(), before)

    def test_nothing_suggests_a_force_push(self):
        with open(os.path.join(ROOT, "rollover_season.py"), encoding="utf-8") as f:
            self.assertNotRegex(f.read(), r"push\s+(-f|--force)")


if __name__ == "__main__":
    unittest.main()
