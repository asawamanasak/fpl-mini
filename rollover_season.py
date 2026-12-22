#!/usr/bin/env python3
"""
FPLSaWaDiKa — 1-Season Retention & Yearly Season Rollover CLI

Archives the completed season into an external/ignored compressed snapshot under
`archives/seasons/<slug>/`, enforces 1-season archive retention (--keep-seasons 1),
and cleanly resets live caches (multi_fpl_data.json + data/leagues/* + predictions/data caches)
so GW1 of the new FPL season starts with zero stale teams, scores, or chunk files.

Defaults to DRY-RUN mode; pass --execute to write changes.
"""

import argparse
import datetime
import json
import os
import shutil
import tarfile


BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def detect_archive_season(base_dir: str) -> str:
    master_path = os.path.join(base_dir, "multi_fpl_data.json")
    try:
        if os.path.exists(master_path):
            with open(master_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            s = str(data.get("season") or "").strip()
            if s:
                return s
    except Exception:
        pass
    return "2026/27"


def increment_season_label(season_str: str) -> str:
    s = str(season_str or "").strip()
    if "/" in s:
        head = s.split("/", 1)[0].strip()
        if head.isdigit() and len(head) == 4:
            next_start = int(head) + 1
            return f"{next_start}/{str(next_start + 1)[-2:]}"
    y = datetime.datetime.now(datetime.timezone.utc).year
    return f"{y}/{str(y + 1)[-2:]}"


def season_slug(season_str: str) -> str:
    return "".join(ch if ch.isalnum() or ch in ("-", "_") else "-" for ch in str(season_str or "unknown")).strip("-") or "unknown"


def print_git_squash_guide(archive_season: str, new_season: str) -> None:
    slug = season_slug(archive_season)
    print("\n--- Optional Annual Git History Squash Guide (Run Manually Only If Repo > 500MB) ---")
    print("  git tag -f season-" + slug + " main")
    print("  git push origin season-" + slug)
    print("  git checkout --orphan clean-" + season_slug(new_season))
    print("  git add -A")
    print(f'  git commit -m "chore(season): initialize {new_season} clean season history"')
    print(f"  git branch -M main && git push -f origin main")
    print("-------------------------------------------------------------------------------------\n")


def run_rollover(
    base_dir: str,
    archive_season: str = "",
    new_season: str = "",
    archive_dir: str = "",
    keep_seasons: int = 1,
    execute: bool = False,
) -> dict:
    base_abs = os.path.abspath(base_dir)
    arch_season = str(archive_season or detect_archive_season(base_abs)).strip()
    next_season = str(new_season or increment_season_label(arch_season)).strip()
    arch_root = os.path.abspath(archive_dir) if archive_dir else os.path.join(base_abs, "archives", "seasons")
    slug = season_slug(arch_season)
    target_arch_dir = os.path.join(arch_root, slug)
    tar_path = os.path.join(target_arch_dir, "season_snapshot.tar.gz")
    manifest_path = os.path.join(target_arch_dir, "manifest.json")

    cup_files = []
    data_root_abs = os.path.join(base_abs, "data")
    if os.path.isdir(data_root_abs):
        for fname in sorted(os.listdir(data_root_abs)):
            if fname.startswith("cup_opponents_") and fname.endswith(".json"):
                cup_files.append(fname)

    candidates = [
        "multi_fpl_data.json",
        os.path.join("config", "leagues_config.json"),
        os.path.join("config", "shi62_special.txt"),
        os.path.join("config", "bramann_prediction.txt"),
        os.path.join("config", "bramann_challenge.json"),
        os.path.join("data", "admin_summary.json"),
        os.path.join("data", "fixtures_results.json"),
        os.path.join("data", "players.json"),
        os.path.join("data", "radar.json"),
        os.path.join("data", "transfer_suggestions.json"),
        os.path.join("data", "shi62_special.json"),
        os.path.join("data", "bramann_prediction.json"),
        os.path.join("data", "bramann_challenge.json"),
        os.path.join("data", "leagues"),
    ] + [os.path.join("data", cf) for cf in cup_files]
    existing_items = [rel for rel in candidates if os.path.exists(os.path.join(base_abs, rel))]

    leagues_dir = os.path.join(base_abs, "data", "leagues")
    league_entries_to_remove = []
    if os.path.isdir(leagues_dir):
        for name in sorted(os.listdir(leagues_dir)):
            league_entries_to_remove.append(os.path.join(leagues_dir, name))

    reset_files = [
        os.path.join(base_abs, "data", "fixtures_results.json"),
        os.path.join(base_abs, "data", "players.json"),
        os.path.join(base_abs, "data", "radar.json"),
        os.path.join(base_abs, "data", "transfer_suggestions.json"),
        os.path.join(base_abs, "data", "admin_summary.json"),
        os.path.join(base_abs, "data", "shi62_special.json"),
        os.path.join(base_abs, "data", "bramann_prediction.json"),
        os.path.join(base_abs, "data", "bramann_challenge.json"),
    ] + [os.path.join(base_abs, "data", cf) for cf in cup_files]

    summary = {
        "mode": "execute" if execute else "dry_run",
        "archive_season": arch_season,
        "new_season": next_season,
        "archive_tar_path": tar_path,
        "manifest_path": manifest_path,
        "archived_items_count": len(existing_items),
        "pruned_archive_dirs": [],
        "cleared_league_entries": len(league_entries_to_remove),
    }

    if not execute:
        print(f"[DRY-RUN] Season Rollover Plan: {arch_season} -> {next_season}")
        print(f"  Archive target : {tar_path} ({len(existing_items)} items)")
        print(f"  Keep seasons   : {max(1, int(keep_seasons))}")
        print(f"  Reset caches   : multi_fpl_data.json + {len(league_entries_to_remove)} data/leagues entries + fixtures/radar/suggestions")
        print("  Re-run with --execute to perform rollover cleanly.")
        return summary

    os.makedirs(target_arch_dir, exist_ok=True)
    with tarfile.open(tar_path, "w:gz") as tf:
        for rel in existing_items:
            full_p = os.path.join(base_abs, rel)
            tf.add(full_p, arcname=rel)

    master_leagues_cnt = 0
    master_path = os.path.join(base_abs, "multi_fpl_data.json")
    league_order = []
    if os.path.exists(master_path):
        try:
            with open(master_path, "r", encoding="utf-8") as mf:
                m_json = json.load(mf)
            master_leagues_cnt = len(m_json.get("leagues") or {})
            league_order = list(m_json.get("league_order") or [])
        except Exception:
            pass

    manifest = {
        "season": arch_season,
        "next_season": next_season,
        "archived_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "leagues_count": master_leagues_cnt,
        "snapshot_bytes": os.path.getsize(tar_path) if os.path.exists(tar_path) else 0,
        "items": existing_items,
    }
    with open(manifest_path, "w", encoding="utf-8") as mf:
        json.dump(manifest, mf, indent=2, ensure_ascii=False)
        mf.write("\n")

    keep_n = max(1, int(keep_seasons))
    if os.path.isdir(arch_root):
        season_dirs = [
            os.path.join(arch_root, d)
            for d in sorted(os.listdir(arch_root))
            if os.path.isdir(os.path.join(arch_root, d))
        ]
        season_dirs.sort(key=lambda p: (os.path.basename(p), os.path.getmtime(p)))
        while len(season_dirs) > keep_n:
            victim = season_dirs.pop(0)
            shutil.rmtree(victim, ignore_errors=True)
            summary["pruned_archive_dirs"].append(victim)

    fresh_master = {
        "season": next_season,
        "season_finished": False,
        "last_sync": "",
        "last_sync_iso": "",
        "sync_status": "ok",
        "max_gw": 0,
        "league_order": league_order,
        "next_deadline": None,
        "events_deadlines": [],
        "leagues": {},
        "transfer_suggestions": {},
    }
    with open(master_path, "w", encoding="utf-8") as mf:
        json.dump(fresh_master, mf, ensure_ascii=False, separators=(",", ":"))

    for entry_path in league_entries_to_remove:
        try:
            if os.path.isdir(entry_path):
                shutil.rmtree(entry_path)
            elif os.path.exists(entry_path):
                os.remove(entry_path)
        except OSError:
            pass
    os.makedirs(leagues_dir, exist_ok=True)

    for rf in reset_files:
        if os.path.exists(rf):
            try:
                os.remove(rf)
            except OSError:
                pass

    print(f"✅ Rolled over {arch_season} -> {next_season}")
    print(f"   Archive saved : {tar_path} ({manifest['snapshot_bytes']:,} bytes)")
    if summary["pruned_archive_dirs"]:
        print(f"   Pruned older  : {summary['pruned_archive_dirs']}")
    print("\nNext manual checklist for new season GW1:")
    print("  1. Update new FPL Classic League IDs & monthly_schedule in config/leagues_config.json")
    print("  2. Reset or update non_prize_teams / PLAYER_MAPPING (parse_bramann_games.py) / AUTO_SETTLE_MIN_GW")
    print("  3. Run: python3 sync_live_fpl.py --force && python3 update_preview.py")
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Archive completed FPL season and reset live cache for 1-season retention.")
    parser.add_argument("--archive-season", default="", help="Season label to archive (default: auto-detected from multi_fpl_data.json)")
    parser.add_argument("--new-season", default="", help="Target new season label (default: next season)")
    parser.add_argument("--archive-dir", default="", help="Archive root folder (default: archives/seasons)")
    parser.add_argument("--keep-seasons", type=int, default=1, help="Number of archived seasons to retain (default: 1)")
    parser.add_argument("--base-dir", default=BASE_DIR, help="Workspace base directory (default: repo root)")
    parser.add_argument("--execute", action="store_true", help="Actually write archive and reset live caches (default: dry-run)")
    parser.add_argument("--print-git-squash-guide", action="store_true", help="Print manual orphan-branch Git squash commands")
    args = parser.parse_args()

    res = run_rollover(
        base_dir=args.base_dir,
        archive_season=args.archive_season,
        new_season=args.new_season,
        archive_dir=args.archive_dir,
        keep_seasons=args.keep_seasons,
        execute=args.execute,
    )
    if args.print_git_squash_guide:
        print_git_squash_guide(res["archive_season"], res["new_season"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
