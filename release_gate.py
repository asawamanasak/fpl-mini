#!/usr/bin/env python3
"""Checks that run before data or code goes live (audit A1).

  data    multi_fpl_data.json against the version in --base: season, gameweek and team counts
  assets  generated JS files still match their own out-sha256 stamp
  build   run right after `npm run build`: committed assets equal a fresh build of the source
  tests   Python unit tests and mini-game settlement parity

--mode warn (default) only reports. --mode block exits 1 so the workflow stops before publishing.
Data findings are also appended to $SYNC_ALERT_FILE, which the sync workflow emails to the admin.
"""

import argparse
import glob
import json
import os
import subprocess
import sys

from sync_guard import write_alert_file
from update_preview import check_js_asset_marker

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MAX_TEAM_DROP_RATIO = 0.3
CHECKS = ("data", "assets", "build", "tests")


def compare_data(old, new, leagues_config):
    """Return problems found in new league data compared with the last published data."""
    problems = []
    season = str(new.get("season") or "")
    for lid, cfg in leagues_config.items():
        cfg_season = str(cfg.get("season") or "")
        if str(cfg.get("status", "active")).lower() == "active" and cfg_season and cfg_season != season:
            problems.append(f"League {lid}: config season {cfg_season} does not match data season {season}")
    if not old or str(old.get("season") or "") != season:
        return problems

    old_gw, new_gw = int(old.get("max_gw") or 0), int(new.get("max_gw") or 0)
    if new_gw < old_gw:
        problems.append(f"Current gameweek went backwards: GW {old_gw} -> GW {new_gw}")
    for lid, old_league in (old.get("leagues") or {}).items():
        if lid not in leagues_config:
            continue
        new_league = (new.get("leagues") or {}).get(lid) or {}
        before, after = len(old_league.get("teams") or []), len(new_league.get("teams") or [])
        if before and after < before * (1 - MAX_TEAM_DROP_RATIO):
            problems.append(f"League {lid}: team count dropped from {before} to {after}")
        new_gws = new_league.get("gameweeks") or {}
        lost = [
            gw for gw, obj in (old_league.get("gameweeks") or {}).items()
            if int(gw) < old_gw and obj.get("results") and gw not in new_gws
        ]
        if lost:
            problems.append(f"League {lid}: {len(lost)} finished gameweek(s) disappeared")
    return problems


def check_data(base):
    with open(os.path.join(BASE_DIR, "multi_fpl_data.json"), "r", encoding="utf-8") as f:
        new = json.load(f)
    with open(os.path.join(BASE_DIR, "config", "leagues_config.json"), "r", encoding="utf-8") as f:
        leagues_config = json.load(f)
    shown = subprocess.run(
        ["git", "show", f"{base}:multi_fpl_data.json"], cwd=BASE_DIR, capture_output=True, check=True
    )
    return compare_data(json.loads(shown.stdout), new, leagues_config)


def check_assets(_base=None):
    paths = [os.path.join(BASE_DIR, "assets", "dashboard-app.js")]
    paths += sorted(glob.glob(os.path.join(BASE_DIR, "assets", "chunk-*.js")))
    found = ((os.path.relpath(p, BASE_DIR), check_js_asset_marker(p)) for p in paths)
    return [f"{rel}: {problem}" for rel, problem in found if problem]


def check_build(base):
    res = subprocess.run(
        ["git", "diff", "--name-only", base, "--", "assets", "workers/admin-styles.js"],
        cwd=BASE_DIR, capture_output=True, text=True, check=True,
    )
    return [f"{name} differs from a fresh build; run npm run build and commit it" for name in res.stdout.split()]


def check_tests(_base):
    problems = []
    for label, cmd in (
        ("Python unit tests", [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"]),
        ("Mini-game parity", ["node", "tests/verify_minigame_parity.mjs"]),
    ):
        res = subprocess.run(cmd, cwd=BASE_DIR, capture_output=True, text=True)
        if res.returncode != 0:
            print(res.stdout[-4000:], res.stderr[-4000:], sep="\n")
            problems.append(f"{label} failed (details in the log)")
    return problems


def main():
    parser = argparse.ArgumentParser(description="Pre-publish checks for FPLSaWaDiKa")
    parser.add_argument("--checks", default="data,assets,tests", help=f"Comma-separated subset of {','.join(CHECKS)}")
    parser.add_argument("--base", default="HEAD", help="Git revision holding the last published version")
    parser.add_argument("--mode", choices=("warn", "block"), default=os.environ.get("RELEASE_GATE_MODE") or "warn")
    args = parser.parse_args()

    runners = {"data": check_data, "assets": check_assets, "build": check_build, "tests": check_tests}
    problems = []
    for name in [c.strip() for c in args.checks.split(",") if c.strip()]:
        try:
            found = runners[name](args.base)
        except Exception as exc:  # a broken check must be reported like any other finding
            found = [f"check could not run: {type(exc).__name__}: {exc}"]
        print(f"[release gate] {name}: {'OK' if not found else f'{len(found)} problem(s)'}")
        problems += [(name, text) for text in found]

    level = "error" if args.mode == "block" else "warning"
    for name, text in problems:
        print(f"::{level}::[{name}] {text}")
    write_alert_file(
        os.environ.get("SYNC_ALERT_FILE", "").strip(),
        [f"Release gate ({args.mode}): {text}" for name, text in problems if name == "data"],
    )
    return 1 if problems and args.mode == "block" else 0


if __name__ == "__main__":
    sys.exit(main())
