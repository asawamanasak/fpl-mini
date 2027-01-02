#!/usr/bin/env python3
"""
FPLSaWaDiKa — Live Accuracy Audit Against Official FPL API
For every active league in config/leagues_config.json:
- current Gameweek: score, season total and league rank against FPL, once FPL has confirmed the Gameweek
  (Tier 1: every team, Tier 2: a sample)
- past Gameweeks: every team's Gameweek scores must add up to its season total, and a few teams per league
  are compared Gameweek by Gameweek with their FPL history
While a Gameweek is still being played FPL's own numbers move, so only the past Gameweeks are compared with FPL.
The last lines say what was and was not compared.
"""

import json
import os
import sys
import urllib.request
from datetime import datetime, timezone, timedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    "Accept": "application/json",
}


def is_league_inactive(meta: dict, ict_today: str) -> tuple[bool, str]:
    st_val = str((meta or {}).get("status", "active")).strip().lower()
    if st_val in ("paused", "archived"):
        return True, st_val
    exp_val = str((meta or {}).get("expires_at", "") or "").strip()
    if len(exp_val) == 10 and exp_val[4] == "-" and exp_val[7] == "-" and exp_val.replace("-", "").isdigit() and ict_today > exp_val:
        return True, "expired"
    return False, st_val


def hydrate_tier1_results(gw_obj: dict, teams_by_id: dict) -> list[dict]:
    raw_list = (gw_obj or {}).get("results") or []
    if (gw_obj or {}).get("_rc") != 1:
        return [r for r in raw_list if isinstance(r, dict)]
    out = []
    for row in raw_list:
        if isinstance(row, dict):
            out.append(row)
        elif isinstance(row, (list, tuple)) and len(row) >= 4:
            eid = int(row[0]) if row[0] is not None else 0
            tm = teams_by_id.get(eid) or {}
            out.append({
                "entry_id": eid,
                "team_name": row[15] if len(row) > 15 and row[15] is not None else (tm.get("entry_name") or tm.get("team_name") or ""),
                "player_name": row[16] if len(row) > 16 and row[16] is not None else (tm.get("player_name") or ""),
                "points": int(row[1] or 0),
                "hits": int(row[2] or 0),
                "net_points": int(row[3] or 0),
                "captain": row[4] if len(row) > 4 else "",
                "chip": row[5] if len(row) > 5 else None,
            })
    return out


def hydrate_tier2_results(chunk: dict, teams_by_id: dict) -> list[dict]:
    raw_list = (chunk or {}).get("results") or []
    if (chunk or {}).get("_rc") != 2:
        return [r for r in raw_list if isinstance(r, dict)]
    out = []
    for row in raw_list:
        if isinstance(row, dict):
            out.append(row)
        elif isinstance(row, (list, tuple)) and len(row) >= 17:
            eid = int(row[0]) if row[0] is not None else 0
            tm = teams_by_id.get(eid) or {}
            out.append({
                "entry_id": eid,
                "entry_name": tm.get("entry_name") or tm.get("team_name") or f"Team {eid}",
                "points": int(row[5] or 0),
                "net_points": int(row[6] or 0),
                "hits": int(row[7] or 0),
                "total_points": int(row[9] or 0),
                "chip": row[11],
                "captain": row[12] if row[12] is not None else "-",
            })
    return out


def season_sum_errors(teams: list[dict], rows_by_gw: dict, joined_ids=(), current_checked: bool = True) -> list[str]:
    """Every team's Gameweek scores after hits must add up to its season total once the current GW is confirmed."""
    if not current_checked:
        return []
    sums, counts = {}, {}
    for rows in rows_by_gw.values():
        for r in rows:
            eid = int(r["entry_id"])
            sums[eid] = sums.get(eid, 0) + int(r.get("net_points") or 0)
            counts[eid] = counts.get(eid, 0) + 1
    errors = []
    for t in teams:
        eid = int(t["entry_id"])
        # A team that joined the league mid-season may have no rows for the Gameweeks before it joined
        if eid in joined_ids and counts.get(eid, 0) < len(rows_by_gw):
            continue
        if sums.get(eid, 0) != int(t.get("total_points") or 0):
            errors.append(f"{t.get('entry_name')} ({eid}): Gameweeks add up to {sums.get(eid, 0)}, season total is {t.get('total_points')}")
    return errors


