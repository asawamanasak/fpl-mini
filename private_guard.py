#!/usr/bin/env python3
"""Keep customer leagues out of this public repo (audit A8).

Customer settings live in the Worker's database and their pages in its private storage. Anything
written here ends up in public Git history, public Actions logs and GitHub Pages, so a private
league found in the repo or in the site about to be published stops the build.

Usage: python3 private_guard.py [--site _site]
"""

import argparse
import json
import os
import re
import sys

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
FLEET_REL_PATH = os.path.join("config", "public_fleet.json")


def private_league_ids(leagues_config):
    return [
        str(lid) for lid, cfg in leagues_config.items()
        if isinstance(cfg, dict) and cfg.get("visibility", "showcase") == "private"
    ]


def check_workspace(leagues_config, base_dir, private_build_id):
    """Stop a public build that contains a customer league, or a private build that is not isolated."""
    private_ids = private_league_ids(leagues_config)
    if not private_build_id:
        if private_ids:
            raise SystemExit(
                f"Error: {len(private_ids)} private league(s) found in config/leagues_config.json. "
                "This repo is public. Launch customer leagues from the admin page instead."
            )
        return
    if not re.fullmatch(r"[a-f0-9]{24}", private_build_id):
        raise SystemExit("Error: PRIVATE_BUILD_ID is not valid.")
    if len(leagues_config) != 1 or len(private_ids) != 1:
        raise SystemExit("Error: a private build must contain exactly one private league.")
    if os.path.exists(os.path.join(base_dir, ".git")):
        raise SystemExit("Error: a private build must run outside the Git checkout.")


def find_leaks(base_dir, site_dir=""):
    """Return problems: private leagues in the config, or published files of leagues that are not public."""
    with open(os.path.join(base_dir, "config", "leagues_config.json"), "r", encoding="utf-8") as f:
        config = json.load(f)
    private_ids = private_league_ids(config)
    problems = [f"{len(private_ids)} private league(s) in config/leagues_config.json"] if private_ids else []
    public_ids = set(config) - set(private_ids)

    root = site_dir or base_dir
    found = {name for name in os.listdir(root) if name.isdigit() and os.path.isdir(os.path.join(root, name))}
    leagues_dir = os.path.join(root, "data", "leagues")
    if os.path.isdir(leagues_dir):
        found |= {name.split(".")[0] for name in os.listdir(leagues_dir) if name.split(".")[0].isdigit()}
    radar_path = os.path.join(root, "data", "radar.json")
    if os.path.isfile(radar_path):
        with open(radar_path, "r", encoding="utf-8") as f:
            found |= set(json.load(f).get("leagues") or {})
    sitemap_path = os.path.join(root, "sitemap.xml")
    if os.path.isfile(sitemap_path):
        with open(sitemap_path, "r", encoding="utf-8") as f:
            found |= set(re.findall(r"fplsawadika\.com/(\d+)/", f.read()))
    extra = found - public_ids
    if extra:
        problems.append(f"{len(extra)} league(s) have public files but are not public leagues")
    return problems


def main():
    parser = argparse.ArgumentParser(description="Check that no customer league is about to become public")
    parser.add_argument("--site", default="", help="Staged site folder to check instead of the repo")
    args = parser.parse_args()
    problems = find_leaks(BASE_DIR, os.path.abspath(args.site) if args.site else "")
    for text in problems:
        print(f"::error::[private guard] {text}")
    if not problems:
        print("[private guard] OK: no customer league in public files")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
