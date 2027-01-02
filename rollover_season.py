#!/usr/bin/env python3
"""
FPLSaWaDiKa — Yearly Season Rollover CLI (full procedure: SEASON_ROLLOVER.md)

  close    Run once, after the season ends. Archives the finished season under
           archives/seasons/<slug>/, then clears live data, mini-game files and team lists.
  add-ids  Run any number of times after close, as leagues get their new FPL IDs.
           Only moves those leagues to the new season; never archives or clears anything.

Both commands are a DRY-RUN unless --execute is passed.
"""

import argparse
import copy
import datetime
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
NOT_STARTED = "รอการแข่งขัน"
MINIGAME_TEXT_FILES = ("shi62_special.txt", "bramann_prediction.txt")
MINIGAME_CHALLENGE_FILE = "bramann_challenge.json"


class RolloverError(Exception):
    """The rollover would lose or mislabel data. Nothing has been changed."""


def season_start_year(season: str) -> int:
    m = re.fullmatch(r"(\d{4})/(\d{2})", str(season or "").strip())
    if not m or (int(m.group(1)) + 1) % 100 != int(m.group(2)):
        raise RolloverError(f"Invalid season '{season}'; expected a label such as 2026/27")
    return int(m.group(1))


def next_season_label(season: str) -> str:
    start = season_start_year(season) + 1
    return f"{start}/{(start + 1) % 100:02d}"


def season_slug(season: str) -> str:
    return season.replace("/", "-")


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


def reset_league_for_new_season(entry: dict, old_season: str, new_season: str) -> dict:
    """Copy a league config without the parts that belong to last season's teams and dates."""
    cloned = copy.deepcopy(entry)
    cloned["season"] = new_season
    # FPL gives every team a new ID each season, so no team list can be carried over
    cloned["non_prize_teams"] = []
    addon = (cloned.get("features") or {}).get("weekly_addon")
    if isinstance(addon, dict):
        addon["enabled"] = False
        addon["eligible_teams"] = []
        addon.pop("excluded_teams", None)

    for phase in cloned.get("settlement_phases") or []:
        phase["status"] = NOT_STARTED
    shift = season_start_year(new_season) - season_start_year(old_season)
    for month in cloned.get("monthly_schedule") or []:
        if "status" in month:
            month["status"] = NOT_STARTED
        for key in ("month", "month_en"):
            if isinstance(month.get(key), str):
                month[key] = re.sub(r"\b20\d{2}\b", lambda m: str(int(m.group()) + shift), month[key])
    return cloned


def apply_season_id_remap(leagues_cfg: dict, remap_map: dict, next_season: str) -> tuple[dict, dict]:
    """Move the leagues in remap_map to their new IDs and next_season.

    Leagues that are not in the map keep their old season, so the sync data guard keeps refusing
    to fetch their old ID, which FPL may have given to strangers.
    """
    unknown = sorted(set(remap_map) - set(leagues_cfg))
    if unknown:
        raise RolloverError(f"League ID(s) not in config/leagues_config.json: {', '.join(unknown)}")

    new_cfg = {}
    remapped_pairs = []
    dropped_ids = []
    unmapped_ids = []
    for old_key, entry in leagues_cfg.items():
        if old_key not in remap_map:
            target, cloned = old_key, copy.deepcopy(entry)
            if entry.get("season") != next_season:
                unmapped_ids.append(old_key)
        elif remap_map[old_key] is None:
            dropped_ids.append(old_key)
            continue
        else:
            target = remap_map[old_key]
            if target == old_key:
                raise RolloverError(f"League {old_key} maps to itself; FPL gives every league a new ID each season")
            if entry.get("season") == next_season:
                raise RolloverError(f"League {old_key} is already on {next_season}. To leave {next_season}, run close first.")
            cloned = reset_league_for_new_season(entry, entry.get("season"), next_season)
            cloned["id"] = int(target)
            if cloned.get("tenant_group") == f"private_{old_key}":
                cloned["tenant_group"] = f"private_{target}"
            remapped_pairs.append((old_key, target, cloned))
        if target in new_cfg:
            raise RolloverError(f"League ID '{target}' would be used by two leagues")
        new_cfg[target] = cloned

    active_showcase = [
        v for v in new_cfg.values()
        if str(v.get("visibility") or "showcase") != "private"
        and str(v.get("status") or "active").lower() not in ("paused", "archived")
    ]
    if active_showcase and not any(bool(v.get("is_default")) for v in active_showcase):
        active_showcase[0]["is_default"] = True

    return new_cfg, {
        "remapped_pairs": remapped_pairs,
        "dropped_ids": dropped_ids,
        "unmapped_ids": unmapped_ids,
    }