def history_errors(eid: int, rows_by_gw: dict, history: dict, last_gw: int) -> list[str]:
    """Compare one team's stored score and hits with FPL's own history, Gameweek 1 to last_gw."""
    errors = []
    official = {int(h["event"]): h for h in history.get("current") or []}
    for gw in range(1, last_gw + 1):
        mine = next((r for r in rows_by_gw.get(gw, []) if int(r["entry_id"]) == eid), None)
        off = official.get(gw)
        if not mine or not off:
            continue
        local = (int(mine.get("points") or 0), int(mine.get("hits") or 0))
        fpl = (int(off.get("points") or 0), int(off.get("event_transfers_cost") or 0))
        if local != fpl:
            errors.append(f"entry {eid} GW{gw}: points/hits {local} but FPL history says {fpl}")
    return errors


def spread_sample(items: list, size: int) -> list:
    """A few items spread from the first to the last."""
    if len(items) <= size:
        return list(items)
    return [items[round(i * (len(items) - 1) / (size - 1))] for i in range(size)]


def fetch_json(url: str, timeout: int = 15) -> dict:
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    with open(os.path.join(BASE_DIR, "config", "leagues_config.json"), "r", encoding="utf-8") as f:
        cfg = json.load(f)
    with open(os.path.join(BASE_DIR, "multi_fpl_data.json"), "r", encoding="utf-8") as f:
        multi = json.load(f)

    bs = fetch_json("https://fantasy.premierleague.com/api/bootstrap-static/")
    cur_ev = next((e for e in bs.get("events", []) if e.get("is_current")), None)
    if not cur_ev:
        print("No active/current FPL Gameweek found in bootstrap-static.")
        return 0

    gw = int(cur_ev["id"])
    max_gw = int(multi.get("max_gw") or 0)
    print(f"Auditing against Official FPL GW {gw} (finished={cur_ev.get('finished')}, local max_gw={max_gw}, last_sync={multi.get('last_sync')})")
    if max_gw != gw:
        print(f"ERROR: Local max_gw ({max_gw}) != Official current GW ({gw})!")
        return 1

    total_errors = 0
    checked_leagues = 0
    unconfirmed_leagues = []  # current Gameweek not comparable with FPL yet
    history_teams = 0
    ict_today = datetime.now(timezone(timedelta(hours=7))).strftime("%Y-%m-%d")
    ev_data_checked = bool(cur_ev.get("data_checked"))
    for lid, meta in cfg.items():
        if not isinstance(meta, dict):
            continue
        inactive, inactive_reason = is_league_inactive(meta, ict_today)
        if inactive:
            print(f"  SKIP [{lid}] {meta.get('name') or lid} (status={inactive_reason})")
            continue
        checked_leagues += 1
        tier = int(meta.get("tier") or 1)
        name = meta.get("name") or lid
        league_path = os.path.join(BASE_DIR, "data", "leagues", f"{lid}.json")
        if not os.path.exists(league_path):
            print(f"  FAIL [{lid}] Missing per-league JSON: {league_path}")
            total_errors += 1
            continue
        ldata = json.load(open(league_path, "r", encoding="utf-8"))
        teams = ldata.get("teams") or []
        gw_obj = (ldata.get("gameweeks") or {}).get(str(gw)) or {}
        teams_by_id_t1 = {int(t["entry_id"]): t for t in teams if t.get("entry_id")}
        results = hydrate_tier1_results(gw_obj, teams_by_id_t1)

        joined_ids = {int(k) for k in (ldata.get("joined_teams") or {})}

        def check_past_gameweeks(rows_by_gw, current_checked, sample_size):
            """Returns the number of problems. Uses FPL history for a few teams."""
            nonlocal history_teams
            problems = season_sum_errors(teams, rows_by_gw, joined_ids, current_checked=current_checked)
            for tm in spread_sample(teams, sample_size):
                hist = fetch_json(f"https://fantasy.premierleague.com/api/entry/{int(tm['entry_id'])}/history/")
                problems += history_errors(int(tm["entry_id"]), rows_by_gw, hist, gw if current_checked else gw - 1)
                history_teams += 1
            for text in problems[:10]:
                print(f"    MISMATCH [{lid}] {text}")
            if len(problems) > 10:
                print(f"    ... and {len(problems) - 10} more")
            return len(problems)

        if tier == 2:
            # Verify GW chunk + Tier 2 Auto-Picks coverage, captain/hits integrity, and sample against FPL API
            chunk_path = os.path.join(BASE_DIR, "data", "leagues", str(lid), f"gw{gw}.json")
            if not os.path.exists(chunk_path):
                print(f"  FAIL [{lid}] Tier 2 missing chunk {chunk_path}")
                total_errors += 1
                continue
            chunk_data = json.load(open(chunk_path, "r", encoding="utf-8"))
            local_by_id = {int(t["entry_id"]): t for t in teams if t.get("entry_id")}
            for dt in (ldata.get("departed_teams") or {}).values():
                if isinstance(dt, dict) and dt.get("entry_id") and int(dt["entry_id"]) not in local_by_id:
                    local_by_id[int(dt["entry_id"])] = dt
            chunk_results_list = hydrate_tier2_results(chunk_data, local_by_id)
            chunk_res = {int(r["entry_id"]): r for r in chunk_results_list if r.get("entry_id")}

            gw_started = bool(gw_obj.get("is_started") or chunk_data.get("is_started"))
            gw_checked = bool(gw_obj.get("data_checked") or chunk_data.get("data_checked")) and ev_data_checked
            if not gw_checked:
                unconfirmed_leagues.append(str(lid))
            tier2_err = 0

            if gw_started and len(teams) <= 3000:
                picks_path = os.path.join(BASE_DIR, "data", "leagues", str(lid), f"gw{gw}_picks.json")
                if not os.path.exists(picks_path):
                    print(f"  FAIL [{lid}] Tier 2 missing auto-picks file {picks_path}")
                    total_errors += 1
                    continue
                picks_payload = json.load(open(picks_path, "r", encoding="utf-8"))
                picks_map = picks_payload.get("picks") or {}
                coverage_pct = (len(picks_map) / max(1, len(teams))) * 100.0
                if coverage_pct < 99.0:
                    tier2_err += 1
                    print(f"    FAIL [{lid}] Tier 2 picks coverage too low: {len(picks_map)}/{len(teams)} ({coverage_pct:.1f}%)")

                eligible_cap_rows = [
                    r for r in chunk_results_list
                    if not (isinstance(picks_map.get(str(r.get("entry_id"))), dict) and picks_map[str(r.get("entry_id"))].get("dnp"))
                ]
                active_with_cap = sum(
                    1 for r in eligible_cap_rows
                    if r.get("captain") not in ("-", None, "")
                )
                cap_pct = (active_with_cap / max(1, len(eligible_cap_rows))) * 100.0
                if cap_pct < 99.0:
                    tier2_err += 1
                    print(f"    FAIL [{lid}] Tier 2 captain populated too low: {active_with_cap}/{len(eligible_cap_rows)} ({cap_pct:.1f}%)")

                for r in chunk_results_list:
                    hits_v = int(r.get("hits") or 0)
                    pts_v = int(r.get("points") or 0)
                    net_v = int(r.get("net_points") or 0)
                    if hits_v < 0 or net_v != (pts_v - hits_v):
                        tier2_err += 1
                        print(f"    MISMATCH [{lid}] entry {r.get('entry_id')} math: pts={pts_v} hits={hits_v} net={net_v}")
                        break

            sample_pages = [1, 20] if len(teams) > 950 else [1]
            checked = 0
            hits_checked = 0
            for pg in sample_pages:
                off = fetch_json(f"https://fantasy.premierleague.com/api/leagues-classic/{lid}/standings/?page_standings={pg}")
                for r in off.get("standings", {}).get("results", [])[:10]:
                    eid = int(r["entry"])
                    checked += 1
                    lt = local_by_id.get(eid)
                    cr = chunk_res.get(eid)
                    if not lt or not cr:
                        tier2_err += 1
                        print(f"    MISMATCH [{lid}] entry {eid} missing in local Tier 2 files")
                        continue
                    if gw_checked:
                        if int(lt.get("total_points") or 0) != int(r.get("total") or 0) or int(cr.get("points") or 0) != int(r.get("event_total") or 0):
                            tier2_err += 1
                            print(f"    MISMATCH [{lid}] {r.get('entry_name')} ({eid}): official ev={r.get('event_total')} tot={r.get('total')} vs local gross={cr.get('points')} tot={lt.get('total_points')}")
                        if lt.get("rank") != r.get("rank"):
                            tier2_err += 1
                            print(f"    MISMATCH [{lid}] {r.get('entry_name')} ({eid}): official rank={r.get('rank')} vs local rank={lt.get('rank')}")
            # Cross-check sampled teams with non-zero hits against official /picks/ endpoint
            if gw_started and len(teams) <= 3000:
                sample_hits_rows = [r for r in chunk_results_list if int(r.get("hits") or 0) > 0][:3]
                if not sample_hits_rows:
                    sample_hits_rows = chunk_results_list[:3]
                for hr in sample_hits_rows:
                    heid = int(hr["entry_id"])
                    hpicks = fetch_json(f"https://fantasy.premierleague.com/api/entry/{heid}/event/{gw}/picks/")
                    off_chip = hpicks.get("active_chip")
                    chip_norm = str(off_chip or "").strip().lower().replace("_", "")
                    off_hits = 0 if chip_norm in ("wildcard", "freehit") else int((hpicks.get("entry_history") or {}).get("event_transfers_cost") or 0)
                    if int(hr.get("hits") or 0) != off_hits or hr.get("chip") != off_chip:
                        tier2_err += 1
                        print(f"    MISMATCH [{lid}] entry {heid} hits/chip: local=({hr.get('hits')},{hr.get('chip')}) vs official=({off_hits},{off_chip})")
                    hits_checked += 1

            t2_rows = {}
            for g in range(1, gw + 1):
                g_path = os.path.join(BASE_DIR, "data", "leagues", str(lid), f"gw{g}.json")
                if not os.path.exists(g_path):
                    tier2_err += 1
                    print(f"    FAIL [{lid}] Tier 2 missing chunk {g_path}")
                    continue
                with open(g_path, "r", encoding="utf-8") as gf:
                    t2_rows[g] = hydrate_tier2_results(json.load(gf), local_by_id)
            tier2_err += check_past_gameweeks(t2_rows, gw_checked, 5)

            if tier2_err == 0:
                cap_count = sum(1 for r in chunk_results_list if r.get("captain") not in ("-", None, ""))
                hits_count = sum(1 for r in chunk_results_list if int(r.get("hits") or 0) > 0)
                chips_count = sum(1 for r in chunk_results_list if r.get("chip"))
                print(f"  PASS [{lid} Tier 2] {name}: {len(teams)} teams, {cap_count} captains, {hits_count} hits, {chips_count} chips, sampled {checked} standings{' (score, total, rank)' if gw_checked else ' (team list only)'} + {hits_checked} live /picks")
            else:
                total_errors += tier2_err
        else:
            # Verify ALL teams in Tier 1 league against Official Standings & Live Player Points + Provisional Auto-Subs
            off_by_id = {}
            page = 1
            while True:
                off = fetch_json(f"https://fantasy.premierleague.com/api/leagues-classic/{lid}/standings/?page_standings={page}")
                for r in off.get("standings", {}).get("results", []):
                    off_by_id[int(r["entry"])] = r
                if not off.get("standings", {}).get("has_next"):
                    break
                page += 1

            res_by_id = {int(r["entry_id"]): r for r in results if r.get("entry_id")}
            squads = ldata.get("squads") or {}
            pinned_ids = {int(pid) for pid in (meta.get("pinned_teams") or []) if str(pid).isdigit()}
            t1_gw_checked = bool(gw_obj.get("data_checked")) and ev_data_checked
            if not t1_gw_checked:
                unconfirmed_leagues.append(str(lid))
            t1_err = 0
            provisional_subs_count = 0
            for t in teams:
                eid = int(t["entry_id"])
                sq = squads.get(f"{eid}_{gw}")
                rr = res_by_id.get(eid)
                off = off_by_id.get(eid)
                if sq and sq.get("dnp"):
                    continue
                if eid in pinned_ids:
                    if not sq or not rr:
                        t1_err += 1
                        print(f"    MISMATCH [{lid}] missing pinned team data for {eid}")
                    continue
                if not sq or not rr or not off:
                    t1_err += 1
                    print(f"    MISMATCH [{lid}] missing data for {eid}")
                    continue
                if any(s.get("is_provisional") for s in (sq.get("auto_subs") or [])):
                    provisional_subs_count += 1
                # Compare stored squad player raw points sum vs rr['points'] (handles compact lists & hydrated dicts)
                def _sq_pts(p):
                    return int(p[1] or 0) if isinstance(p, (list, tuple)) and len(p) > 1 else int(p.get("points") or 0)
                calc_pts = sum(_sq_pts(p) for p in sq.get("starting", []))
                if sq.get("chip") in ("bboost", "bench_boost"):
                    calc_pts += sum(_sq_pts(p) for p in sq.get("bench", []))
                if calc_pts != int(rr.get("points") or 0):
                    t1_err += 1
                    print(f"    MISMATCH [{lid}] {t.get('entry_name')} squad_sum={calc_pts} vs result.points={rr.get('points')}")
                if t1_gw_checked:
                    off_ev = int(off.get("event_total") or 0)
                    off_tot = int(off.get("total") or 0)
                    loc_ev = int(rr.get("points") or 0)
                    loc_tot = int(t.get("total_points") or 0)
                    if loc_ev != off_ev or loc_tot != off_tot:
                        t1_err += 1
                        print(
                            f"    MISMATCH [{lid}] {t.get('entry_name')} ({eid}): "
                            f"official ev={off_ev} tot={off_tot} vs local ev={loc_ev} tot={loc_tot}"
                        )
                    if t.get("rank") != off.get("rank"):
                        t1_err += 1
                        print(f"    MISMATCH [{lid}] {t.get('entry_name')} ({eid}): official rank={off.get('rank')} vs local rank={t.get('rank')}")
            t1_rows = {
                int(g): hydrate_tier1_results(obj, teams_by_id_t1)
                for g, obj in (ldata.get("gameweeks") or {}).items() if int(g) <= gw
            }
            t1_err += check_past_gameweeks(t1_rows, t1_gw_checked, 3)
            if t1_err == 0:
                note = f" ({provisional_subs_count} w/ provisional auto-sub)" if provisional_subs_count else ""
                off_note = " + FPL score, total and rank match" if t1_gw_checked else ""
                print(f"  PASS [{lid} Tier 1] {name}: {len(teams)}/{len(off_by_id)} teams synced & squad sums match{off_note}{note}")
            else:
                total_errors += t1_err

    if total_errors > 0:
        print(f"\nAUDIT FAILED with {total_errors} error(s).")
        return 1
    print(f"\nAUDIT PASSED for {checked_leagues} active league(s).")
    if unconfirmed_leagues:
        print(f"  {history_teams} sampled teams: each confirmed past Gameweek (GW 1-{max(1, gw - 1)}) equals their FPL history.")
        print(f"  NOT compared with FPL (and season-sum check deferred): current GW {gw} score, total and rank in {len(unconfirmed_leagues)} league(s), because GW {gw} is not final yet.")
    else:
        print(f"  Every team: Gameweek scores add up to the season total. {history_teams} sampled teams: each past Gameweek equals their FPL history.")
        print(f"  Current GW {gw}: score, total and rank equal FPL (Tier 1 every team, Tier 2 a sample).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
