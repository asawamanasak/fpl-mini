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
import copy
import datetime
import json
import os
import re
import shutil
import tarfile
import tempfile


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


def load_remap_json(raw_val: str) -> dict:
    """Load season ID remap JSON from inline text, @path, or file path and validate IDs."""
    val = str(raw_val or "").strip()
    if not val:
        return {}
    if val.startswith("@"):
        with open(val[1:].strip(), "r", encoding="utf-8") as rf:
            raw_obj = json.load(rf)
    elif os.path.isfile(val):
        with open(val, "r", encoding="utf-8") as rf:
            raw_obj = json.load(rf)
    else:
        raw_obj = json.loads(val)
    if not isinstance(raw_obj, dict):
        raise ValueError("--remap-json must decode to a JSON object mapping old IDs to new IDs or null")

    cleaned = {}
    seen_targets = set()
    for k, v in raw_obj.items():
        old_id = str(k).strip()
        if not re.fullmatch(r"\d{1,12}", old_id):
            raise ValueError(f"Invalid source league ID '{old_id}' in remap JSON")
        if v is None or str(v).strip() == "":
            cleaned[old_id] = None
        else:
            new_id = str(v).strip()
            if not re.fullmatch(r"\d{1,12}", new_id):
                raise ValueError(f"Invalid target league ID '{new_id}' for '{old_id}' in remap JSON")
            if new_id in seen_targets:
                raise ValueError(f"Duplicate target league ID '{new_id}' in remap JSON")
            seen_targets.add(new_id)
            cleaned[old_id] = new_id
    return cleaned


def league_has_minigames(entry: dict) -> bool:
    """Return True if a league configuration enables prediction/challenge/special mini-games."""
    feats = entry.get("features") if isinstance(entry, dict) else None
    if not isinstance(feats, dict):
        return False
    return bool(
        feats.get("has_bramann_prediction")
        or feats.get("has_bramann_challenge")
        or feats.get("has_shi62_special")
        or feats.get("prize_model") == "bramann_dual_prize"
    )


def build_d1_minigame_migration_sql(
    remapped_pairs: list[tuple[str, str, dict]],
    archive_season: str,
    next_season: str,
) -> str:
    """Build an idempotent D1 migration SQL script preserving minigame admin accounts across season ID changes."""
    lines = [
        f"-- FPLSaWaDiKa Season Rollover D1 Migration ({archive_season} -> {next_season})",
        "-- Preserves minigame admin accounts/passwords and admin billing notes across new FPL League IDs.",
        "-- Historical minigame GWs stay untouched under old IDs unless you uncomment the cleanup block.",
        "",
    ]
    for old_id, new_id, entry in remapped_pairs:
        if not re.fullmatch(r"\d{1,12}", old_id) or not re.fullmatch(r"\d{1,12}", new_id) or old_id == new_id:
            continue
        name = str((entry or {}).get("name") or new_id).replace("\n", " ").replace("\r", " ")
        lines.append(f"-- League {old_id} -> {new_id} ({name})")
        if league_has_minigames(entry):
            lines.extend([
                "INSERT OR IGNORE INTO league_minigame_admins (league_id, username, display_name, password_hash, enabled, password_version, created_at, updated_at)",
                f"SELECT '{new_id}', username, display_name, password_hash, enabled, password_version, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP",
                f"FROM league_minigame_admins WHERE league_id = '{old_id}';",
                f"UPDATE league_minigame_admins SET enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE league_id = '{old_id}';",
                f"DELETE FROM league_admin_sessions WHERE league_id = '{old_id}';",
                f"DELETE FROM league_admin_login_lockouts WHERE league_id = '{old_id}';",
            ])
        lines.extend([
            "INSERT OR IGNORE INTO league_admin_notes (league_id, note, updated_at)",
            f"SELECT '{new_id}', note, CURRENT_TIMESTAMP",
            f"FROM league_admin_notes WHERE league_id = '{old_id}';",
            "",
        ])
    lines.append("-- Optional cleanup of archived GW overrides (uncomment manually only after verification):")
    for old_id, new_id, entry in remapped_pairs:
        if re.fullmatch(r"\d{1,12}", old_id) and old_id != new_id and league_has_minigames(entry):
            lines.append(f"-- DELETE FROM league_minigame_gws WHERE league_id = '{old_id}';")
            lines.append(f"-- DELETE FROM league_minigame_revisions WHERE league_id = '{old_id}';")
    lines.append("")
    return "\n".join(lines)