def _read_json(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as exc:
        raise RolloverError(f"Cannot read {path}: {exc}") from None
    if not isinstance(data, dict):
        raise RolloverError(f"{path} is not a JSON object")
    return data


def _write_atomic(path: str, text: str) -> None:
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".rollover_", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _dump_config(cfg: dict) -> str:
    return json.dumps(cfg, indent=2, ensure_ascii=False) + "\n"


def _dump_master(master: dict) -> str:
    return json.dumps(master, ensure_ascii=False, separators=(",", ":"))


def find_archive_items(base: str) -> list[str]:
    items = ["multi_fpl_data.json", os.path.join("config", "leagues_config.json")]
    items += [os.path.join("config", name) for name in (*MINIGAME_TEXT_FILES, MINIGAME_CHALLENGE_FILE)]
    return [rel for rel in items if os.path.exists(os.path.join(base, rel))] + find_live_data(base)


def find_live_data(base: str) -> list[str]:
    """Generated season data under data/ that is archived and then removed."""
    names = [
        "admin_summary.json", "fixtures_results.json", "players.json", "radar.json", "transfer_suggestions.json",
        "shi62_special.json", "bramann_prediction.json", "bramann_challenge.json", "leagues",
    ]
    data_dir = os.path.join(base, "data")
    present = sorted(os.listdir(data_dir)) if os.path.isdir(data_dir) else []
    names += [n for n in present if n.startswith("cup_opponents_") and n.endswith(".json")]
    return [os.path.join("data", n) for n in names if n in present]


def create_archive(base: str, tar_path: str, items: list[str]) -> None:
    """Write the snapshot and read every file back before anything is deleted."""
    with tarfile.open(tar_path, "w:gz") as tf:
        for rel in items:
            tf.add(os.path.join(base, rel), arcname=rel)
    expected = set()
    for rel in items:
        full = os.path.join(base, rel)
        if os.path.isdir(full):
            expected |= {os.path.relpath(os.path.join(root, n), base) for root, _, names in os.walk(full) for n in names}
        else:
            expected.add(rel)
    with tarfile.open(tar_path, "r:gz") as tf:
        for member in tf:
            if member.isfile():
                with open(os.path.join(base, member.name), "rb") as f:
                    if tf.extractfile(member).read() != f.read():
                        raise RolloverError(f"Archive check failed for {member.name}")
                expected.discard(member.name)
    if expected:
        raise RolloverError(f"Archive is missing {len(expected)} file(s), e.g. {sorted(expected)[0]}")


def prune_archives(arch_root: str, keep_slug: str, keep_seasons: int) -> tuple[list[str], list[str]]:
    """Remove the oldest season archives. Returns (removed, kept because they are larger than the new one)."""
    def size(slug):
        path = os.path.join(arch_root, slug, "season_snapshot.tar.gz")
        return os.path.getsize(path) if os.path.exists(path) else 0

    older = sorted(d for d in os.listdir(arch_root) if re.fullmatch(r"\d{4}-\d{2}", d) and d < keep_slug)
    removed, kept = [], []
    for slug in older[:max(0, len(older) - (keep_seasons - 1))]:
        path = os.path.join(arch_root, slug)
        if size(slug) > size(keep_slug):
            kept.append(path)
            continue
        shutil.rmtree(path)
        removed.append(path)
    return removed, kept


def _write_d1_sql(target_dir: str, remapped_pairs: list, old_season: str, new_season: str) -> str:
    """Save the D1 script under a name that no earlier round has used."""
    if not remapped_pairs:
        return ""
    os.makedirs(target_dir, exist_ok=True)
    path, n = os.path.join(target_dir, "migrate_d1_minigames.sql"), 1
    while os.path.exists(path):
        n += 1
        path = os.path.join(target_dir, f"migrate_d1_minigames_{n}.sql")
    with open(path, "w", encoding="utf-8") as f:
        f.write(build_d1_minigame_migration_sql(remapped_pairs, old_season, new_season))
    return path


def _remove_league_pages(base: str, info: dict, new_cfg: dict) -> None:
    retired = info["dropped_ids"] + [old for old, _, _ in info["remapped_pairs"]]
    for lid in retired:
        if lid in new_cfg:
            continue
        for path in (os.path.join(base, lid), os.path.join(base, "data", "leagues", lid)):
            if os.path.isdir(path):
                shutil.rmtree(path)
        data_file = os.path.join(base, "data", "leagues", f"{lid}.json")
        if os.path.exists(data_file):
            os.remove(data_file)


def _print_remap(info: dict, leagues_cfg: dict, old_season: str) -> None:
    for old_id, new_id, entry in info["remapped_pairs"]:
        print(f"  New ID      : {old_id} -> {new_id} ({entry.get('name')})")
    for lid in info["dropped_ids"]:
        print(f"  Remove      : {lid} ({leagues_cfg[lid].get('name')})")
    for lid in info["unmapped_ids"]:
        print(f"  ⚠️ No new ID : {lid} ({leagues_cfg[lid].get('name')}) stays on {old_season}; the sync will not fetch it")


def _print_follow_up(new_cfg: dict, info: dict, sql_path: str) -> None:
    print("\nStill to do by hand (details in SEASON_ROLLOVER.md):")
    if sql_path:
        print(f"  - Move mini-game admin accounts in D1 with {sql_path}")
    for _, new_id, _ in info["remapped_pairs"]:
        entry = new_cfg[new_id]
        todo = ["non_prize_teams"]
        if "weekly_addon" in (entry.get("features") or {}):
            todo.append("weekly_addon (switched off: new eligible_teams, prizes, then enabled)")
        if entry.get("monthly_schedule"):
            todo.append("monthly_schedule GW ranges")
        text = json.dumps(entry, ensure_ascii=False)
        years = sorted(set(re.findall(r"20\d{2}/\d{2}", text)) - {entry["season"]})
        if years:
            todo.append(f"text that still says {', '.join(years)}")
        print(f"  - League {new_id} ({entry.get('name')}): {'; '.join(todo)}")
    if info["unmapped_ids"]:
        print(f"  - Run add-ids when FPL has the new IDs for: {', '.join(info['unmapped_ids'])}")


def close_season(
    base_dir: str,
    archive_season: str,
    remap_map: dict | None = None,
    archive_dir: str = "",
    keep_seasons: int = 1,
    allow_unmapped: bool = False,
    allow_unfinished: bool = False,
    execute: bool = False,
) -> dict:
    """Archive archive_season and start the next one. Every check runs before the first write."""
    base = os.path.abspath(base_dir)
    new_season = next_season_label(archive_season)
    if keep_seasons < 1:
        raise RolloverError("--keep-seasons must be at least 1")
    master_path = os.path.join(base, "multi_fpl_data.json")
    cfg_path = os.path.join(base, "config", "leagues_config.json")
    master, leagues_cfg = _read_json(master_path), _read_json(cfg_path)

    saved_season = str(master.get("season") or "")
    if saved_season != archive_season:
        hint = " This season is already closed; use add-ids for the remaining leagues." if saved_season == new_season else ""
        raise RolloverError(f"Saved data is for {saved_season or 'an unknown season'}, not {archive_season}.{hint}")
    remap_map = remap_map or {}
    new_cfg, info = apply_season_id_remap(leagues_cfg, remap_map, new_season)
    wrong = [lid for lid, c in leagues_cfg.items() if lid not in info["dropped_ids"] and c.get("season") != archive_season]
    if wrong:
        raise RolloverError(f"League(s) not on {archive_season} in config/leagues_config.json: {', '.join(wrong)}")
    played = sum(1 for lg in (master.get("leagues") or {}).values() if lg.get("teams") and lg.get("gameweeks"))
    if not played:
        raise RolloverError("Saved data has no gameweeks; there is nothing to archive")

    arch_root = os.path.abspath(archive_dir) if archive_dir else os.path.join(base, "archives", "seasons")
    target_dir = os.path.join(arch_root, season_slug(archive_season))
    if os.path.exists(target_dir):
        raise RolloverError(f"{target_dir} already exists and will not be overwritten. Move it away first if it is wrong.")

    items = find_archive_items(base)
    blockers = []
    if info["unmapped_ids"] and not allow_unmapped:
        blockers.append(f"{len(info['unmapped_ids'])} league(s) have no new ID. Add them to --remap-json, or confirm with --allow-unmapped.")
    if not master.get("season_finished") and not allow_unfinished:
        blockers.append(f"{archive_season} is not finished (GW {master.get('max_gw')}). Confirm with --allow-unfinished.")

    summary = {
        "mode": "execute" if execute else "dry_run", "archive_season": archive_season, "new_season": new_season,
        "archive_tar_path": os.path.join(target_dir, "season_snapshot.tar.gz"), "archived_items_count": len(items),
        "blockers": blockers, "d1_migration_sql_path": "", "pruned_archive_dirs": [], "larger_archives_kept": [], **info,
    }
    print(f"{'' if execute else '[DRY-RUN] '}Close season {archive_season} -> {new_season}")
    print(f"  Archive     : {summary['archive_tar_path']} ({len(items)} items, {played} leagues with results)")
    print("  Clear       : saved FPL data, data/leagues, and the 3 mini-game files in config/")
    _print_remap(info, leagues_cfg, archive_season)
    for text in blockers:
        print(f"  ⛔ {text}")
    if not execute:
        print("  Nothing was changed. Add --execute to do it.")
        return summary
    if blockers:
        raise RolloverError(" ".join(blockers))

    # 1. Archive first. The folder only gets its real name once every file has been read back.
    os.makedirs(arch_root, exist_ok=True)
    tmp_dir = tempfile.mkdtemp(dir=arch_root, prefix=".incomplete_")
    try:
        tmp_tar = os.path.join(tmp_dir, "season_snapshot.tar.gz")
        create_archive(base, tmp_tar, items)
        sql_name = os.path.basename(_write_d1_sql(tmp_dir, info["remapped_pairs"], archive_season, new_season))
        manifest = {
            "season": archive_season,
            "next_season": new_season,
            "archived_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "leagues_count": len(master.get("leagues") or {}),
            "snapshot_bytes": os.path.getsize(tmp_tar),
            "items": items,
        }
        with open(os.path.join(tmp_dir, "manifest.json"), "w", encoding="utf-8") as f:
            f.write(_dump_config(manifest))
        os.chmod(tmp_dir, 0o755)
        os.rename(tmp_dir, target_dir)
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
    if sql_name:
        summary["d1_migration_sql_path"] = os.path.join(target_dir, sql_name)

    # 2. Start the new season
    _write_atomic(cfg_path, _dump_config(new_cfg))
    for name in MINIGAME_TEXT_FILES:
        path = os.path.join(base, "config", name)
        if os.path.exists(path):
            _write_atomic(path, "")
    challenge_path = os.path.join(base, "config", MINIGAME_CHALLENGE_FILE)
    if os.path.exists(challenge_path):
        _write_atomic(challenge_path, _dump_config({**_read_json(challenge_path), "gameweeks": []}))
    _write_atomic(master_path, _dump_master({
        "season": new_season,
        "season_finished": False,
        "last_sync": "",
        "last_sync_iso": "",
        "sync_status": "ok",
        "max_gw": 0,
        "league_order": list(new_cfg),
        "next_deadline": None,
        "events_deadlines": [],
        "leagues": {},
        "transfer_suggestions": {},
    }))
    for rel in find_live_data(base):
        full = os.path.join(base, rel)
        if os.path.isdir(full):
            shutil.rmtree(full)
        else:
            os.remove(full)
    os.makedirs(os.path.join(base, "data", "leagues"), exist_ok=True)
    _remove_league_pages(base, info, new_cfg)

    # 3. Old archives go last, once the new one is known to be good
    removed, kept = prune_archives(arch_root, season_slug(archive_season), keep_seasons)
    summary.update({"pruned_archive_dirs": removed, "larger_archives_kept": kept})

    print(f"✅ Closed {archive_season}. Archive: {manifest['snapshot_bytes']:,} bytes, every file checked")
    for path in removed:
        print(f"   Removed older archive: {path}")
    for path in kept:
        print(f"   Kept older archive because it is larger than the new one: {path}")
    _print_follow_up(new_cfg, info, summary["d1_migration_sql_path"])
    return summary


def add_league_ids(base_dir: str, remap_map: dict, archive_dir: str = "", execute: bool = False) -> dict:
    """Move more leagues to the season that close already started. Archives and other leagues stay untouched."""
    base = os.path.abspath(base_dir)
    master_path = os.path.join(base, "multi_fpl_data.json")
    cfg_path = os.path.join(base, "config", "leagues_config.json")
    master, leagues_cfg = _read_json(master_path), _read_json(cfg_path)
    if not remap_map:
        raise RolloverError("--remap-json has no leagues")
    new_season = str(master.get("season") or "")
    start = season_start_year(new_season)
    old_season = f"{start - 1}/{start % 100:02d}"
    new_cfg, info = apply_season_id_remap(leagues_cfg, remap_map, new_season)
    for lid in remap_map:
        season = leagues_cfg[lid].get("season")
        if season == new_season:
            raise RolloverError(f"League {lid} is already on {new_season}, so add-ids will not remove it")
        if season != old_season:
            raise RolloverError(f"League {lid} is on {season}, but saved data is for {new_season}. Run close for {season} first.")

    summary = {"mode": "execute" if execute else "dry_run", "new_season": new_season, "d1_migration_sql_path": "", **info}
    print(f"{'' if execute else '[DRY-RUN] '}Add new league IDs for {new_season}")
    _print_remap(info, leagues_cfg, old_season)
    if not execute:
        print("  Nothing was changed. Add --execute to do it.")
        return summary

    arch_root = os.path.abspath(archive_dir) if archive_dir else os.path.join(base, "archives", "seasons")
    summary["d1_migration_sql_path"] = _write_d1_sql(
        os.path.join(arch_root, season_slug(old_season)), info["remapped_pairs"], old_season, new_season
    )
    _write_atomic(cfg_path, _dump_config(new_cfg))
    master["league_order"] = list(new_cfg)
    master["leagues"] = {k: v for k, v in (master.get("leagues") or {}).items() if k in new_cfg}
    _write_atomic(master_path, _dump_master(master))
    _remove_league_pages(base, info, new_cfg)
    print(f"✅ Updated {len(remap_map)} league(s) for {new_season}")
    _print_follow_up(new_cfg, info, summary["d1_migration_sql_path"])
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Yearly season rollover. Read SEASON_ROLLOVER.md first.")
    sub = parser.add_subparsers(dest="command", required=True)
    close = sub.add_parser("close", help="Archive the finished season and clear live data (once per season)")
    close.add_argument("--archive-season", required=True, help="Season being closed, e.g. 2026/27")
    close.add_argument("--remap-json", default="", help="JSON or @file: old league ID -> new ID, or null to remove the league")
    close.add_argument("--allow-unmapped", action="store_true", help="Confirm that leagues without a new ID wait for add-ids")
    close.add_argument("--allow-unfinished", action="store_true", help="Confirm closing a season that has not finished")
    close.add_argument("--keep-seasons", type=int, default=1, help="Number of archived seasons to keep (default: 1)")
    add = sub.add_parser("add-ids", help="Move more leagues to the new season after close (repeatable)")
    add.add_argument("--remap-json", required=True, help="JSON or @file: old league ID -> new ID, or null to remove the league")
    for cmd in (close, add):
        cmd.add_argument("--archive-dir", default="", help="Archive root folder (default: archives/seasons)")
        cmd.add_argument("--base-dir", default=BASE_DIR, help="Workspace base directory (default: repo root)")
        cmd.add_argument("--execute", action="store_true", help="Write the changes (default: dry-run)")
    args = parser.parse_args()

    try:
        remap_map = load_remap_json(args.remap_json)
        if args.command == "close":
            close_season(
                args.base_dir, args.archive_season.strip(), remap_map, archive_dir=args.archive_dir,
                keep_seasons=args.keep_seasons, allow_unmapped=args.allow_unmapped,
                allow_unfinished=args.allow_unfinished, execute=args.execute,
            )
        else:
            add_league_ids(args.base_dir, remap_map, archive_dir=args.archive_dir, execute=args.execute)
    except (RolloverError, ValueError, OSError) as exc:
        print(f"⛔ {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
