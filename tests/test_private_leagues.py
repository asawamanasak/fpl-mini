#!/usr/bin/env python3
"""Customer leagues must stay out of this public repo, and only complete leagues may be published."""

import contextlib
import io
import json
import os
import unittest
from unittest import mock

import onboard_league
import private_guard
from fake_fpl import LID
from test_sync_guard import SyncSandbox


class TestPrivateGuard(SyncSandbox):
    def test_a_public_build_refuses_a_customer_league(self):
        config = {"1": {"visibility": "showcase"}, "2": {"visibility": "private"}}
        with self.assertRaises(SystemExit):
            private_guard.check_workspace(config, self.dir, "")
        private_guard.check_workspace({"1": {}}, self.dir, "")

    def test_a_private_build_has_one_league_outside_the_checkout(self):
        build = "a" * 24
        private_guard.check_workspace({"2": {"visibility": "private"}}, self.dir, build)
        for config in ({"1": {}}, {"2": {"visibility": "private"}, "3": {"visibility": "private"}}, {}):
            with self.subTest(config), self.assertRaises(SystemExit):
                private_guard.check_workspace(config, self.dir, build)
        os.makedirs(os.path.join(self.dir, ".git"))
        with self.assertRaises(SystemExit):
            private_guard.check_workspace({"2": {"visibility": "private"}}, self.dir, build)

    def test_every_public_place_is_searched(self):
        site = os.path.join(self.dir, "_site")
        os.makedirs(os.path.join(site, "data", "leagues"))
        self.assertEqual(private_guard.find_leaks(self.dir, site), [])
        leaks = {
            "data/leagues/777.json": "{}",
            "data/radar.json": json.dumps({"leagues": {"777": {}}}),
            "sitemap.xml": "<loc>https://www.fplsawadika.com/777/</loc>",
        }
        for rel, body in leaks.items():
            path = os.path.join(site, rel)
            with open(path, "w", encoding="utf-8") as f:
                f.write(body)
            self.assertEqual(len(private_guard.find_leaks(self.dir, site)), 1, rel)
            os.remove(path)
        os.makedirs(os.path.join(site, "777"))
        problems = private_guard.find_leaks(self.dir, site)
        self.assertEqual(len(problems), 1)
        self.assertNotIn("777", problems[0], "the message is printed in a public log")


class TestOnboardingCli(SyncSandbox):
    def run_cli(self, *args):
        out = io.StringIO()
        argv = ["onboard_league.py", "--base-dir", self.dir, "--skip-fpl-check", "--skip-build", *args]
        with mock.patch("sys.argv", argv), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            return onboard_league.main(), out.getvalue()

    def config(self):
        with open(os.path.join(self.dir, "config", "leagues_config.json"), encoding="utf-8") as f:
            return json.load(f)

    def test_a_customer_league_is_refused_in_the_public_checkout(self):
        os.makedirs(os.path.join(self.dir, ".git"))
        before = self.snapshot()
        code, out = self.run_cli("--league-id", "900009", "--skip-sync")
        self.assertEqual(code, 1)
        self.assertIn("admin page", out)
        self.assertEqual(self.snapshot(), before)

    def test_the_group_of_a_private_league_is_always_its_own(self):
        code, out = self.run_cli("--league-id", "900009", "--tenant-group", "private_900008", "--skip-sync")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.config()["900009"]["tenant_group"], "private_900009")
        entry = onboard_league.build_private_entry(
            {"tenant_group": "showcase", "visibility": "showcase", "overrides": {"tenant_group": "showcase", "visibility": "showcase"}},
            "900009", "X", "2026/27", "2027-01-01")
        self.assertEqual((entry["tenant_group"], entry["visibility"]), ("private_900009", "private"))

    def test_overwriting_a_league_shows_the_changes_first(self):
        self.run_cli("--league-id", "900009", "--weekly-prize", "300", "--skip-sync")
        before = self.config()
        again = ["--league-id", "900009", "--weekly-prize", "500", "--overwrite", "--skip-sync"]
        code, out = self.run_cli(*again)
        self.assertEqual((code, self.config()), (1, before))
        self.assertIn("features", out)
        self.assertEqual(self.run_cli(*again, "--confirm-replace")[0], 0)
        self.assertNotEqual(self.config(), before)

    def test_a_league_without_data_is_taken_out_again(self):
        before = self.config()
        with mock.patch.object(onboard_league.subprocess, "check_call"):  # the sync "succeeds" but saves nothing
            code, out = self.run_cli("--league-id", "900009")
        self.assertEqual((code, self.config()), (1, before))
        self.assertIn("not ready", out)


class TestLeagueDataProblem(SyncSandbox):
    def problem(self, change=None, **kwargs):
        league = {"tier": 1, "teams": [{"entry_id": 1}], "gameweeks": {
            "1": {"data_checked": True}, "2": {"data_checked": True}, "3": {"is_started": True, "results": [{}]}}}
        data = {"max_gw": 3, "leagues": {LID: league}}
        if change:
            change(data, league)
        with open(os.path.join(self.dir, "multi_fpl_data.json"), "w", encoding="utf-8") as f:
            json.dump(data, f)
        found = onboard_league.league_data_problem(self.dir, LID, **kwargs)
        return found and found[0]

    def test_codes(self):
        self.assertIsNone(self.problem(settled_gws={1, 2}))
        self.assertEqual(self.problem(lambda d, l: d["leagues"].clear()), "incomplete")
        self.assertEqual(self.problem(lambda d, l: l.update(teams=[])), "no_teams")
        self.assertEqual(self.problem(lambda d, l: l["gameweeks"].pop("3")), "no_current_gw")
        self.assertEqual(self.problem(lambda d, l: l["gameweeks"]["3"].update(results=[])), "no_current_gw")
        self.assertEqual(self.problem(lambda d, l: l["gameweeks"].pop("2"), settled_gws={1, 2}), "incomplete")
        self.assertIsNone(self.problem(lambda d, l: l["gameweeks"].pop("2"), settled_gws={1}), "FPL is still checking GW 2")
        self.assertIsNone(self.problem(lambda d, l: l["gameweeks"]["3"].update(is_started=False, results=[])), "before kickoff")
        self.assertEqual(self.problem(lambda d, l: l.update(tier=2), settled_gws={1, 2}), "incomplete")


class TestSavedAnswers(SyncSandbox):
    def test_settled_gameweeks_are_asked_for_once(self):
        cache = os.path.join(self.dir, "answers.sqlite")
        counts = []
        for env in ({"FPL_RESPONSE_CACHE": cache}, {"FPL_RESPONSE_CACHE": cache}, {"FPL_RESPONSE_CACHE": ""}):
            with contextlib.suppress(FileNotFoundError):
                os.remove(os.path.join(self.dir, "multi_fpl_data.json"))
            with mock.patch.dict(os.environ, env):
                self.sync()
            counts.append(sum("/picks/" in r for r in self.fpl.requests))
        self.assertGreater(counts[0], counts[1])
        self.assertEqual(counts[0], counts[2], "the showcase sync never uses saved answers")


if __name__ == "__main__":
    unittest.main()
