#!/usr/bin/env python3
"""Data guard tests: the real sync_once against a fake FPL server, in a temporary folder."""

import argparse
import contextlib
import io
import json
import os
import re
import subprocess
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta
from unittest import mock

import onboard_league
import release_gate
import sync_guard
import sync_live_fpl
import update_preview
from fake_fpl import LID, LID_B, FakeFpl

class SyncSandbox(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        self.alerts = os.path.join(self.dir, "alerts.txt")
        self.status = os.path.join(self.dir, "status.txt")
        os.makedirs(os.path.join(self.dir, "config"))
        os.makedirs(os.path.join(self.dir, "data", "leagues"))
        self.fpl = FakeFpl()
        self.write_config({LID: "2026/27"})

    def write_config(self, seasons, tier=1):
        cfg = {lid: {"id": int(lid), "name": f"League {lid}", "season": season, "status": "active", "tier": tier}
               for lid, season in seasons.items()}
        with open(os.path.join(self.dir, "config", "leagues_config.json"), "w", encoding="utf-8") as f:
            json.dump(cfg, f)

    def sync(self, now=None, **args):
        env = {"SYNC_ALERT_FILE": self.alerts, "SYNC_STATUS_FILE": self.status, "FPL_SYNC_BUDGET_SECONDS": ""}
        options = {"force": False, "repair_tier2_history": False, "repair_gw": 0, "league": None, **args}
        patches = [
            mock.patch.object(sync_live_fpl, "__file__", os.path.join(self.dir, "sync_live_fpl.py")),
            mock.patch.object(sync_live_fpl, "FPL_MIN_REQUEST_INTERVAL", 0.0),
            mock.patch.object(sync_live_fpl, "_fpl_backoff_until", 0.0),
            mock.patch.object(sync_live_fpl.urllib.request, "urlopen", self.fpl.urlopen),
            mock.patch.object(sync_live_fpl.time, "sleep", lambda _s: None),
            mock.patch.dict(os.environ, env),
        ]
        if now is not None:
            patches.append(mock.patch.object(sync_live_fpl.time, "time", lambda: now))
        self.fpl.requests.clear()
        with contextlib.ExitStack() as stack, contextlib.redirect_stdout(io.StringIO()) as out:
            for p in patches:
                stack.enter_context(p)
            sync_live_fpl.sync_once(argparse.Namespace(**options))
        self.log = out.getvalue()

    def read(self, rel):
        with open(os.path.join(self.dir, rel), "r", encoding="utf-8") as f:
            return f.read()

    def data(self):
        return json.loads(self.read("multi_fpl_data.json"))

    def health(self):
        return sync_guard.load_sync_health(os.path.join(self.dir, sync_guard.SYNC_HEALTH_REL_PATH))

    def alert_text(self):
        return self.read("alerts.txt") if os.path.exists(self.alerts) else ""

    def snapshot(self):
        found = {}
        for root, _dirs, files in os.walk(self.dir):
            for name in files:
                rel = os.path.relpath(os.path.join(root, name), self.dir)
                if rel not in ("alerts.txt", "status.txt", sync_guard.SYNC_HEALTH_REL_PATH):
                    found[rel] = self.read(rel)
        return found


class TestHealthySync(SyncSandbox):
    def test_normal_run_writes_results_and_stays_silent(self):
        self.sync()
        data = self.data()
        self.assertEqual(data["max_gw"], 3)
        self.assertEqual(data["sync_status"], "ok")
        results = data["leagues"][LID]["gameweeks"]["2"]["results"]
        self.assertEqual({r["entry_id"]: r["points"] for r in results}, {1: 12, 2: 24, 3: 36, 4: 48})
        self.assertEqual(data["leagues"][LID]["joined_teams"], {})
        self.assertEqual(self.alert_text(), "")
        self.assertFalse(os.path.exists(os.path.join(self.dir, sync_guard.SYNC_HEALTH_REL_PATH)))


    def test_damaged_data_file_is_restored_from_git(self):
        def git(*cmd):
            subprocess.run(["git", "-C", self.dir, "-c", "user.name=t", "-c", "user.email=t@example.com", *cmd],
                           check=True, capture_output=True)
        self.sync()
        saved = self.data()
        git("init", "-q")
        git("add", "-A")
        git("commit", "-qm", "data")
        path = os.path.join(self.dir, "multi_fpl_data.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write('{"season": "2026/2')
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sync_live_fpl.load_cached_data(path), saved)
        self.sync()
        self.assertEqual(self.data()["leagues"], saved["leagues"])
        os.remove(path)
        self.assertIsNone(sync_live_fpl.load_cached_data(path), "a missing file means a fresh start")
        self.assertFalse([n for n in os.listdir(self.dir) if n.endswith(".bak")])


class TestOneLeagueSync(SyncSandbox):
    def test_new_gameweek_is_never_synced_for_one_league_alone(self):
        self.write_config({LID: "2026/27", LID_B: "2026/27"})
        self.fpl.leagues[LID_B] = [5, 6]
        self.sync()
        self.sync(league=LID, force=True)
        self.assertFalse([r for r in self.fpl.requests if f"leagues-classic/{LID_B}" in r], "same GW: one league only")
        self.fpl.current_gw = self.fpl.finished_through = 4
        self.sync(league=LID)
        data = self.data()
        self.assertEqual(data["max_gw"], 4)
        for lid in (LID, LID_B):
            self.assertTrue(data["leagues"][lid]["gameweeks"]["4"]["results"], lid)


class TestBigLeague(SyncSandbox):
    def setUp(self):
        super().setUp()
        self.write_config({LID: "2026/27"}, tier=2)
        real = self.fpl._respond

        def respond(path):  # entry N scores N * 12 in every GW, so its season total is N * 12 * GW
            body = real(path)
            m = re.match(r"entry/(\d+)/event/(\d+)/picks/", path)
            if m:
                body["entry_history"]["total_points"] = int(m.group(1)) * 12 * int(m.group(2))
            if "leagues-classic" in path and body:
                for row in body["standings"]["results"]:
                    row.update(total=row["entry"] * 12 * self.fpl.current_gw, event_total=row["entry"] * 12)
            return body
        self.fpl._respond = respond

    def chunk(self, gw):
        return json.loads(self.read(f"data/leagues/{LID}/gw{gw}.json"))

    def test_gameweek_file_has_the_same_shape_as_the_build_writes(self):
        self.sync()
        chunk = self.chunk(3)
        self.assertEqual(chunk["league_id"], LID)
        self.assertEqual(list(chunk), [
            "league_id", "season", "gw", "_rc", "is_finished", "is_started", "data_checked", "finalized",
            "unstarted_teams", "picks_synced", "results"])

    def test_past_gameweek_of_a_new_team_keeps_its_real_total(self):
        self.sync()
        self.fpl.leagues[LID].append(9)
        self.sync(repair_gw=2)
        self.check_totals(2)  # the build writes the newest GW from multi_fpl_data.json
        self.sync(repair_tier2_history=True)
        self.check_totals(1, 2, 3)

    def check_totals(self, *gws):
        for gw in gws:
            row = next(r for r in self.chunk(gw)["results"] if r[0] == 9)
            self.assertEqual((row[6], row[9], row[10]), (108, 108 * gw, 108 * (gw - 1)), f"GW {gw}")


class TestSeasonAndGameweekHold(SyncSandbox):
    def test_new_fpl_season_keeps_all_saved_data_until_rollover(self):
        self.sync()
        before = self.snapshot()
        self.fpl = FakeFpl(season_start=2027, current_gw=None, teams=(5, 6))  # the old ID now belongs to strangers
        for force in (False, True):
            self.sync(force=force)
            self.assertEqual(self.snapshot(), before)
            self.assertFalse([r for r in self.fpl.requests if "leagues-classic" in r])
        self.assertEqual(self.read("status.txt"), "hold")
        self.assertEqual(self.health()["hold"]["code"], "season_rollover")
        self.assertEqual(self.alert_text().count("rollover_season.py"), 1, "one email, not one per run")

    def test_only_leagues_without_a_new_id_are_held_after_rollover(self):
        with open(os.path.join(self.dir, "multi_fpl_data.json"), "w", encoding="utf-8") as f:
            json.dump({"season": "2027/28", "max_gw": 0, "leagues": {}}, f)
        self.write_config({LID: "2027/28", LID_B: "2026/27"})
        self.fpl = FakeFpl(season_start=2027)
        self.fpl.leagues[LID_B] = [7, 8]
        self.sync()
        data = self.data()
        self.assertEqual(len(data["leagues"][LID]["teams"]), 4)
        self.assertEqual(data["leagues"][LID_B]["teams"], [])
        self.assertFalse([r for r in self.fpl.requests if f"leagues-classic/{LID_B}" in r])
        self.assertEqual(self.health()["leagues"][LID_B]["code"], "season_mismatch")
        self.assertIn(LID_B, self.alert_text())

    def test_early_rollover_waits_quietly_for_fpl(self):
        with open(os.path.join(self.dir, "multi_fpl_data.json"), "w", encoding="utf-8") as f:
            json.dump({"season": "2027/28", "max_gw": 0, "leagues": {}}, f)
        self.write_config({LID: "2027/28"})
        before = self.snapshot()
        self.sync()
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.alert_text(), "")

    def test_missing_current_gameweek_never_erases_history(self):
        self.sync()
        before = self.snapshot()
        self.fpl.current_gw = None
        self.sync()
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(self.health()["hold"]["code"], "gw_regression")
        self.assertIn("GW 3", self.alert_text())
        self.fpl.current_gw = 3
        self.sync()
        self.assertIsNone(self.health()["hold"])