def apply_season_id_remap(
    leagues_cfg: dict,
    remap_map: dict,
    next_season: str,
    keep_non_prize: bool = False,
    drop_unmapped_private: bool = False,
) -> tuple[dict, dict]:
    """Remap league IDs for a new season while preserving rules/features and avoiding collisions."""
    new_cfg = {}
    remapped_pairs = []
    dropped_ids = []
    mapped_targets = {str(v).strip() for v in remap_map.values() if v is not None and str(v).strip()}

    for old_id, entry in leagues_cfg.items():
        if not isinstance(entry, dict):
            continue
        old_key = str(old_id).strip()
        if old_key in remap_map:
            target = str(remap_map[old_key] or "").strip()
            if not target:
                dropped_ids.append(old_key)
                continue
            cloned = copy.deepcopy(entry)
            cloned["id"] = int(target)
            cloned["season"] = next_season
            if cloned.get("tenant_group") == f"private_{old_key}":
                cloned["tenant_group"] = f"private_{target}"
            if not keep_non_prize:
                cloned["non_prize_teams"] = []
            if target in new_cfg:
                raise ValueError(f"Target league ID collision on '{target}'")
            new_cfg[target] = cloned
            remapped_pairs.append((old_key, target, cloned))
        elif drop_unmapped_private and entry.get("visibility") == "private":
            dropped_ids.append(old_key)
        else:
            if old_key in mapped_targets:
                raise ValueError(f"Unmapped existing league ID '{old_key}' collides with remap target '{old_key}'")
            cloned = copy.deepcopy(entry)
            cloned["season"] = next_season
            new_cfg[old_key] = cloned

    active_showcase = [
        (k, v) for k, v in new_cfg.items()
        if str(v.get("visibility") or "showcase") != "private"
        and str(v.get("status") or "active").lower() not in ("paused", "archived")
    ]
    if active_showcase and not any(bool(v.get("is_default")) for _, v in active_showcase):
        active_showcase[0][1]["is_default"] = True

    return new_cfg, {
        "remapped_pairs": remapped_pairs,
        "dropped_ids": dropped_ids,
    }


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
    remap_map: dict | None = None,
    keep_non_prize: bool = False,
    drop_unmapped_private: bool = False,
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

    cfg_path = os.path.join(base_abs, "config", "leagues_config.json")
    existing_leagues_cfg = None
    if os.path.isfile(cfg_path):
        with open(cfg_path, "r", encoding="utf-8") as cf:
            existing_leagues_cfg = json.load(cf)

    remap_preview = None
    if remap_map and isinstance(existing_leagues_cfg, dict):
        _, remap_preview = apply_season_id_remap(
            existing_leagues_cfg,
            remap_map,
            next_season=next_season,
            keep_non_prize=keep_non_prize,
            drop_unmapped_private=drop_unmapped_private,
        )

    summary = {
        "mode": "execute" if execute else "dry_run",
        "archive_season": arch_season,
        "new_season": next_season,
        "archive_tar_path": tar_path,
        "manifest_path": manifest_path,
        "archived_items_count": len(existing_items),
        "pruned_archive_dirs": [],
        "cleared_league_entries": len(league_entries_to_remove),
        "remapped_count": len(remap_preview["remapped_pairs"]) if remap_preview else 0,
        "dropped_count": len(remap_preview["dropped_ids"]) if remap_preview else 0,
        "d1_migration_sql_path": "",
    }

    if not execute:
        print(f"[DRY-RUN] Season Rollover Plan: {arch_season} -> {next_season}")
        print(f"  Archive target : {tar_path} ({len(existing_items)} items)")
        print(f"  Keep seasons   : {max(1, int(keep_seasons))}")
        print(f"  Reset caches   : multi_fpl_data.json + {len(league_entries_to_remove)} data/leagues entries + fixtures/radar/suggestions")
        if remap_preview:
            for old_id, new_id, entry_obj in remap_preview["remapped_pairs"]:
                mg_note = " [+D1 minigame admin migration]" if league_has_minigames(entry_obj) else ""
                print(f"  Remap league   : {old_id} -> {new_id}{mg_note}")
            for d_id in remap_preview["dropped_ids"]:
                print(f"  Drop league    : {d_id}")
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

    d1_sql_path = ""
    if remap_map is not None and isinstance(existing_leagues_cfg, dict):
        new_cfg, remap_info = apply_season_id_remap(
            existing_leagues_cfg,
            remap_map,
            next_season=next_season,
            keep_non_prize=keep_non_prize,
            drop_unmapped_private=drop_unmapped_private,
        )
        cfg_dir = os.path.dirname(cfg_path)
        tmp_cfg = ""
        try:
            with tempfile.NamedTemporaryFile("w", dir=cfg_dir, prefix="leagues_config_", suffix=".tmp", delete=False, encoding="utf-8") as tf:
                tmp_cfg = tf.name
                json.dump(new_cfg, tf, indent=2, ensure_ascii=False)
                tf.write("\n")
            os.replace(tmp_cfg, cfg_path)
        except Exception:
            if tmp_cfg and os.path.exists(tmp_cfg):
                try:
                    os.remove(tmp_cfg)
                except OSError:
                    pass
            raise
        league_order = list(new_cfg.keys())

        retired_dirs = set(remap_info["dropped_ids"])
        for old_id, new_id, _ in remap_info["remapped_pairs"]:
            if old_id != new_id and old_id not in new_cfg:
                retired_dirs.add(old_id)
        for old_lid in sorted(retired_dirs):
            old_dir = os.path.join(base_abs, old_lid)
            if os.path.isdir(old_dir):
                shutil.rmtree(old_dir, ignore_errors=True)

        if remap_info["remapped_pairs"]:
            sql_text = build_d1_minigame_migration_sql(remap_info["remapped_pairs"], arch_season, next_season)
            d1_sql_path = os.path.join(target_arch_dir, "migrate_d1_minigames.sql")
            with open(d1_sql_path, "w", encoding="utf-8") as sf:
                sf.write(sql_text)
            summary["d1_migration_sql_path"] = d1_sql_path

    manifest = {
        "season": arch_season,
        "next_season": next_season,
        "archived_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "leagues_count": master_leagues_cnt,
        "snapshot_bytes": os.path.getsize(tar_path) if os.path.exists(tar_path) else 0,
        "items": existing_items,
        "d1_migration_sql_path": d1_sql_path,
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
    if summary["d1_migration_sql_path"]:
        print(f"   D1 SQL saved  : {summary['d1_migration_sql_path']}")
        print(f"   Apply D1 next : npx wrangler d1 execute fpl-database --remote --file=\"{summary['d1_migration_sql_path']}\"")
    if summary["pruned_archive_dirs"]:
        print(f"   Pruned older  : {summary['pruned_archive_dirs']}")
    print("\nNext manual checklist for new season GW1:")
    print("  1. Review/adjust monthly_schedule in config/leagues_config.json (Showcase IDs remapped if --remap-json used)")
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
    parser.add_argument("--remap-json", default="", help="JSON string or @file mapping old league IDs to new IDs or null to drop")
    parser.add_argument("--keep-non-prize", action="store_true", help="Keep non_prize_teams during ID remap (default: reset to [])")
    parser.add_argument("--drop-unmapped-private", action="store_true", help="Drop private customer leagues not listed in --remap-json")
    parser.add_argument("--execute", action="store_true", help="Actually write archive and reset live caches (default: dry-run)")
    parser.add_argument("--print-git-squash-guide", action="store_true", help="Print manual orphan-branch Git squash commands")
    args = parser.parse_args()

    remap_map = load_remap_json(args.remap_json) if args.remap_json else None

    res = run_rollover(
        base_dir=args.base_dir,
        archive_season=args.archive_season,
        new_season=args.new_season,
        archive_dir=args.archive_dir,
        keep_seasons=args.keep_seasons,
        execute=args.execute,
        remap_map=remap_map,
        keep_non_prize=bool(args.keep_non_prize),
        drop_unmapped_private=bool(args.drop_unmapped_private),
    )
    if args.print_git_squash_guide:
        print_git_squash_guide(res["archive_season"], res["new_season"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
