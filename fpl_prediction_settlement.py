#!/usr/bin/env python3
"""Shared FPL Fixtures API settlement helpers for Shi62 and Bramann prediction games."""

import json
import os
import re

AUTO_SETTLE_MIN_GW = 13

TEAM_CODE_ALIASES = {
    "BRI": "BHA",
    "CPL": "CRY",
    "FLU": "FUL",
    "SPU": "TOT",
    "WHA": "WHU",
}


def normalize_team_code(code):
    """Normalize short team codes (strip punctuation/spaces, uppercase, apply aliases)."""
    clean = re.sub(r"[^A-Za-z]", "", str(code or "")).upper()
    return TEAM_CODE_ALIASES.get(clean, clean)


def build_fixtures_results_payload(all_fixtures, teams_by_id):
    """Build deterministic, timestamp-free fixtures JSON keyed by GW string."""
    grouped = {}
    if isinstance(all_fixtures, list) and isinstance(teams_by_id, dict):
        for fx in all_fixtures:
            if not isinstance(fx, dict):
                continue
            ev = fx.get("event")
            if ev is None:
                continue
            try:
                ev_int = int(ev)
            except (TypeError, ValueError):
                continue
            home_code = normalize_team_code(teams_by_id.get(fx.get("team_h")))
            away_code = normalize_team_code(teams_by_id.get(fx.get("team_a")))
            if not home_code or not away_code:
                continue
            hs = fx.get("team_h_score")
            as_ = fx.get("team_a_score")
            item = {
                "id": int(fx.get("id") or 0),
                "home": home_code,
                "away": away_code,
                "home_score": int(hs) if hs is not None and not isinstance(hs, bool) else None,
                "away_score": int(as_) if as_ is not None and not isinstance(as_, bool) else None,
                "started": bool(fx.get("started")),
                "finished": bool(fx.get("finished")),
                "finished_provisional": bool(fx.get("finished_provisional")),
                "postponed": bool(fx.get("postponed")),
            }
            grouped.setdefault(ev_int, []).append(item)

    sorted_events = {}
    for ev_int in sorted(grouped.keys()):
        items = sorted(grouped[ev_int], key=lambda x: (x["id"], x["home"], x["away"]))
        sorted_events[str(ev_int)] = items
    return {"events": sorted_events}


def load_fixtures_index(fixtures_path=None):
    """Load data/fixtures_results.json and index fixtures by (gw_int, home, away)."""
    path = fixtures_path or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "data", "fixtures_results.json"
    )
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except Exception:
        return {}

    events = payload.get("events") if isinstance(payload, dict) else None
    if not isinstance(events, dict):
        return {}

    index = {}
    for ev_key, fx_list in events.items():
        try:
            ev_int = int(ev_key)
        except (TypeError, ValueError):
            continue
        if not isinstance(fx_list, list):
            continue
        for fx in fx_list:
            if not isinstance(fx, dict):
                continue
            h = normalize_team_code(fx.get("home"))
            a = normalize_team_code(fx.get("away"))
            if not h or not a:
                continue
            index.setdefault((ev_int, h, a), []).append(fx)
    return index


def parse_numeric_handicap(raw_hcp):
    """Parse numeric handicap string (e.g. '-0.5', '-1'), returning None on split odds ('/')."""
    if raw_hcp is None or str(raw_hcp).strip() == "":
        return 0.0
    text = str(raw_hcp).strip()
    if "/" in text:
        return None
    try:
        return float(text)
    except (TypeError, ValueError):
        return None


def fixture_left_gameweek(fixtures_index, gw_int, t1, t2):
    """True when FPL moved this match out of the gameweek.

    FPL has no "postponed" flag: it moves the match to another gameweek, or to none until a new date is set.
    So both clubs are idle in this gameweek but still play each other this season. If one of them has another
    match here, the text may simply name the wrong club, and the match keeps waiting for a person to look at it.
    """
    gw_clubs = {club for gw, home, away in fixtures_index if gw == gw_int for club in (home, away)}
    if not gw_clubs or t1 in gw_clubs or t2 in gw_clubs:
        return False
    return any({home, away} == {t1, t2} for _gw, home, away in fixtures_index)


def resolve_fixture_for_match(fixtures_index, gw_num, team1_code, team2_code):
    """Resolve single active fixture for (gw_num, team1, team2), handling swapped home/away."""
    if not fixtures_index or gw_num is None:
        return None
    t1 = normalize_team_code(team1_code)
    t2 = normalize_team_code(team2_code)
    if not t1 or not t2 or t1 == t2:
        return None

    try:
        gw_int = int(gw_num)
    except (TypeError, ValueError):
        return None

    direct = [f for f in fixtures_index.get((gw_int, t1, t2), []) if not f.get("postponed")]
    swapped = False
    candidates = direct
    if not candidates:
        candidates = [f for f in fixtures_index.get((gw_int, t2, t1), []) if not f.get("postponed")]
        swapped = bool(candidates)

    if len(candidates) != 1:
        postponed_candidates = [
            f for f in (fixtures_index.get((gw_int, t1, t2), []) + fixtures_index.get((gw_int, t2, t1), []))
            if f.get("postponed")
        ]
        if postponed_candidates or (not candidates and fixture_left_gameweek(fixtures_index, gw_int, t1, t2)):
            return {
                "done": False,
                "postponed": True,
                "provisional": False,
                "t1_score": None,
                "t2_score": None,
            }
        return None

    fx = candidates[0]
    hs = fx.get("home_score")
    as_ = fx.get("away_score")
    if swapped:
        hs, as_ = as_, hs

    has_scores = (
        isinstance(hs, int)
        and isinstance(as_, int)
        and not isinstance(hs, bool)
        and not isinstance(as_, bool)
    )
    started = bool(fx.get("started"))
    finished = bool(fx.get("finished"))
    finished_prov = bool(fx.get("finished_provisional"))
    done = bool(started and (finished or finished_prov) and has_scores)
    return {
        "done": done,
        "postponed": False,
        "provisional": bool((not finished) and finished_prov),
        "t1_score": hs if has_scores else None,
        "t2_score": as_ if has_scores else None,
    }


def evaluate_handicap_outcome(t1_score, t2_score, h1, h2):
    """Evaluate match outcome from t1/t2 goals and numeric handicaps: 'side1', 'side2', or 'draw'."""
    diff = (t1_score + h1) - (t2_score + h2)
    if abs(diff) <= 1e-9:
        return "draw"
    return "side1" if diff > 1e-9 else "side2"