class TestLeagueFailures(SyncSandbox):
    def setUp(self):
        super().setUp()
        self.write_config({LID: "2026/27", LID_B: "2026/27"})
        self.fpl.leagues[LID_B] = [5, 6]
        self.sync()

    def test_failing_league_keeps_data_and_alerts_after_three_hours(self):
        saved = self.data()["leagues"][LID_B]
        self.fpl.broken[f"leagues-classic/{LID_B}"] = 404
        start = datetime.now().timestamp()
        self.sync(now=start)
        self.assertEqual(self.data()["leagues"][LID_B], saved)
        self.assertEqual(self.data()["sync_status"], "partial")
        self.assertEqual(list(self.health()["leagues"]), [LID_B])
        self.assertTrue(self.health()["leagues"][LID_B]["last_ok"])
        self.sync(now=start + 3600)
        self.assertEqual(self.alert_text(), "")
        self.sync(now=start + 3 * 3600)
        self.sync(now=start + 4 * 3600)
        self.assertEqual(self.alert_text().count(f"League {LID_B}"), 1)
        del self.fpl.broken[f"leagues-classic/{LID_B}"]
        self.sync(now=start + 5 * 3600)
        self.assertEqual(self.health()["leagues"], {})
        self.assertEqual(self.data()["sync_status"], "ok")

    def test_partial_outage_stops_early_and_keeps_every_league(self):
        before = self.data()["leagues"]
        self.fpl.broken.update({"/picks/": 503, "leagues-classic/": 503})
        self.sync(force=True)
        self.assertEqual(self.data()["leagues"], before)
        self.assertEqual(set(self.health()["leagues"]), {LID, LID_B})
        standings = [r for r in self.fpl.requests if "leagues-classic" in r]
        self.assertLessEqual(len(standings), 10)

    def test_outage_during_picks_does_not_publish_half_a_league(self):
        before = self.data()["leagues"]
        self.fpl.leagues[LID] = list(range(1, 15))
        self.fpl.broken["/picks/"] = 503
        self.sync(force=True)
        self.assertEqual(self.data()["leagues"][LID], before[LID])


