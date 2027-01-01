#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Parser and calculation engine for Bramann League (League 5349) mini-games:
1. Bramann Prediction (ทายผล)
2. Bramann Challenge (ท้าชน)
"""

import os
import re
import json

from fpl_prediction_settlement import (
    AUTO_SETTLE_MIN_GW,
    evaluate_handicap_outcome,
    load_fixtures_index,
    parse_numeric_handicap,
    resolve_fixture_for_match,
)
from minigame_text_issues import add_issue

# Nicknames and team names only. This data is published next to money won/lost,
# so never add members' real names here (audit Med #29).
PLAYER_MAPPING = {
    "jrj": {"entry_id": 1154605, "display_name": "jrj", "team_name": "67"},
    "jrjl": {"entry_id": 1154605, "display_name": "jrj", "team_name": "67"},
    "67": {"entry_id": 1154605, "display_name": "jrj", "team_name": "67"},
    "anuth": {"entry_id": 226, "display_name": "Anuth", "team_name": "van Xke"},
    "van": {"entry_id": 226, "display_name": "Anuth", "team_name": "van Xke"},
    "oak": {"entry_id": 7501, "display_name": "Oak", "team_name": "BMFC™"},
    "bmfc": {"entry_id": 7501, "display_name": "Oak", "team_name": "BMFC™"},
    "oo": {"entry_id": 837763, "display_name": "Oo", "team_name": "Oöraora Grandé"},
    "ooraola": {"entry_id": 837763, "display_name": "Oo", "team_name": "Oöraora Grandé"},
    "auau": {"entry_id": 2160906, "display_name": "HereAu", "team_name": "HereAu"},
    "hereau": {"entry_id": 2160906, "display_name": "HereAu", "team_name": "HereAu"},
    "hong": {"entry_id": 1151793, "display_name": "Hong", "team_name": "Univerpool"},
    "univerpool": {"entry_id": 1151793, "display_name": "Hong", "team_name": "Univerpool"},
    "b": {"entry_id": 268461, "display_name": "B", "team_name": "Pongacku"},
    "pongacku": {"entry_id": 268461, "display_name": "B", "team_name": "Pongacku"},
    "dotman": {"entry_id": 1163206, "display_name": "Dotman", "team_name": "Dotman 2026"},
    "4our": {"entry_id": 171774, "display_name": "4OUR", "team_name": "4OUR"},
    "4": {"entry_id": 171774, "display_name": "4OUR", "team_name": "4OUR"},
    "kwang": {"entry_id": 8169868, "display_name": "kwang", "team_name": "KwangSettha"},
    "fee": {"entry_id": None, "display_name": "Fee", "team_name": "ผู้ร่วมทายผล", "is_guest": True},
    "f": {"entry_id": None, "display_name": "Fee", "team_name": "ผู้ร่วมทายผล", "is_guest": True},
    "natee": {"entry_id": 2477350, "display_name": "Natee", "team_name": "-Nk_KOP"},
    "vares": {"entry_id": 693142, "display_name": "Vares", "team_name": "Putun KNVB"},
    "tanong": {"entry_id": 132673, "display_name": "Tanong", "team_name": "NUKE-UTD®"},
    "ravi": {"entry_id": 1645622, "display_name": "Ravi", "team_name": "Micchester United"},
    "vej": {"entry_id": 1742533, "display_name": "Vej", "team_name": "CasanoVej"},
    "falco": {"entry_id": 1243502, "display_name": "Falco", "team_name": "Falco.245"},
    "jatsada": {"entry_id": 2316037, "display_name": "Jatsada", "team_name": "Talidtidty"},
    "sema": {"entry_id": 3781407, "display_name": "Sema", "team_name": "golden club"},
    "supalerk": {"entry_id": 9151303, "display_name": "Supalerk", "team_name": "Supalerk's Team"},
    "micky": {"entry_id": 306983, "display_name": "Micky", "team_name": "GEMINI UNITED", "is_guest": True}
}

# Local Optimized LiveScore Premier League Team Data & Media Assets (Self-hosted in images/teams/)
LIVESCORE_LOCAL_ASSET_DIR = "images/teams"

_FALLBACK_LIVESCORE_TEAMS = {
    "ARS": {"name": "Arsenal", "code": "ars", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/ars.png"},
    "AVL": {"name": "Aston Villa", "code": "avl", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/avl.png"},
    "BOU": {"name": "AFC Bournemouth", "code": "bou", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/bou.png"},
    "BRE": {"name": "Brentford", "code": "bre", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/bre.png"},
    "BHA": {"name": "Brighton", "code": "bha", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/bha.png"},
    "BRI": {"name": "Brighton", "code": "bha", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/bha.png"},
    "CHE": {"name": "Chelsea", "code": "che", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/che.png"},
    "CRY": {"name": "Crystal Palace", "code": "cry", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/cry.png"},
    "CPL": {"name": "Crystal Palace", "code": "cry", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/cry.png"},
    "EVE": {"name": "Everton", "code": "eve", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/eve.png"},
    "FUL": {"name": "Fulham", "code": "ful", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/ful.png"},
    "FLU": {"name": "Fulham", "code": "ful", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/ful.png"},
    "IPS": {"name": "Ipswich Town", "code": "ips", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/ips.png"},
    "LEE": {"name": "Leeds United", "code": "lee", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/lee.png"},
    "LIV": {"name": "Liverpool", "code": "liv", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/liv.png"},
    "MCI": {"name": "Manchester City", "code": "mci", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/mci.png"},
    "MUN": {"name": "Manchester United", "code": "mun", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/mun.png"},
    "NEW": {"name": "Newcastle United", "code": "new", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/new.png"},
    "NFO": {"name": "Nottingham Forest", "code": "nfo", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/nfo.png"},
    "SPU": {"name": "Tottenham Hotspur", "code": "tot", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/tot.png"},
    "TOT": {"name": "Tottenham Hotspur", "code": "tot", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/tot.png"},
    "SUN": {"name": "Sunderland", "code": "sun", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/sun.png"},
    "HUL": {"name": "Hull City", "code": "hul", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/hul.png"},
    "COV": {"name": "Coventry City", "code": "cov", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/cov.png"},
    "WOL": {"name": "Wolves", "code": "wol", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/wol.png"},
    "WHU": {"name": "West Ham United", "code": "whu", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/whu.png"},
    "WHA": {"name": "West Ham United", "code": "whu", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/whu.png"},
    "LEI": {"name": "Leicester City", "code": "lei", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/lei.png"},
    "SOU": {"name": "Southampton", "code": "sou", "logo": f"{LIVESCORE_LOCAL_ASSET_DIR}/sou.png"},
    "BAY": {"name": "Bayern Munich", "code": "bay", "logo": ""},
    "COM": {"name": "Como", "code": "com", "logo": ""},
}


def load_minigame_teams():
    """Load shared mini-game club code/logo map from config/minigame_teams.json."""
    cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config", "minigame_teams.json")
    try:
        if os.path.exists(cfg_path):
            with open(cfg_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict) and raw:
                return raw
    except Exception:
        pass
    return dict(_FALLBACK_LIVESCORE_TEAMS)


LIVESCORE_TEAMS = load_minigame_teams()

def resolve_livescore_team(label, match_title="", side_index=1):
    """
    Resolves a raw input team abbreviation or code to full team name, code, and local optimized logo.
    Disambiguates single/two-letter shorthand codes (e.g. M., B., A., I., S.) using the match fixture title.
    """
    clean = label.upper().rstrip('.').rstrip('/')

    # Disambiguate short/ambiguous abbreviations using the corresponding fixture side
    if clean and (len(clean) <= 2 or clean in ("I", "S", "B")) and match_title:
        parts = re.split(r'\s+vs\s+', match_title, flags=re.IGNORECASE)
        if len(parts) == 2:
            target_part = parts[0] if side_index == 1 else parts[1]
            m_code = re.findall(r'[A-Za-z]+', target_part)
            if m_code:
                cand = m_code[0].upper()
                if cand.startswith(clean) and cand in LIVESCORE_TEAMS:
                    return LIVESCORE_TEAMS[cand]
                if clean in LIVESCORE_TEAMS:
                    return LIVESCORE_TEAMS[clean]
                if cand in LIVESCORE_TEAMS:
                    return LIVESCORE_TEAMS[cand]

    if clean in LIVESCORE_TEAMS:
        return LIVESCORE_TEAMS[clean]

    return {"name": label, "code": clean.lower(), "logo": ""}

def get_player_info(raw_name):
    clean = raw_name.lower().strip()
    if clean in PLAYER_MAPPING:
        return PLAYER_MAPPING[clean]
    return {
        "entry_id": None,
        "display_name": raw_name.capitalize(),
        "team_name": raw_name.capitalize(),
        "is_guest": True
    }

def parse_bettor_token(token):
    """
    Parses token like 'Dotmanx5', 'Bx5', 'fee*5', 'feex2', 'jrj'
    Returns (clean_name, legs)
    """
    t = token.strip().lstrip('/').lstrip('.')
    # Check for multiplier like x5, *5, X5
    m = re.search(r'[xX*×✕✖]([0-9]+)$', t)
    if m:
        legs = max(1, min(5, int(m.group(1))))
        name = t[:m.start()].strip()
    else:
        legs = 1
        name = t
    return name, legs

def join_bettor_tokens(tokens):
    """
    Join multipliers typed apart from the name: 'oak x5', 'oak x 5', 'oakx 5', 'oak×5' -> 'oakx5'.
    Numbers that belong to nobody are returned in orphans instead of becoming a player.
    Must stay identical to joinBettorTokens() in workers/minigame-engine.js.
    """
    out, orphans = [], []
    i = 0
    while i < len(tokens):
        tok = re.sub(r'[×✕✖](?=[0-9]*$)', 'x', tokens[i])
        nxt = tokens[i + 1] if i + 1 < len(tokens) else ''
        if re.fullmatch(r'[xX*]', tok) and re.fullmatch(r'[0-9]+', nxt):
            tok += nxt
            i += 1
        elif re.search(r'.[xX*]$', tok) and re.fullmatch(r'[0-9]', nxt) and tok.lower() not in PLAYER_MAPPING:
            tok += nxt
            i += 1
        mult = re.fullmatch(r'[xX*]([0-9]+)', tok)
        if mult:
            if out and not re.search(r'[xX*][0-9]+$', out[-1]):
                out[-1] += f"x{mult.group(1)}"
            else:
                orphans.append(tok)
        elif re.fullmatch(r'[0-9]+', tok) and tok not in PLAYER_MAPPING:
            orphans.append(tok)
        else:
            out.append(tok)
        i += 1
    return out, orphans

def calculate_bramann_payouts(side1_bets, side2_bets, winning_side, stake_per_leg=100):
    """
    Bramann Prediction Payout Engine:
    - Minimum 100 THB per leg. Max 5 legs.
    - If winning_side is None, 'draw', or 'push': All void / push (net 0, pool 0).
    - If one side has 0 bets: Void / push (net 0, pool 0).
    - Match pool is determined by the side that placed more legs:
      pool = max(total_side1_legs, total_side2_legs) * stake_per_leg THB.
    - The winning side receives +pool THB, split proportionally to each player's legs.
    - The losing side pays -pool THB, split proportionally to each player's legs.
    - Uses Largest Remainder Method (Hamilton method) to ensure exact zero-sum balance:
      sum(winners) == pool and sum(losers) == -pool, total net balance == 0.
    """
    payouts = {}

    def aggregate_bets(bets):
        res = {}
        for b in bets:
            res[b["name"]] = res.get(b["name"], 0) + b["legs"]
        return [{"name": k, "legs": v} for k, v in res.items()]

    agg_side1 = aggregate_bets(side1_bets)
    agg_side2 = aggregate_bets(side2_bets)

    total_side1_legs = sum(b["legs"] for b in agg_side1)
    total_side2_legs = sum(b["legs"] for b in agg_side2)

    # Initialize all to 0 push/pending (summing legs if a player bet on both sides)
    init_status = "pending" if winning_side is None else "push"
    for b in agg_side1 + agg_side2:
        prev_legs = payouts.get(b["name"], {}).get("legs", 0)
        payouts[b["name"]] = {"net": 0, "legs": prev_legs + b["legs"], "status": init_status}

    if winning_side is None or total_side1_legs == 0 or total_side2_legs == 0:
        return payouts, 0, ("pending" if winning_side is None else "push")
    if winning_side not in (1, 2):
        return payouts, 0, "push"

    if winning_side == 1:
        winners = agg_side1
        losers = agg_side2
        winner_legs = total_side1_legs
        loser_legs = total_side2_legs
    else:
        winners = agg_side2
        losers = agg_side1
        winner_legs = total_side2_legs
        loser_legs = total_side1_legs

    pool = max(total_side1_legs, total_side2_legs) * stake_per_leg

    def allocate_shares(participants, total_legs, target_amount):
        """Distribute target_amount among participants proportionally using Largest Remainder Method."""
        if not participants or total_legs == 0 or target_amount == 0:
            return {p["name"]: 0 for p in participants}

        alloc = {}
        remainders = []
        cur_sum = 0
        for idx, p in enumerate(participants):
            exact = (p["legs"] / total_legs) * target_amount
            floor_val = int(exact)
            rem = exact - floor_val
            alloc[p["name"]] = floor_val
            cur_sum += floor_val
            remainders.append((rem, p["legs"], -idx, p["name"]))

        diff = target_amount - cur_sum
        remainders.sort(reverse=True)
        for i in range(diff):
            alloc[remainders[i][3]] += 1
        return alloc

    winner_alloc = allocate_shares(winners, winner_legs, pool)
    loser_alloc = allocate_shares(losers, loser_legs, pool)

    combined_net = {}
    combined_legs = {}
    for w in winners:
        nm = w["name"]
        combined_net[nm] = combined_net.get(nm, 0) + winner_alloc[nm]
        combined_legs[nm] = combined_legs.get(nm, 0) + w["legs"]

    for l in losers:
        nm = l["name"]
        combined_net[nm] = combined_net.get(nm, 0) - loser_alloc[nm]
        combined_legs[nm] = combined_legs.get(nm, 0) + l["legs"]

    for nm, net_val in combined_net.items():
        payouts[nm] = {
            "net": net_val,
            "legs": combined_legs[nm],
            "status": "won" if net_val > 0 else ("lost" if net_val < 0 else "push")
        }

    return payouts, pool, "normal"

def strip_invisible_chars(val):
    return re.sub(r'[\u200B-\u200D\uFEFF\u2060\u00AD]', '', str(val or '')).replace('\u00A0', ' ')


MATCH_LINE_RE = re.compile(r'\s+[vV:]\s+|\s+[vV][sS]\s+')


def match_gw_header_line(line):
    if MATCH_LINE_RE.search(line):
        return None
    return re.match(r'^(?:GW|W)\s*([0-9]+)(?![A-Za-z0-9])', line, re.IGNORECASE)


def starts_next_bramann_block(line):
    """True when a line can only start the next match or Gameweek, never list bettors ('W 67' can)."""
    return bool(MATCH_LINE_RE.search(line) or re.match(r'^(?:GW\s*[0-9]+|W[0-9]+)(?![A-Za-z0-9])', line, re.IGNORECASE))


def parse_bramann_prediction_file(file_path, fixtures_path=None, min_auto_gw=AUTO_SETTLE_MIN_GW, issues=None):
    """Pass a list as `issues` to collect text problems that could settle money the wrong way."""
    if not os.path.exists(file_path):
        return None

    fixtures_index = load_fixtures_index(fixtures_path)

    with open(file_path, "r", encoding="utf-8") as f:
        raw_lines = [strip_invisible_chars(l).strip() for l in f.readlines()]

    gameweeks = []
    current_gw = None
    current_matches = []

    def report(code, line_num, token):
        add_issue(issues, code, line_num, f"GW{current_gw}" if current_gw else "", token)

    def push_current_gw():
        if not current_gw or not current_matches:
            return
        seen = next((g for g in gameweeks if g["gw"] == current_gw), None)
        if seen:
            seen["matches"].extend(current_matches)
            return
        gameweeks.append({
            "name": f"GW{current_gw}",
            "gw": current_gw,
            "matches": current_matches
        })

    i = 0
    while i < len(raw_lines):
        line = raw_lines[i]
        if not line:
            i += 1
            continue

        # Match GW header like GW1, GW 2, W1
        m_gw = match_gw_header_line(line)
        if m_gw:
            push_current_gw()
            current_gw = int(m_gw.group(1))
            current_matches = []
            if any(g["gw"] == current_gw for g in gameweeks):
                report("duplicate_gw", i + 1, f"GW{current_gw}")
            i += 1
            continue

        # Match fixture line e.g. 'HUL vs MUN -1.5' or legacy 'v' / 'V' / ':'
        if MATCH_LINE_RE.search(line):
            # Normalize title to always use lowercase 'vs'
            fixture_title = re.sub(r'\s+(?:[vV][sS]?|[vV]|:)\s+', ' vs ', line)
            title_line = i + 1
            if not current_gw:
                current_gw = 15
                report("missing_gw_header", title_line, fixture_title)
            i += 1

            # Never read the next match or Gameweek header as this match's missing side.
            side_lines = []
            for _ in range(2):
                j = i
                while j < len(raw_lines) and not raw_lines[j]:
                    j += 1
                if j >= len(raw_lines) or starts_next_bramann_block(raw_lines[j]):
                    side_lines.append(("", title_line))
                else:
                    side_lines.append((raw_lines[j], j + 1))
                    i = j + 1
            if not all(text for text, _ in side_lines):
                report("missing_side", title_line, fixture_title)

            side_titles = re.split(r'\s+vs\s+', fixture_title, flags=re.IGNORECASE)

            def parse_side_line(text, line_num, side_num):
                is_win = "✅" in text
                tokens = text.replace("✅", " ").split()
                if tokens:
                    label = re.sub(r'[./]+$', '', tokens[0])
                else:
                    m_team = re.search(r'[A-Za-z]+', side_titles[side_num - 1]) if len(side_titles) >= side_num else None
                    label = m_team.group(0).upper() if m_team else f"Side {side_num}"
                joined, orphans = join_bettor_tokens([t for t in tokens[1:] if t != "/"])
                for orphan in orphans:
                    report("orphan_multiplier", line_num, orphan)
                bets = []
                for bt in joined:
                    pname, legs = parse_bettor_token(bt)
                    if not pname:
                        continue
                    m_legs = re.search(r'[xX*]([0-9]+)$', bt)
                    if m_legs and not 1 <= int(m_legs.group(1)) <= 5:
                        report("legs_out_of_range", line_num, bt)
                    if pname.lower() not in PLAYER_MAPPING:
                        report("unknown_name", line_num, pname)
                    bets.append({"name": get_player_info(pname)["display_name"], "raw_token": bt, "legs": legs})
                return is_win, label, bets

            s1_win, s1_label, s1_bets = parse_side_line(*side_lines[0], 1)
            s2_win, s2_label, s2_bets = parse_side_line(*side_lines[1], 2)
            if s1_win and s2_win:
                report("multiple_winners", title_line, fixture_title)
            side2_names = {b["name"] for b in s2_bets}
            for name in dict.fromkeys(b["name"] for b in s1_bets):
                if name in side2_names:
                    report("same_player_both_sides", title_line, name)

            t1 = resolve_livescore_team(s1_label, fixture_title, 1)
            t2 = resolve_livescore_team(s2_label, fixture_title, 2)

            # Parse handicap from fixture_title
            # e.g. 'CHE -1 vs MUN' -> s1_hdc: '-1', s2_hdc: ''
            title_parts = re.split(r'\s+vs\s+', fixture_title, flags=re.IGNORECASE)
            s1_hdc, s2_hdc = '', ''
            if len(title_parts) == 2:
                h1_m = re.search(r'([+-]?\d+(?:\.\d+)?(?:[/][+-]?\d+(?:\.\d+)?)?)', title_parts[0])
                h2_m = re.search(r'([+-]?\d+(?:\.\d+)?(?:[/][+-]?\d+(?:\.\d+)?)?)', title_parts[1])
                if h1_m:
                    s1_hdc = h1_m.group(1)
                    if not (s1_hdc.startswith('-') or s1_hdc.startswith('+')):
                        s1_hdc = '-' + s1_hdc
                if h2_m:
                    s2_hdc = h2_m.group(1)
                    if not (s2_hdc.startswith('-') or s2_hdc.startswith('+')):
                        s2_hdc = '-' + s2_hdc

            winning_side = None
            settled_by = "manual"
            match_score = None
            score_provisional = False
            is_postponed_match = False
            if s1_win and not s2_win:
                winning_side = 1
            elif s2_win and not s1_win:
                winning_side = 2
            elif not s1_win and not s2_win and current_gw is not None and current_gw >= min_auto_gw:
                t1_code = (t1.get("code") or s1_label).upper()
                t2_code = (t2.get("code") or s2_label).upper()
                h1 = parse_numeric_handicap(s1_hdc)
                h2 = parse_numeric_handicap(s2_hdc)
                fx = resolve_fixture_for_match(fixtures_index, current_gw, t1_code, t2_code)
                if fx and fx.get("postponed"):
                    winning_side = None
                    settled_by = "postponed"
                    is_postponed_match = True
                elif fx and fx["done"] and h1 is not None and h2 is not None:
                    match_score = f"{fx['t1_score']}-{fx['t2_score']}"
                    score_provisional = fx["provisional"]
                    settled_by = "fpl_api"
                    outcome = evaluate_handicap_outcome(fx["t1_score"], fx["t2_score"], h1, h2)
                    winning_side = 1 if outcome == "side1" else (2 if outcome == "side2" else "push")
                elif fx and not fx["done"]:
                    winning_side = None
                    settled_by = "pending"
                elif fx is None or h1 is None or h2 is None:
                    winning_side = None
                    settled_by = "pending"
                else:
                    winning_side = "push"
            else:
                winning_side = "push"

            payouts, pool, status = calculate_bramann_payouts(s1_bets, s2_bets, winning_side)
            if is_postponed_match:
                status = "postponed"

            match_entry = {
                "title": fixture_title,
                "side1_label": s1_label,
                "side2_label": s2_label,
                "side1_handicap": s1_hdc,
                "side2_handicap": s2_hdc,
                "side1_full_name": t1["name"],
                "side1_logo": t1["logo"],
                "side2_full_name": t2["name"],
                "side2_logo": t2["logo"],
                "side1_bets": s1_bets,
                "side2_bets": s2_bets,
                "side1_legs": sum(b["legs"] for b in s1_bets),
                "side2_legs": sum(b["legs"] for b in s2_bets),
                "winning_side": winning_side,
                "winning_label": s1_label if winning_side == 1 else (s2_label if winning_side == 2 else "เสมอ"),
                "status": status,
                "settled_by": settled_by,
                "pool": pool,
                "payouts": payouts
            }
            if match_score is not None:
                match_entry["score"] = match_score
                match_entry["score_provisional"] = score_provisional
            current_matches.append(match_entry)

            # A bettor list wrapped onto a third line would otherwise vanish without a trace.
            while (i < len(raw_lines) and raw_lines[i]
                   and not starts_next_bramann_block(raw_lines[i]) and not match_gw_header_line(raw_lines[i])):
                report("ignored_line", i + 1, raw_lines[i])
                i += 1
            continue

        i += 1

    push_current_gw()
    if issues is not None:
        issues.sort(key=lambda x: x["line"])

    # Calculate cumulative standings across all GWs
    player_cum = {}
    total_season_turnover = 0
    total_season_matches = 0

    for gw in gameweeks:
        for m in gw["matches"]:
            if m.get("status") in ("pending", "postponed"):
                continue
            total_season_matches += 1
            total_season_turnover += m["pool"]
            
            # Combine all participants (accumulate legs if a player appears multiple times)
            all_participants = {}
            for b in m["side1_bets"] + m["side2_bets"]:
                all_participants[b["name"]] = all_participants.get(b["name"], 0) + b["legs"]
            for pname, legs in all_participants.items():
                pinfo = get_player_info(pname)
                disp = pinfo["display_name"]
                if disp not in player_cum:
                    player_cum[disp] = {
                        "player": pinfo,
                        "matches": 0,
                        "legs_total": 0,
                        "won": 0,
                        "lost": 0,
                        "push": 0,
                        "total_won_amount": 0,
                        "total_lost_amount": 0,
                        "net": 0
                    }
                rec = player_cum[disp]
                rec["matches"] += 1
                rec["legs_total"] += legs
                p_out = m["payouts"].get(disp, {"net": 0, "status": "push"})
                net_val = p_out["net"]
                rec["net"] += net_val
                if net_val > 0:
                    rec["won"] += 1
                    rec["total_won_amount"] += net_val
                elif net_val < 0:
                    rec["lost"] += 1
                    rec["total_lost_amount"] += abs(net_val)
                else:
                    rec["push"] += 1

    cum_list = list(player_cum.values())
    for c in cum_list:
        decided = c["won"] + c["lost"]
        c["win_rate"] = round((c["won"] / decided * 100.0), 1) if decided > 0 else 0.0

    cum_list.sort(key=lambda x: (x["net"], x["won"], -x["lost"]), reverse=True)
    for idx, c in enumerate(cum_list):
        c["rank"] = idx + 1

    return {
        "league_id": 5349,
        "title": "Bramann Prediction (ทายผล)",
        "description": "มินิเกมทายผลฟุตบอลแบบพูลหารเท่า ขาละ 100 บาท สูงสุด 5 ขาต่อคู่ เสมอแยกย้าย ปัดเศษบาทลงตัว",
        "total_season_matches": total_season_matches,
        "total_season_turnover": total_season_turnover,
        "gameweeks": gameweeks,
        "cumulative_standings": cum_list
    }

def parse_bramann_challenge_file(file_path, multi_data=None, league_id=None):
    if not os.path.exists(file_path):
        return None
    try:
        with open(file_path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        print(f"Error reading bramann challenge file: {e}")
        return None

    # Resolve fantasy scores and tie breakers if multi_data provided
    gameweeks = data.get("gameweeks", [])
    player_cum = {}
    total_turnover = 0
    total_matches = 0

    target_lid = str(league_id or data.get("league_id") or "5349")
    l_data = multi_data.get("leagues", {}).get(target_lid, {}) if multi_data else {}
    gw_data = l_data.get("gameweeks", {})
    sq_data = l_data.get("squads", {})

    for gw_obj in gameweeks:
        gw_num = gw_obj.get("gw")
        gw_obj["name"] = gw_obj.get("name") or f"GW{gw_num}"
        gw_meta = gw_data.get(str(gw_num), {}) if isinstance(gw_data, dict) else {}
        is_gw_finished = bool(gw_meta.get("is_finished"))
        gw_res = gw_meta.get("results", [])

        for m in gw_obj.get("matches", []):
            total_matches += 1
            if "title" in m:
                m["title"] = re.sub(r'\s+(?:[vV][sS]?|[vV])\s+', ' vs ', m["title"])
            t1_id = m.get("team1_id")
            t2_id = m.get("team2_id")
            count_hits = m.get("count_hits", True)
            count_chips = m.get("count_chips", False)
            
            # Fetch scores and squads
            res1 = next((r for r in gw_res if r.get("entry_id") == t1_id), None)
            res2 = next((r for r in gw_res if r.get("entry_id") == t2_id), None)
            sq1 = sq_data.get(f"{t1_id}_{gw_num}", {})
            sq2 = sq_data.get(f"{t2_id}_{gw_num}", {})

            def adjust_score_for_chips(base_pts, res_obj, sq_obj):
                if count_chips or not res_obj or not sq_obj:
                    return base_pts
                chip = res_obj.get("chip") or sq_obj.get("chip")
                adj_pts = base_pts
                if chip in ("bboost", "bench_boost"):
                    bench_pts = sum(p.get("points", 0) for p in sq_obj.get("bench", []))
                    adj_pts -= bench_pts
                elif chip in ("3xc", "triple_captain"):
                    starters = sq_obj.get("starting", [])
                    cap_p = (
                        next((p for p in starters if p.get("multiplier", 1) == 3), None)
                        or next((p for p in starters if p.get("is_captain") and (p.get("multiplier", 1) or 0) > 0), None)
                        or next((p for p in starters if p.get("is_captain")), None)
                    )
                    if cap_p:
                        raw_p = cap_p.get("raw_points", cap_p.get("points", 0) // 3)
                        adj_pts -= raw_p
                return adj_pts
            
            pts1 = 0
            pts2 = 0
            if res1:
                raw_pts1 = res1.get("net_points" if count_hits else "points", 0)
                pts1 = adjust_score_for_chips(raw_pts1, res1, sq1)
                m["team1_name"] = res1.get("team_name", m.get("team1_name"))
                m["team1_captain"] = res1.get("captain", "-")
            if res2:
                raw_pts2 = res2.get("net_points" if count_hits else "points", 0)
                pts2 = adjust_score_for_chips(raw_pts2, res2, sq2)
                m["team2_name"] = res2.get("team_name", m.get("team2_name"))
                m["team2_captain"] = res2.get("captain", "-")

            m["team1_pts"] = pts1
            m["team2_pts"] = pts2

            # Winner determination with Tie-Breaker Ladder (leave unfinished matches as pending)
            winning_side = None
            tie_break_note = ""
            is_pending_challenge = (not is_gw_finished) or (res1 is None or res2 is None)
            if is_pending_challenge:
                winning_side = None
                tie_break_note = "รอการแข่งขัน"
            elif pts1 > pts2:
                winning_side = 1
            elif pts2 > pts1:
                winning_side = 2
            else:
                # Tie-Breaker: Check Captain points
                def get_capt_pts(res, sq):
                    if not sq or not sq.get("starting"): return 0
                    chip = (res or {}).get("chip") or sq.get("chip")
                    pool = list(sq["starting"]) + (list(sq.get("bench", [])) if (count_chips and chip in ("bboost", "bench_boost")) else [])
                    c = next((p for p in pool if (p.get("multiplier") or 0) >= 2), None) or next((p for p in pool if p.get("is_captain")), None)
                    if not c: return 0
                    if not count_chips and chip in ("3xc", "triple_captain"):
                        if "raw_points" in c:
                            return (c.get("raw_points") or 0) * 2
                        return round((c.get("points") or 0) * 2 / 3)
                    return c.get("points", 0)

                def get_vcapt_pts(sq):
                    if not sq or not sq.get("starting"): return 0
                    pool = list(sq["starting"]) + list(sq.get("bench", []))
                    vc = next((p for p in pool if (p.get("is_vice") or p.get("is_vice_captain")) and not p.get("is_captain")), None)
                    return vc.get("raw_points", vc.get("points", 0)) if vc else 0

                def get_sorted_player_scores(res, sq):
                    if not sq or not sq.get("starting"): return []
                    chip = (res or {}).get("chip") or sq.get("chip")
                    pool = list(sq["starting"]) + (list(sq.get("bench", [])) if (count_chips and chip in ("bboost", "bench_boost")) else [])
                    return sorted([p.get("raw_points", p.get("points", 0)) for p in pool], reverse=True)

                c1 = get_capt_pts(res1, sq1)
                c2 = get_capt_pts(res2, sq2)
                if c1 > c2:
                    winning_side = 1
                    tie_break_note = f"เสมอแต้มรวม ชนะกัปตัน ({c1} vs {c2})"
                elif c2 > c1:
                    winning_side = 2
                    tie_break_note = f"เสมอแต้มรวม ชนะกัปตัน ({c2} vs {c1})"
                else:
                    vc1 = get_vcapt_pts(sq1)
                    vc2 = get_vcapt_pts(sq2)
                    if vc1 > vc2:
                        winning_side = 1
                        tie_break_note = f"เสมอแต้มรวมและกัปตัน ชนะรองกัปตัน ({vc1} vs {vc2})"
                    elif vc2 > vc1:
                        winning_side = 2
                        tie_break_note = f"เสมอแต้มรวมและกัปตัน ชนะรองกัปตัน ({vc2} vs {vc1})"
                    else:
                        s1 = get_sorted_player_scores(res1, sq1)
                        s2 = get_sorted_player_scores(res2, sq2)
                        for idx_p in range(min(len(s1), len(s2))):
                            if s1[idx_p] > s2[idx_p]:
                                winning_side = 1
                                tie_break_note = f"ชนะตัวท็อปอันดับ {idx_p+1} ({s1[idx_p]} vs {s2[idx_p]})"
                                break
                            elif s2[idx_p] > s1[idx_p]:
                                winning_side = 2
                                tie_break_note = f"ชนะตัวท็อปอันดับ {idx_p+1} ({s2[idx_p]} vs {s1[idx_p]})"
                                break
                        if winning_side is None:
                            winning_side = "push"
                            tie_break_note = "แต้มเท่ากันทุกตำแหน่ง เสมอแยกย้าย"

            m["winning_side"] = winning_side
            m["tie_break_note"] = tie_break_note
            
            # Calculate betting payouts (normalize alias casing before pooling for zero-sum integrity)
            def _norm_bet(b):
                raw_nm = str((b or {}).get("name") or "").strip()
                if not raw_nm:
                    return None
                return {
                    "name": get_player_info(raw_nm)["display_name"],
                    "legs": max(1, min(5, int((b or {}).get("legs") or 1))),
                }
            s1_bets = [nb for nb in (_norm_bet(b) for b in m.get("side1_bets", [])) if nb]
            s2_bets = [nb for nb in (_norm_bet(b) for b in m.get("side2_bets", [])) if nb]
            m["side1_bets"] = s1_bets
            m["side2_bets"] = s2_bets
            stake_per_leg = int(m.get("stake_per_leg") or 100)
            payouts, pool, status = calculate_bramann_payouts(s1_bets, s2_bets, winning_side, stake_per_leg=stake_per_leg)
            m["payouts"] = payouts
            m["pool"] = pool
            m["status"] = status
            total_turnover += pool
            if status in ("pending", "postponed"):
                continue

            # Cumulative stats (deduplicated per participant per match)
            all_participants = {}
            for b in s1_bets + s2_bets:
                pinfo = get_player_info(b["name"])
                disp = pinfo["display_name"]
                if disp not in all_participants:
                    all_participants[disp] = {"info": pinfo, "legs": 0}
                all_participants[disp]["legs"] += b["legs"]
            for disp, pdata in all_participants.items():
                pinfo = pdata["info"]
                if disp not in player_cum:
                    player_cum[disp] = {
                        "player": pinfo,
                        "matches": 0,
                        "legs_total": 0,
                        "won": 0,
                        "lost": 0,
                        "push": 0,
                        "net": 0
                    }
                rec = player_cum[disp]
                rec["matches"] += 1
                rec["legs_total"] += pdata["legs"]
                net_val = sum(
                    raw_v.get("net", 0)
                    for raw_k, raw_v in payouts.items()
                    if raw_k == disp or get_player_info(raw_k)["display_name"] == disp
                )
                rec["net"] += net_val
                if net_val > 0: rec["won"] += 1
                elif net_val < 0: rec["lost"] += 1
                else: rec["push"] += 1

    cum_list = list(player_cum.values())
    cum_list.sort(key=lambda x: (x["net"], x["won"]), reverse=True)
    for idx, c in enumerate(cum_list):
        c["rank"] = idx + 1

    return {
        "league_id": 5349,
        "title": "Bramann Challenge (ท้าชน)",
        "description": "ดวลกึ๋นแต้มแฟนตาซีตัวต่อตัวประจำสัปดาห์ พร้อมระบบวางเดิมพันร่วม",
        "total_season_matches": total_matches,
        "total_season_turnover": total_turnover,
        "gameweeks": gameweeks,
        "cumulative_standings": cum_list
    }

if __name__ == "__main__":
    pred = parse_bramann_prediction_file("config/bramann_prediction.txt")
    print("Parsed Prediction GWs:", len(pred["gameweeks"]))
    print("Total Matches:", pred["total_season_matches"])
    print("Total Turnover:", pred["total_season_turnover"])
    print("\nTop 5 Standings:")
    for s in pred["cumulative_standings"][:5]:
        print(f"#{s['rank']} {s['player']['display_name']}: Net {s['net']} THB (Won {s['won']}, Lost {s['lost']}, Push {s['push']})")
