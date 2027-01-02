#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Parser and calculation engine for Shi'62 Special mini-game (League 187827).
Zero-sum peer-to-peer handicap betting pool.
"""

import os
import re
import json

from fpl_prediction_settlement import (
    AUTO_SETTLE_MIN_GW,
    evaluate_handicap_outcome,
    load_fixtures_index,
    normalize_team_code,
    parse_numeric_handicap,
    resolve_fixture_for_match,
)
from minigame_text_issues import add_issue

# Nicknames and team names only. This data is published next to money won/lost,
# so never add members' real names here (audit Med #29).
PLAYER_MAPPING = {
    "tong": {"entry_id": 1309919, "display_name": "Tong", "team_name": "amornTong"},
    "oo": {"entry_id": 837763, "display_name": "Oo", "team_name": "Oöraora Grandé"},
    "riin": {"entry_id": 2342390, "display_name": "Riin", "team_name": "Riin FC"},
    "totti": {"entry_id": 720631, "display_name": "Totti", "team_name": "Totti Toon Army"},
    "poang": {"entry_id": 1153245, "display_name": "Poang", "team_name": "The Cannon"},
    "oan": {"entry_id": 7601484, "display_name": "Oan", "team_name": "Benjamin Seskooan"},
    "sia": {"entry_id": 3508212, "display_name": "Sia", "team_name": "SiaLeela"},
    "mai": {"entry_id": 1312974, "display_name": "Mai", "team_name": "Emery's Revenge"},
    "boy": {"entry_id": 2804957, "display_name": "Boy", "team_name": "Carrickysseus"},
    "bert": {"entry_id": 4549514, "display_name": "Bert", "team_name": "Bluebert's Team"},
    "pong+": {"entry_id": 5340913, "display_name": "Pong+", "team_name": "Winwinwin"},
    "dow": {"entry_id": 5463640, "display_name": "Dow", "team_name": "Bruno Carrick"},
    "nod": {"entry_id": None, "display_name": "Nod", "team_name": "เล่นเฉพาะมินิเกม", "is_guest": True}
}

KNOWN_DISPLAY_NAMES = {info["display_name"] for info in PLAYER_MAPPING.values()}

def get_player_info(raw_name):
    clean = raw_name.lower().strip()
    # alias checks
    if clean in ("poang", "ป๋อง", "เป๋ง"):
        clean = "poang"
    elif clean in ("pong+", "pong", "โป้ง", "win", "winwinwin"):
        clean = "pong+"
    elif clean in ("boy", "ดี้"):
        clean = "boy"
    elif clean in ("sia", "เสี่ย"):
        clean = "sia"
    elif clean in ("dow", "ดาว", "bruno"):
        clean = "dow"
    elif clean in ("oo", "อู๋"):
        clean = "oo"
    elif clean in ("nod", "น็อด"):
        clean = "nod"
    elif clean in ("riin", "rin", "ริน", "warin"):
        clean = "riin"
    elif clean in ("totti", "ต็อต"):
        clean = "totti"
    elif clean in ("tong", "ต๋อง", "amorn"):
        clean = "tong"
    elif clean in ("oan", "อ้วน", "seskooan"):
        clean = "oan"
    elif clean in ("mai", "ใหม่", "rati"):
        clean = "mai"
    elif clean in ("bert", "เบิร์ท", "bluebert"):
        clean = "bert"

    if clean in PLAYER_MAPPING:
        return PLAYER_MAPPING[clean]
    
    return {
        "entry_id": None,
        "display_name": raw_name.capitalize(),
        "team_name": raw_name.capitalize()
    }

def calculate_payouts(losers, winners):
    """
    Losers pay 100 THB each.
    Winners split pool evenly in 5 THB increments (remainder distributed to first listed winners).
    If no winners or no losers, void/push: nobody loses or wins.
    """
    payouts = {}
    norm_winners = []
    seen_w = set()
    for w in winners:
        disp = get_player_info(w)["display_name"]
        if disp not in seen_w:
            seen_w.add(disp)
            norm_winners.append(disp)
    norm_losers = []
    seen_l = set()
    for l in losers:
        disp = get_player_info(l)["display_name"]
        if disp not in seen_l and disp not in seen_w:
            seen_l.add(disp)
            norm_losers.append(disp)

    if not norm_winners or not norm_losers:
        # Void / Push when either side has no participants
        for p in norm_winners + norm_losers:
            payouts[p] = {"net": 0, "status": "push"}
        return payouts, 0, "void"

    num_losers = len(norm_losers)
    pool = num_losers * 100
    num_winners = len(norm_winners)

    for l in norm_losers:
        payouts[l] = {"net": -100, "status": "lost"}

    # Base amount in increments of 5 THB
    base = (pool // (num_winners * 5)) * 5
    rem = pool - (base * num_winners)

    for w in norm_winners:
        extra = 0
        if rem >= 5:
            extra = 5
            rem -= 5
        win_amt = base + extra
        payouts[w] = {"net": win_amt, "status": "won"}

    return payouts, pool, "normal"

def normalize_gw_name(raw_name):
    if not raw_name:
        return ""
    s = raw_name.strip()
    upper = s.upper()
    if upper == "COMMU" or "COMMU" in upper:
        return "GW1 (Commu)"
    m = re.match(r'^[Ww]\s*(\d+)', s)
    if m:
        return f"GW{m.group(1)}"
    m2 = re.match(r'^[Gg][Ww]\s*(\d+)', s)
    if m2:
        return f"GW{m2.group(1)}"
    return s

def format_match_title(raw_title, tournament=None):
    """
    Format match header to display with 'vs' and odds/handicap in parentheses,
    e.g. 'MCI -2 v IPS' -> 'MCI (-2) vs IPS', 'EVE v CHE -0.5' -> 'EVE vs CHE (-0.5)', 'BRE v LIV' -> 'BRE vs LIV'
    """
    if not raw_title:
        return ""
    clean_title = raw_title.strip()
    m_tour = re.match(r'^\[(.*?)\]\s*', clean_title)
    if m_tour:
        tournament = m_tour.group(1)
        clean_title = clean_title[m_tour.end():].strip()

    # Trailing score check (e.g. ' 2:0' or ' 2-0')
    m_score = re.search(r'\s+(\d+[:\-]\d+)\s*$', clean_title)
    score_str = ""
    if m_score:
        score_str = f" ({m_score.group(1)})"
        clean_title = clean_title[:m_score.start()].strip()

    parts = re.split(r'\s+[vV:]\s+|\s*:\s*|\s+[vV][sS]\s+', clean_title)
    if len(parts) != 2:
        res = f"[{tournament}] {clean_title}" if tournament else clean_title
        return res + score_str

    def parse_side(side_str):
        s = side_str.strip()
        m_paren = re.search(r'\(([+-]?\d+(?:\.\d+)?(?:/[+-]?\d+(?:\.\d+)?)?)\)\s*$', s)
        if m_paren:
            hcp = m_paren.group(1)
            s = s[:m_paren.start()].strip()
        else:
            m_hcp = re.search(r'([+-]?\d+(?:\.\d+)?(?:/[+-]?\d+(?:\.\d+)?)?)\s*$', s)
            hcp = None
            if m_hcp:
                hcp = m_hcp.group(1)
                s = s[:m_hcp.start()].strip()
        m_team = re.search(r'([A-Za-z]+)', s)
        team = m_team.group(1).upper() if m_team else s
        return team, hcp

    t1, h1 = parse_side(parts[0])
    t2, h2 = parse_side(parts[1])

    s1 = f"{t1} ({h1})" if h1 else t1
    s2 = f"{t2} ({h2})" if h2 else t2
    base = f"{s1} vs {s2}{score_str}"
    if tournament:
        return f"[{tournament}] {base}"
    return base

def strip_invisible_chars(val):
    return re.sub(r'[\u200B-\u200D\uFEFF\u2060\u00AD]', '', str(val or '')).replace('\u00A0', ' ')


def parse_shi62_file(file_path, fixtures_path=None, min_auto_gw=AUTO_SETTLE_MIN_GW, issues=None):
    """Pass a list as `issues` to collect text problems that could settle money the wrong way."""
    if not os.path.exists(file_path):
        return None

    fixtures_index = load_fixtures_index(fixtures_path)

    with open(file_path, "r", encoding="utf-8") as f:
        lines = [strip_invisible_chars(l).strip() for l in f.readlines()]

    gameweeks = []
    current_gw_name = None
    current_gw_matches = []
    current_match = None

    def report(code, line_num, token):
        add_issue(issues, code, line_num, normalize_gw_name(current_gw_name), token)

    # Helper to resolve display label for match options (e.g. BRE, draw, LIV instead of B, d, L)
    def resolve_option_labels(match):
        if not match:
            return
        title = match.get("title", "")
        clean_title = re.sub(r'^\[.*?\]\s*', '', title)
        clean_title = re.sub(r'\s*\(\d+[:\-]\d+\)\s*$', '', clean_title)
        parts = re.split(r'\s+[vV:]\s+|\s*:\s*|\s+[vV][sS]\s+', clean_title)
        home_team = ""
        away_team = ""
        if len(parts) >= 2:
            t1_m = re.search(r'([A-Za-z]+)', parts[0])
            t2_m = re.search(r'([A-Za-z]+)', parts[1])
            home_team = t1_m.group(1).upper() if t1_m else parts[0].strip()
            away_team = t2_m.group(1).upper() if t2_m else parts[1].strip()

        total_opts = len(match["options"])
        for idx, opt in enumerate(match["options"]):
            raw_lbl = opt.get("label", "")
            raw_up = raw_lbl.upper().strip()
            raw_clean = raw_lbl.lower().strip()
            matches_home = bool(home_team and home_team.startswith(raw_up))
            matches_away = bool(away_team and away_team.startswith(raw_up))
            if raw_clean in ("d", "draw", "เสมอ"):
                resolved = "draw"
            elif matches_home and matches_away:
                if total_opts == 2:
                    resolved = home_team if idx == 0 else away_team
                elif total_opts == 3:
                    resolved = home_team if idx == 0 else ("draw" if idx == 1 else away_team)
                else:
                    resolved = home_team if idx == 0 else away_team
            elif matches_home:
                resolved = home_team
            elif matches_away:
                resolved = away_team
            elif total_opts == 2:
                resolved = home_team if idx == 0 else away_team
            elif total_opts == 3:
                resolved = home_team if idx == 0 else ("draw" if idx == 1 else away_team)
            else:
                resolved = raw_lbl
            opt["raw_label"] = raw_lbl
            opt["label"] = resolved

    def parse_title_teams_handicaps(title):
        clean_title = re.sub(r'^\[.*?\]\s*', '', str(title or '').strip())
        clean_title = re.sub(r'\s*\(\d+[:\-]\d+\)\s*$', '', clean_title).strip()
        parts = re.split(r'\s+vs\s+', clean_title, flags=re.IGNORECASE)
        if len(parts) != 2:
            return None, None, None, None

        def parse_side(side_str):
            s = side_str.strip()
            h_raw = ''
            m_paren = re.search(r'\(([^)]+)\)\s*$', s)
            if m_paren:
                h_raw = m_paren.group(1).strip()
                s = s[:m_paren.start()].strip()
            else:
                m_hcp = re.search(r'([+-]?\d+(?:\.\d+)?(?:/[+-]?\d+(?:\.\d+)?)?)\s*$', s)
                if m_hcp:
                    h_raw = m_hcp.group(1).strip()
                    s = s[:m_hcp.start()].strip()
            if h_raw and not h_raw.startswith(('-', '+')) and h_raw != '0':
                h_raw = '-' + h_raw
            return normalize_team_code(s), parse_numeric_handicap(h_raw)

        t1, h1 = parse_side(parts[0])
        t2, h2 = parse_side(parts[1])
        return t1, h1, t2, h2

    # Helper to finalize match
    def finalize_match(match, gw_name=None):
        if not match:
            return None
        # The competition belongs to this match. A later "UCL" heading must not change it.
        tournament = match.pop("_tournament")
        line_num = match.pop("_line")
        resolve_option_labels(match)
        if not 2 <= len(match["options"]) <= 3:
            report("option_count", line_num, match["title"])
        win_count = sum(1 for opt in match["options"] if opt["is_win"])
        has_manual_win = win_count == 1
        if win_count > 1:
            report("multiple_winners", line_num, match["title"])
            for opt in match["options"]:
                opt["is_win"] = False
        seen_names, repeated_names = set(), {}
        for opt in match["options"]:
            for disp in dict.fromkeys(get_player_info(n)["display_name"] for n in opt["names"]):
                if disp in seen_names:
                    repeated_names[disp] = True
                seen_names.add(disp)
        for disp in repeated_names:
            report("same_player_both_sides", line_num, disp)
        is_postponed_match = False
        if win_count:
            match["settled_by"] = "manual"
        else:
            m_gw = re.match(r'^GW(\d+)$', str(gw_name or ''), re.IGNORECASE)
            gw_num = int(m_gw.group(1)) if m_gw else None
            if gw_num is not None and gw_num >= min_auto_gw and not tournament and not str(match.get("title") or "").startswith("["):
                t1, h1, t2, h2 = parse_title_teams_handicaps(match.get("title", ""))
                fx = resolve_fixture_for_match(fixtures_index, gw_num, t1, t2) if t1 and t2 else None
                if fx and fx.get("postponed"):
                    match["settled_by"] = "postponed"
                    is_postponed_match = True
                elif fx and fx["done"] and h1 is not None and h2 is not None:
                    match["score"] = f"{fx['t1_score']}-{fx['t2_score']}"
                    match["score_provisional"] = fx["provisional"]
                    match["settled_by"] = "fpl_api"
                    outcome = evaluate_handicap_outcome(fx["t1_score"], fx["t2_score"], h1, h2)
                    target = t1 if outcome == "side1" else (t2 if outcome == "side2" else "draw")
                    for opt in match["options"]:
                        opt_lbl = str(opt.get("label") or "")
                        if target == "draw":
                            if opt_lbl == "draw":
                                opt["is_win"] = True
                        elif opt_lbl != "draw" and normalize_team_code(opt_lbl) == target:
                            opt["is_win"] = True
                elif fx and not fx["done"]:
                    match["settled_by"] = "pending"
                else:
                    match["settled_by"] = "pending" if (fx is None or h1 is None or h2 is None) else "manual"
            elif tournament or str(match.get("title") or "").startswith("["):
                # Cup results are entered by hand: until then the match is waiting, not cancelled
                match["settled_by"] = "pending"
            else:
                match["settled_by"] = "manual"

        winners = []
        losers = []
        has_winning_box = False
        winning_option = None

        for opt in match["options"]:
            if opt["is_win"]:
                has_winning_box = True
                winning_option = opt["label"]
                winners.extend(opt["names"])
            else:
                losers.extend(opt["names"])

        payouts, pool, status = calculate_payouts(losers, winners)
        if not has_manual_win:
            if is_postponed_match:
                status = "postponed"
            elif match.get("settled_by") == "pending":
                status = "pending"
        match["winning_option"] = winning_option
        match["pool"] = pool
        match["status"] = status
        match["winners"] = winners
        match["losers"] = losers
        match["payouts"] = payouts
        return match

    # Helper to finalize gameweek
    def finalize_gw(gw_name, matches):
        if not gw_name or not matches:
            return None
        
        # Calculate GW summary
        gw_player_stats = {}
        total_gw_pool = 0

        for m in matches:
            if m.get("status") in ("pending", "postponed"):
                continue
            total_gw_pool += m["pool"]
            for opt in m["options"]:
                for name in opt["names"]:
                    p_info = get_player_info(name)
                    disp = p_info["display_name"]
                    if disp not in gw_player_stats:
                        gw_player_stats[disp] = {
                            "player": p_info,
                            "matches": 0,
                            "won": 0,
                            "lost": 0,
                            "push": 0,
                            "won_amount": 0,
                            "lost_amount": 0,
                            "net": 0
                        }

            for p_name, p_res in m["payouts"].items():
                p_info = get_player_info(p_name)
                disp = p_info["display_name"]
                st = gw_player_stats[disp]
                st["matches"] += 1
                if p_res["status"] == "won":
                    st["won"] += 1
                elif p_res["status"] == "lost":
                    st["lost"] += 1
                elif p_res["status"] == "push":
                    st["push"] += 1
                if p_res["net"] > 0:
                    st["won_amount"] += p_res["net"]
                elif p_res["net"] < 0:
                    st["lost_amount"] += abs(p_res["net"])
                st["net"] += p_res["net"]

        # Sort GW summary descending by net
        sorted_stats = sorted(
            gw_player_stats.values(),
            key=lambda x: (x["net"], x["won"]),
            reverse=True
        )

        return {
            "name": gw_name,
            "matches": matches,
            "total_pool": total_gw_pool,
            "summary": sorted_stats
        }

    def push_current_gw():
        nonlocal current_match, current_gw_matches
        if current_match:
            current_gw_matches.append(finalize_match(current_match, current_gw_name))
            current_match = None
        if current_gw_name and current_gw_matches:
            gw_name = normalize_gw_name(current_gw_name)
            seen_idx = next((n for n, g in enumerate(gameweeks) if g["name"] == gw_name), None)
            if seen_idx is None:
                gameweeks.append(finalize_gw(gw_name, current_gw_matches))
            else:
                gameweeks[seen_idx] = finalize_gw(gw_name, gameweeks[seen_idx]["matches"] + current_gw_matches)
        current_gw_matches = []

    i = 0
    current_tournament = None
    while i < len(lines):
        line = lines[i]
        if not line:
            i += 1
            continue

        upper_line = line.upper()

        # Check for tournament category header (e.g. "UCL", "EPL", "FA CUP", "CARABAO")
        if upper_line in ("UCL", "EPL", "FA CUP", "CARABAO"):
            if upper_line == "EPL":
                current_tournament = None
            else:
                current_tournament = upper_line
            i += 1
            continue

        # Check for GW header (e.g. W8, GW8, W7, GW6, W5, GW4, GW3, GW2, W1, Commu)
        is_gw_header = False
        if (bool(re.match(r'^(?:GW|W)\s*\d+\b', upper_line)) or upper_line == "COMMU") and len(line) <= 8 and not (':' in line or ' v ' in line.lower()):
            is_gw_header = True

        if is_gw_header:
            norm_name = normalize_gw_name(line)
            # If same GW header is repeated in the same section, continue
            if current_gw_name and norm_name == normalize_gw_name(current_gw_name):
                if current_match or current_gw_matches:
                    report("duplicate_gw", i + 1, norm_name)
                i += 1
                continue

            # Check if this is "Commu" right under "W1" or similar
            if upper_line == "COMMU" and current_gw_name in ("W1", "GW1") and len(current_gw_matches) == 0:
                current_gw_name = "GW1 (Commu)"
                i += 1
                continue

            push_current_gw()
            current_gw_name = norm_name
            current_tournament = None
            if any(g["name"] == norm_name for g in gameweeks):
                report("duplicate_gw", i + 1, norm_name)
            i += 1
            continue

        # Check for match title: e.g. "EVE v CHE -0.5", "ARS : MCI", "BRE v LIV", "MCI -2 v IPS"
        # Match headers contain ' v ' or ' vs ' or ' : ' and do NOT start with an option prefix like 'A.' or 'd.' or 'CHE /'
        is_match_header = (' v ' in line.lower() or ' vs ' in line.lower() or ' : ' in line.lower()) and not re.match(r'^[A-Za-z]{1,4}[\.\:\/]\s*', line)
        if is_match_header:
            if not current_gw_name:
                current_gw_name = "GW15"
                report("missing_gw_header", i + 1, format_match_title(line, tournament=current_tournament))
            if current_match:
                current_gw_matches.append(finalize_match(current_match, current_gw_name))
                current_match = None

            current_match = {
                "title": format_match_title(line, tournament=current_tournament),
                "raw_title": line,
                "options": [],
                "_tournament": current_tournament,
                "_line": i + 1
            }
            i += 1
            continue

        # Otherwise, it's a bet option line: e.g. "E. Dow Totti", "C. Nod, Oo✅", "d. poang", "A: Dow✅", "CHE / Nod Boy"
        if current_match:
            is_win = "✅" in line
            cleaned = line.replace("✅", "").strip()
            parts = re.split(r'[\.\:\/]\s*', cleaned, maxsplit=1)
            opt_label = parts[0].strip()
            names_raw = parts[1].strip() if len(parts) > 1 else ""
            
            # Extract player names
            names = []
            for n in re.split(r'[, ]+', names_raw):
                n = n.strip()
                if n:
                    names.append(n)
                    if get_player_info(n).get("display_name") not in KNOWN_DISPLAY_NAMES:
                        report("unknown_name", i + 1, n)

            current_match["options"].append({
                "label": opt_label,
                "raw_text": line,
                "names": names,
                "is_win": is_win
            })

        i += 1

    # End of file cleanups
    push_current_gw()
    if issues is not None:
        issues.sort(key=lambda x: x["line"])

    # Sort gameweeks descending (GW7, GW6, GW5, GW4, GW3, GW2, GW1, GW1 (Commu))
    def get_gw_sort_key(g):
        name = g["name"]
        if "COMMU" in name.upper():
            return (1, 0)
        m = re.match(r'GW(\d+)', name, re.IGNORECASE)
        if m:
            return (int(m.group(1)), 1)
        return (0, 0)

    gameweeks.sort(key=get_gw_sort_key, reverse=True)

    # Compute Overall Season Cumulative Standings
    cumulative = {}
    total_season_turnover = 0
    total_season_matches = 0

    for gw in gameweeks:
        total_season_turnover += gw["total_pool"]
        total_season_matches += len(gw["matches"])
        for p_stat in gw["summary"]:
            disp = p_stat["player"]["display_name"]
            if disp not in cumulative:
                cumulative[disp] = {
                    "player": p_stat["player"],
                    "matches": 0,
                    "won": 0,
                    "lost": 0,
                    "push": 0,
                    "total_won_amount": 0,
                    "total_lost_amount": 0,
                    "net": 0
                }
            c = cumulative[disp]
            c["matches"] += p_stat["matches"]
            c["won"] += p_stat["won"]
            c["lost"] += p_stat["lost"]
            c["push"] += p_stat["push"]
            c["net"] += p_stat["net"]
            c["total_won_amount"] += p_stat.get("won_amount", p_stat["net"] if p_stat["net"] > 0 else 0)
            c["total_lost_amount"] += p_stat.get("lost_amount", abs(p_stat["net"]) if p_stat["net"] < 0 else 0)

    # Calculate win rate and sort cumulative
    cumulative_list = []
    for c in cumulative.values():
        total_decided = c["won"] + c["lost"]
        c["win_rate"] = round((c["won"] / total_decided * 100), 1) if total_decided > 0 else 0.0
        cumulative_list.append(c)

    cumulative_list.sort(key=lambda x: (x["net"], x["win_rate"], x["won"]), reverse=True)
    for rank, c in enumerate(cumulative_list, 1):
        c["rank"] = rank

    return {
        "league_id": 187827,
        "title": "Shi'62 Special",
        "description": "มินิเกมทายผลบอลพรีเมียร์ลีกสุดมันส์ประจำสัปดาห์ (แทงผิดเสียขาละ 100 คนถูกหารเงินรางวัล)",
        "total_season_matches": total_season_matches,
        "total_season_turnover": total_season_turnover,
        "cumulative_standings": cumulative_list,
        "gameweeks": gameweeks
    }

if __name__ == "__main__":
    result = parse_shi62_file("config/shi62_special.txt")
    print("Parsed GWs:", len(result["gameweeks"]))
    for gw in result["gameweeks"]:
        print(f"GW {gw['name']}: {len(gw['matches'])} matches, Pool: {gw['total_pool']} THB")
        for s in gw["summary"]:
            print(f"  {s['player']['display_name']}: {s['net']:+d} THB ({s['won']}W {s['lost']}L {s['push']}P)")
    print("\n--- Cumulative Standings ---")
    for c in result["cumulative_standings"]:
        print(f"#{c['rank']} {c['player']['display_name']} ({c['player']['team_name']}): {c['net']:+d} THB | {c['won']}W-{c['lost']}L ({c['win_rate']}%)")
    print("\nZero-sum check total net across all players:", sum(c['net'] for c in result["cumulative_standings"]))