class TestCircuitBreaker(unittest.TestCase):
    def test_opens_after_consecutive_failures_and_stays_open_after_max_trips(self):
        breaker = sync_guard.FplCircuitBreaker(threshold=3, max_trips=2)
        breaker.record_failure()
        breaker.record_failure()
        breaker.record_success()
        breaker.record_failure()
        breaker.raise_if_unavailable()
        breaker.record_failure()
        breaker.record_failure()
        with self.assertRaises(sync_guard.FplUnavailableError):
            breaker.raise_if_unavailable()
        breaker.begin_scope()
        breaker.raise_if_unavailable()
        breaker.record_failure()  # one more failure is enough for the next league
        breaker.begin_scope()
        with self.assertRaises(sync_guard.FplUnavailableError):
            breaker.raise_if_unavailable()

    def test_time_budget(self):
        breaker = sync_guard.FplCircuitBreaker(budget_seconds=10)
        with mock.patch.object(sync_guard.time, "monotonic", lambda: breaker._started + 11):
            self.assertIn("budget", breaker.unavailable_reason())


class TestJoinedTeams(SyncSandbox):
    def joined(self):
        return self.data()["leagues"][LID]["joined_teams"]

    def test_team_joining_mid_season_is_backfilled_but_not_counted(self):
        self.sync()
        self.fpl.leagues[LID].append(9)
        self.sync()
        expected = {"9": {"joined_gw": 4, "not_counted": [[1, 3]]}}
        self.assertEqual(self.joined(), expected)
        gw1 = self.data()["leagues"][LID]["gameweeks"]["1"]["results"]
        self.assertIn(9, [r["entry_id"] for r in gw1], "history is still shown")
        self.fpl.current_gw = self.fpl.finished_through = 4
        self.sync()
        self.assertEqual(self.joined(), expected, "the record survives later syncs")

    def test_join_time_from_fpl_decides_the_first_counted_gameweek(self):
        self.sync()
        self.fpl.new_entries[LID] = [{
            "entry": 9, "joined_time": (self.fpl.deadline(3) + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")}]
        self.sync()
        self.fpl.new_entries.clear()
        self.fpl.current_gw = self.fpl.finished_through = 5
        self.fpl.leagues[LID].append(9)
        self.sync()
        self.assertEqual(self.joined()["9"], {"joined_gw": 4, "not_counted": [[1, 3]]})

    def test_returning_team_keeps_the_gameweeks_it_played(self):
        self.sync()
        self.fpl.leagues[LID].remove(4)
        self.fpl.current_gw = self.fpl.finished_through = 5
        self.sync()
        self.fpl.leagues[LID].append(4)
        self.sync()
        gaps = self.joined()["4"]["not_counted"]
        self.assertEqual(len(gaps), 1)
        self.assertGreater(gaps[0][0], 1)
        self.assertEqual(gaps[0][1], 5)

    def test_founding_members_are_never_restricted(self):
        self.assertEqual(sync_guard.update_joined_teams({}, [1, 2], [], None, [], 5, True), {})


class TestReleaseGate(unittest.TestCase):
    CFG = {"1": {"season": "2026/27", "status": "active"}}

    @staticmethod
    def payload(teams=10, max_gw=5, season="2026/27"):
        return {"season": season, "max_gw": max_gw, "leagues": {"1": {
            "teams": [{"entry_id": n} for n in range(teams)],
            "gameweeks": {str(g): {"results": [{"entry_id": 1}]} for g in range(1, max_gw + 1)},
        }}}

    def test_normal_changes_pass(self):
        self.assertEqual(release_gate.compare_data(self.payload(), self.payload(teams=8, max_gw=6), self.CFG), [])

    def test_bad_data_is_reported(self):
        for new, expected in (
            (self.payload(max_gw=1), "backwards"),
            (self.payload(teams=6), "team count dropped"),
            (self.payload(season="2027/28"), "does not match"),
        ):
            with self.subTest(expected):
                found = release_gate.compare_data(self.payload(), new, self.CFG)
                self.assertTrue(any(expected in text for text in found), found)

    def test_damaged_js_asset_is_detected_and_rebuilt(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "app.js")
            update_preview._minify_js_with_marker("const a = 1;\n", path, None, "app.js")
            self.assertEqual(update_preview.check_js_asset_marker(path), "")
            with open(path, "a", encoding="utf-8") as f:
                f.write("<<<<<<< HEAD\n")
            self.assertIn("does not match", update_preview.check_js_asset_marker(path))
            update_preview._minify_js_with_marker("const a = 1;\n", path, None, "app.js")
            self.assertEqual(update_preview.check_js_asset_marker(path), "")


class TestOnboardingDuringOutage(SyncSandbox):
    def test_fpl_down_without_a_league_name_changes_nothing(self):
        before = self.snapshot()
        argv = ["onboard_league.py", "--base-dir", self.dir, "--league-id", "900009", "--skip-sync", "--skip-build"]
        for error in (urllib.error.URLError("down"), urllib.error.HTTPError("u", 503, "down", {}, io.BytesIO(b""))):
            with self.subTest(type(error).__name__), \
                    mock.patch.object(onboard_league.urllib.request, "urlopen", side_effect=error), \
                    mock.patch("sys.argv", argv), \
                    contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(onboard_league.main(), 1)
            self.assertEqual(self.snapshot(), before)


if __name__ == "__main__":
    unittest.main()
