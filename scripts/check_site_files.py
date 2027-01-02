#!/usr/bin/env python3
"""Check the staged site folder before it is published (audit A14).

Stops a deploy when a file nobody listed here is about to become public, when a retired league still has
a folder, or when a page every visitor needs is missing. Usage: python3 scripts/check_site_files.py _site
"""

import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

REQUIRED = (
    ".nojekyll", "CNAME", "favicon.ico", "robots.txt", "sitemap.xml", "site.webmanifest", "sw.js",
    "index.html", "preview.html", "404.html", "pay/index.html",
    "assets/dashboard-app.js", "assets/styles.css", "data/radar.json",
)

# A new kind of public file needs a line here
ALLOWED = [re.compile(p) for p in (
    r"assets/[a-z0-9.-]+\.(js|css)",
    r"assets/xlsx\.LICENSE\.txt",
    r"data/[a-z0-9_]+\.json",
    r"docs/[a-z0-9-]+\.html",
    r"images/([a-z]+/)?[A-Za-z0-9_.-]+\.(png|jpg|webp|svg)",
)]
LEAGUE_FILE = re.compile(r"(\d+)/index\.html|data/leagues/(\d+)(?:\.json|/gw\d{1,2}(?:_squads|_picks)?\.json)")
NEVER = {"data/admin_summary.json", "data/sync_health.json"}


def site_problems(files, league_ids):
    """files: paths relative to the site folder. league_ids: leagues in config/leagues_config.json."""
    files = set(files)
    league_ids = {str(lid) for lid in league_ids}
    problems = []
    for path in sorted(files):
        league = LEAGUE_FILE.fullmatch(path)
        if league:
            if (league.group(1) or league.group(2)) not in league_ids:
                problems.append(f"{path}: league is not in config/leagues_config.json")
        elif path in NEVER or not (path in REQUIRED or any(p.fullmatch(path) for p in ALLOWED)):
            problems.append(f"{path}: not on the list of public files")
    needed = list(REQUIRED) + [f for lid in sorted(league_ids) for f in (f"{lid}/index.html", f"data/leagues/{lid}.json")]
    problems += [f"{path}: missing" for path in needed if path not in files]
    return problems


def main():
    site = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else "_site")
    with open(os.path.join(ROOT, "config", "leagues_config.json"), "r", encoding="utf-8") as f:
        league_ids = list(json.load(f))
    files = [
        os.path.relpath(os.path.join(folder, name), site).replace(os.sep, "/")
        for folder, _, names in os.walk(site) for name in names
    ]
    problems = site_problems(files, league_ids)
    for text in problems[:20]:
        print(f"::error::[site files] {text}")
    if len(problems) > 20:
        print(f"::error::[site files] ... and {len(problems) - 20} more")
    if not problems:
        print(f"[site files] OK: {len(files)} files, {len(league_ids)} leagues")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
