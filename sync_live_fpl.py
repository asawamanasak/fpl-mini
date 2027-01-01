import urllib.request
import urllib.error
import http.client
import socket
import copy
import json
import re
import time
import os
import sys
import shutil
import argparse
import subprocess
import random
import threading
import logging
from datetime import datetime, timezone, timedelta
from concurrent.futures import ThreadPoolExecutor
from fpl_prediction_settlement import build_fixtures_results_payload
import sync_guard

logging.basicConfig(level=logging.INFO, format='[%(levelname)s] %(message)s')

def load_dotenv_if_present(base_dir=None):
    """Load key=value pairs from .env into os.environ if not already set."""
    if base_dir is None:
        base_dir = os.path.dirname(os.path.abspath(__file__))
    env_path = os.path.join(base_dir, '.env')
    if not os.path.exists(env_path):
        return
    try:
        with open(env_path, 'r', encoding='utf-8') as f:
            for raw_line in f:
                line = raw_line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
    except Exception as exc:
        logging.debug("Could not parse .env file: %s", exc)

load_dotenv_if_present()

# Guard against hung low-level sockets across all worker threads
socket.setdefaulttimeout(20)

headers = {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'}

# Global thread-safe telemetry counters & FPL API rate pacer (~8.3 req/sec cap across threads)
_stats_lock = threading.Lock()
_api_call_count = 0
_api_retry_count = 0
_api_rate_limit_count = 0

_fpl_pace_lock = threading.Lock()
_fpl_last_req_ts = 0.0
_fpl_backoff_until = 0.0
FPL_MIN_REQUEST_INTERVAL = 0.12
TIER2_AUTO_PICKS_MAX_TEAMS = 3000
MAX_T2_BACKFILL_PER_RUN = 2
_fpl_breaker = sync_guard.FplCircuitBreaker()
# Off unless FPL_RESPONSE_CACHE is set (private league jobs), so a first import can stop and continue later
_fpl_response_cache = sync_guard.SettledResponseCache()


def compact_tier2_results(results):
    """Compact Tier-2 GW result dicts into fixed 17-element arrays (_rc = 2)."""
    out = []
    for r in (results or []):
        if isinstance(r, (list, tuple)):
            out.append(list(r))
            continue
        if not isinstance(r, dict):
            continue
        out.append([
            r.get("entry_id"),
            r.get("rank"),
            r.get("last_rank"),
            r.get("overall_rank"),
            r.get("fpl_overall_rank"),
            r.get("points", 0),
            r.get("net_points", 0),
            r.get("hits", 0),
            r.get("total_hits", 0),
            r.get("total_points", 0),
            r.get("prev_total", 0),
            r.get("chip"),
            r.get("captain", "-"),
            r.get("bench_points", 0),
            r.get("team_value"),
            r.get("bank"),
            r.get("transfers_count", 0),
        ])
    return out


def hydrate_tier2_results(chunk_obj, teams_lookup=None):
    """Hydrate Tier-2 chunk results (_rc == 2 compact arrays or legacy dicts) into full dicts."""
    if not isinstance(chunk_obj, dict):
        return []
    raw_res = chunk_obj.get("results") or []
    rc = chunk_obj.get("_rc")
    tmap = teams_lookup or {}
    out = []
    for row in raw_res:
        if isinstance(row, dict):
            out.append(dict(row))
            continue
        if rc == 2 and isinstance(row, (list, tuple)) and len(row) >= 17:
            eid = int(row[0]) if row[0] is not None else 0
            meta = tmap.get(eid) or {}
            ename = meta.get("entry_name") or meta.get("team_name") or f"Team {eid}"
            pname = meta.get("player_name") or ""
            out.append({
                "entry_id": eid,
                "entry_name": ename,
                "team_name": ename,
                "player_name": pname,
                "rank": row[1],
                "last_rank": row[2],
                "overall_rank": row[3],
                "fpl_overall_rank": row[4],
                "points": row[5] if row[5] is not None else 0,
                "net_points": row[6] if row[6] is not None else 0,
                "hits": row[7] if row[7] is not None else 0,
                "total_hits": row[8] if row[8] is not None else 0,
                "total_points": row[9] if row[9] is not None else 0,
                "prev_total": row[10] if row[10] is not None else 0,
                "chip": row[11],
                "captain": row[12] if row[12] is not None else "-",
                "bench_points": row[13] if row[13] is not None else 0,
                "team_value": row[14],
                "bank": row[15],
                "transfers_count": row[16] if row[16] is not None else 0,
                "transfers_pts_gain": 0,
                "transfers_net_impact": 0,
                "transfer_moves": [],
            })
    return out


def is_tier2_results_enriched(chunk_obj):
    """Return True if a Tier-2 GW chunk contains captain/hits/rank enrichment (supports _rc=2 and dict)."""
    if not isinstance(chunk_obj, dict):
        return False
    res = chunk_obj.get("results") or []
    if chunk_obj.get("_rc") == 2:
        for r in res:
            if isinstance(r, (list, tuple)) and len(r) >= 13:
                if r[12] not in ("-", None, "") or (int(r[7] or 0) > 0) or bool(r[4]):
                    return True
        return False
    return any(
        isinstance(r, dict) and (r.get("captain") not in ("-", None, "") or int(r.get("hits") or 0) > 0 or bool(r.get("fpl_overall_rank")))
        for r in res
    )

_gw_fixtures_cache_lock = threading.Lock()
_gw_fixtures_cache = {}

def get_gw_fixtures_cached(gw_id):
    """Fetch event fixtures once per sync run (thread-safe cache)."""
    gw_int = int(gw_id)
    with _gw_fixtures_cache_lock:
        if gw_int in _gw_fixtures_cache:
            return _gw_fixtures_cache[gw_int]
    data = fetch(f'https://fantasy.premierleague.com/api/fixtures/?event={gw_int}')
    if isinstance(data, list):
        with _gw_fixtures_cache_lock:
            _gw_fixtures_cache[gw_int] = data
    return data

def fetch(url, headers_override=None, retries=5, delay=2.0, timeout=15):
    """Fetch JSON, and report every FPL outcome to the outage breaker so a long outage stops early."""
    if 'fantasy.premierleague.com' not in str(url):
        return _fetch_with_retries(url, headers_override, retries, delay, timeout)
    saved = _fpl_response_cache.get(url)
    if saved is not None:
        return saved
    try:
        data = _fetch_with_retries(url, headers_override, retries, delay, timeout)
    except sync_guard.FplUnavailableError:
        raise
    except Exception as e:
        if isinstance(e, urllib.error.HTTPError) and e.code == 404:
            _fpl_breaker.record_success()  # FPL answered: the item just does not exist
        else:
            _fpl_breaker.record_failure()
        raise
    _fpl_breaker.record_success()
    _fpl_response_cache.put(url, data)
    return data

def _fetch_with_retries(url, headers_override, retries, delay, timeout):
    """Fetch JSON from URL with exponential backoff, jitter, and network timeout recovery."""
    global _api_call_count, _api_retry_count, _api_rate_limit_count, _fpl_last_req_ts, _fpl_backoff_until
    with _stats_lock:
        _api_call_count += 1
    req_headers = headers_override if headers_override is not None else headers
    is_fpl_url = 'fantasy.premierleague.com' in str(url)
    for attempt in range(retries):
        if is_fpl_url:
            _fpl_breaker.raise_if_unavailable()
        try:
            if is_fpl_url:
                sleep_dur = 0.0
                with _fpl_pace_lock:
                    now_mono = time.monotonic()
                    slot_ts = max(now_mono, _fpl_last_req_ts + FPL_MIN_REQUEST_INTERVAL, _fpl_backoff_until)
                    _fpl_last_req_ts = slot_ts
                    sleep_dur = slot_ts - now_mono
                if sleep_dur > 0:
                    time.sleep(sleep_dur)
            req = urllib.request.Request(url, headers=req_headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read().decode('utf-8')
                return json.loads(data)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                # 404 Not Found is deterministic; do not retry or count as transient retry
                raise e
            with _stats_lock:
                _api_retry_count += 1
                if e.code == 429:
                    _api_rate_limit_count += 1
            if e.code in (429, 500, 502, 503, 504):
                if attempt == retries - 1:
                    print(f"Failed to fetch {url} after {retries} attempts: {e}")
                    raise e
                # Exponential backoff with jitter + honor Retry-After header when provided
                base_wait = delay * (2 ** attempt)
                jitter = random.uniform(0.5, 1.5)
                wait_time = base_wait + jitter
                retry_after_hdr = e.headers.get('Retry-After') if getattr(e, 'headers', None) else None
                if retry_after_hdr:
                    try:
                        ra_sec = float(str(retry_after_hdr).strip())
                        if 0 < ra_sec <= 120:
                            wait_time = max(wait_time, ra_sec)
                    except (TypeError, ValueError):
                        pass
                if e.code in (429, 503):
                    with _fpl_pace_lock:
                        _fpl_backoff_until = max(_fpl_backoff_until, time.monotonic() + wait_time)
                status_desc = "Rate limited (429)" if e.code == 429 else f"Server error ({e.code})"
                print(f"{status_desc} fetching {url}. Waiting {wait_time:.1f}s before retry (attempt {attempt + 1}/{retries})...")
                time.sleep(wait_time)
                continue
            if attempt == retries - 1:
                print(f"Failed to fetch {url} after {retries} attempts: {e}")
                raise e
            wait_time = delay * (2 ** attempt) + random.uniform(0.5, 1.5)
            time.sleep(wait_time)
        except (urllib.error.URLError, socket.timeout, TimeoutError, http.client.RemoteDisconnected,
                ConnectionResetError, ConnectionRefusedError, http.client.IncompleteRead, json.JSONDecodeError) as e:
            if attempt == retries - 1:
                print(f"Failed to fetch {url} after {retries} attempts: {e}")
                raise e
            base_wait = delay * (2 ** attempt)
            jitter = random.uniform(0.5, 1.5)
            wait_time = base_wait + jitter
            err_type = type(e).__name__
            print(f"Transient network/payload issue ({err_type}: {e}) fetching {url}. Retrying in {wait_time:.1f}s (attempt {attempt + 1}/{retries})...")
            time.sleep(wait_time)
        except Exception as e:
            if attempt == retries - 1:
                print(f"Failed to fetch {url} after {retries} attempts: {e}")
                raise e
            wait_time = delay * (2 ** attempt) + random.uniform(0.5, 1.5)
            time.sleep(wait_time)

def recover_missing_teams_from_cache(current_results, cached_results, allowed_eids=None):
    """
    Ensure no active teams are dropped from gameweek results due to transient fetch timeouts.
    When allowed_eids is provided (e.g. active standings for current unfinalized GW),
    teams that left the league are not resurrected into new gameweeks.
    """
    if not cached_results:
        return list(current_results)
    
    current_eids = {r.get("entry_id") for r in current_results if r.get("entry_id") is not None}
    merged_results = list(current_results)
    
    for c_r in cached_results:
        c_eid = c_r.get("entry_id")
        if c_eid is not None and c_eid not in current_eids:
            if allowed_eids is None or int(c_eid) in allowed_eids:
                merged_results.append(c_r)
                current_eids.add(c_eid)
            
    return merged_results


def compute_departed_teams(standings_teams, cached_league, gameweeks_dict, non_prize_ids, standings_fetch_complete=True):
    """
    Detect and maintain per-league mid-season departed teams without polluting sibling leagues.
    Removes any team back in active standings (auto-rejoin), and refreshes per-league is_non_prize.
    """
    active_eids = set()
    for t in (standings_teams or []):
        eid = t.get("entry") or t.get("entry_id")
        if eid is not None:
            active_eids.add(int(eid))

    non_prize_set = set()
    for np_id in (non_prize_ids or []):
        try:
            non_prize_set.add(int(np_id))
        except (TypeError, ValueError):
            pass

    cached_departed = (cached_league or {}).get("departed_teams") or {}
    departed_map = {}

    # Preserve existing departed records unless team rejoined active standings
    for k, meta in cached_departed.items():
        if not isinstance(meta, dict):
            continue
        raw_eid = meta.get("entry_id", k)
        try:
            eid_int = int(raw_eid)
        except (TypeError, ValueError):
            continue
        if eid_int in active_eids:
            continue
        row = dict(meta)
        row["entry_id"] = eid_int
        row["is_non_prize"] = eid_int in non_prize_set
        departed_map[str(eid_int)] = row

    prev_active_count = len((cached_league or {}).get("teams") or [])
    safe_standings_snapshot = (
        bool(standings_fetch_complete)
        and len(active_eids) > 0
        and (prev_active_count == 0 or len(active_eids) >= max(1, int(prev_active_count * 0.7)))
    )

    if safe_standings_snapshot:
        hist_info = {}
        # Seed fallback names from cached active teams list before departure
        for ct in ((cached_league or {}).get("teams") or []):
            eid = ct.get("entry_id") or ct.get("entry")
            if eid is None:
                continue
            eid_int = int(eid)
            if eid_int not in active_eids:
                hist_info[eid_int] = {
                    "entry_id": eid_int,
                    "entry_name": ct.get("entry_name") or ct.get("team_name") or f"Team {eid_int}",
                    "player_name": ct.get("player_name") or "",
                    "last_gw": 0,
                }

        # Walk all recorded gameweeks to find actual last_gw & latest names
        for gw_k, gw_obj in (gameweeks_dict or {}).items():
            try:
                gw_num = int(gw_k)
            except (TypeError, ValueError):
                continue
            if not isinstance(gw_obj, dict):
                continue
            for r in (gw_obj.get("results") or []):
                eid = r.get("entry_id")
                if eid is None:
                    continue
                eid_int = int(eid)
                if eid_int in active_eids:
                    continue
                prev = hist_info.get(eid_int)
                if prev is None or gw_num >= prev.get("last_gw", 0):
                    hist_info[eid_int] = {
                        "entry_id": eid_int,
                        "entry_name": r.get("team_name") or r.get("entry_name") or (prev or {}).get("entry_name") or f"Team {eid_int}",
                        "player_name": r.get("player_name") or (prev or {}).get("player_name") or "",
                        "last_gw": max(gw_num, (prev or {}).get("last_gw", 0)),
                    }

        for eid_int, info in hist_info.items():
            key_str = str(eid_int)
            existing_last_gw = int((departed_map.get(key_str) or {}).get("last_gw") or 0)
            last_gw = max(existing_last_gw, int(info.get("last_gw") or 0))
            departed_map[key_str] = {
                "entry_id": eid_int,
                "entry_name": info["entry_name"],
                "player_name": info["player_name"],
                "last_gw": last_gw,
                "is_non_prize": eid_int in non_prize_set,
            }

    return departed_map

def load_cached_data(json_path):
    """Load JSON cache, automatically falling back to .bak if corrupted or missing."""
    if not os.path.exists(json_path):
        bak_path = f"{json_path}.bak"
        if os.path.exists(bak_path):
            try:
                with open(bak_path, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                print(f"Recovered cache from backup file: {bak_path}")
                return data
            except Exception:
                return None
        return None

    try:
        with open(json_path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data
    except Exception as e:
        print(f"Warning: Could not read {json_path} (possible corruption): {e}")
        bak_path = f"{json_path}.bak"
        if os.path.exists(bak_path):
            try:
                with open(bak_path, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                print(f"✅ Successfully recovered cache from {bak_path}!")
                return data
            except Exception as bak_err:
                print(f"Warning: Backup file {bak_path} also unusable: {bak_err}")
        return None

def derive_season_from_events(events):
    """Derive active FPL season label (e.g. '2026/27') from GW1 deadline timestamp."""
    if isinstance(events, list) and events:
        for ev in events:
            raw_dl = str((ev or {}).get("deadline_time") or "").strip()
            if len(raw_dl) >= 7 and raw_dl[:4].isdigit() and raw_dl[5:7].isdigit():
                y = int(raw_dl[:4])
                m = int(raw_dl[5:7])
                start_y = y if m >= 6 else (y - 1)
                return f"{start_y}/{str(start_y + 1)[-2:]}"
    return "2026/27"


def get_gw_fixture_status(gw_id):
    """
    Smart Fixture-Aware Status Check:
    Check FPL fixtures API to verify if fixtures have started or finished.
    Returns (is_started, is_finished, finished_teams, unstarted_teams).
    - is_started: True if at least one fixture has started.
    - is_finished: True if all fixtures have started and finished (or provisionally finished).
    - finished_teams: Set of team IDs whose active fixtures in this GW have all finished.
    - unstarted_teams: Set of team IDs whose active fixtures in this GW have not started yet.
    """
    try:
        fixtures = get_gw_fixtures_cached(gw_id)
        if fixtures and len(fixtures) > 0:
            active_fixtures = [f for f in fixtures if not bool(f.get('postponed'))]
            if not active_fixtures:
                return False, False, set(), set()
            is_started = any(bool(f.get('started')) for f in active_fixtures)
            is_finished = all(bool(f.get('started')) and (bool(f.get('finished')) or bool(f.get('finished_provisional'))) for f in active_fixtures)
            team_fixtures_done = {}
            team_fixtures_started = {}
            for f in active_fixtures:
                f_done = bool(f.get('started')) and (bool(f.get('finished')) or bool(f.get('finished_provisional')))
                f_start = bool(f.get('started'))
                for tid in (f.get('team_h'), f.get('team_a')):
                    if tid is not None:
                        team_fixtures_done.setdefault(tid, []).append(f_done)
                        team_fixtures_started.setdefault(tid, []).append(f_start)
            finished_teams = {tid for tid, done_list in team_fixtures_done.items() if done_list and all(done_list)}
            unstarted_teams = {tid for tid, start_list in team_fixtures_started.items() if not any(start_list)}
            # Any of the 20 Premier League clubs with 0 active fixtures in this GW (e.g. Blank GW or postponed)
            # are considered finished (have 0 matches remaining) and are not unstarted.
            all_pl_team_ids = set(range(1, 21))
            active_team_ids = set(team_fixtures_done.keys())
            blank_or_postponed_teams = all_pl_team_ids - active_team_ids
            finished_teams.update(blank_or_postponed_teams)
            return is_started, is_finished, finished_teams, unstarted_teams
    except Exception as e:
        print(f"Notice checking fixtures for GW {gw_id}: {e}")
    return False, False, set(), set()

def is_gw_fixtures_finished(gw_id):
    _, finished, _, _ = get_gw_fixture_status(gw_id)
    return finished

def _award_provisional_bonus_groups(pts_map, fix_players):
    """Apply official FPL provisional bonus (+3/+2/+1 from BPS ties) per fixture."""
    for p_list in fix_players.values():
        p_list.sort(key=lambda x: x[1], reverse=True)
        bps_groups = []
        for pid, pbps in p_list:
            if not bps_groups or bps_groups[-1][0] != pbps:
                bps_groups.append((pbps, [pid]))
            else:
                bps_groups[-1][1].append(pid)
        if not bps_groups or len(bps_groups[0][1]) > 4:
            continue
        r1_ids = bps_groups[0][1]
        for pid in r1_ids:
            pts_map[pid] = pts_map.get(pid, 0) + 3
        if len(r1_ids) == 1 and len(bps_groups) > 1:
            r2_ids = bps_groups[1][1]
            for pid in r2_ids:
                pts_map[pid] = pts_map.get(pid, 0) + 2
            if len(r2_ids) == 1 and len(bps_groups) > 2:
                r3_ids = bps_groups[2][1]
                if len(r3_ids) <= 4:
                    for pid in r3_ids:
                        pts_map[pid] = pts_map.get(pid, 0) + 1
        elif len(r1_ids) == 2 and len(bps_groups) > 1:
            r3_ids = bps_groups[1][1]
            if len(r3_ids) <= 4:
                for pid in r3_ids:
                    pts_map[pid] = pts_map.get(pid, 0) + 1


def extract_live_points_and_mins(live_payload, fixtures_raw=None):
    """Extract {element_id: total_points} and {element_id: minutes} with DGW-safe provisional bonus."""
    els = live_payload.get('elements', []) if isinstance(live_payload, dict) else []
    pts_map = {}
    mins_map = {}
    for el in els:
        eid = el.get('id')
        st = el.get('stats', {})
        pts_map[eid] = int(st.get('total_points') or 0)
        mins_map[eid] = int(st.get('minutes') or 0)

    # Primary DGW-safe path: compute per-fixture BPS directly from fixtures/?event={gw} stats
    if isinstance(fixtures_raw, list) and len(fixtures_raw) > 0:
        live_official_bonus_fixtures = set()
        for el in els:
            for ex in (el.get('explain') or []):
                fid = ex.get('fixture')
                if fid is None:
                    continue
                if any(
                    isinstance(s, dict)
                    and s.get('identifier') == 'bonus'
                    and (int(s.get('value') or 0) > 0 or int(s.get('points') or 0) > 0)
                    for s in (ex.get('stats') or [])
                ):
                    live_official_bonus_fixtures.add(fid)

        fix_players = {}
        for f in fixtures_raw:
            if not isinstance(f, dict) or f.get('postponed') or not f.get('started') or int(f.get('minutes') or 0) < 60:
                continue
            if f.get('id') in live_official_bonus_fixtures:
                continue
            f_stats = f.get('stats') or []
            bonus_entry = next((s for s in f_stats if isinstance(s, dict) and s.get('identifier') == 'bonus'), None)
            bonus_rows = ((bonus_entry.get('h') or []) + (bonus_entry.get('a') or [])) if bonus_entry else []
            if any(int((row or {}).get('value') or 0) > 0 for row in bonus_rows):
                continue
            bps_entry = next((s for s in f_stats if isinstance(s, dict) and s.get('identifier') == 'bps'), None)
            bps_rows = ((bps_entry.get('h') or []) + (bps_entry.get('a') or [])) if bps_entry else []
            players = []
            for row in bps_rows:
                bps_val = int((row or {}).get('value') or 0)
                pid = (row or {}).get('element')
                if pid and bps_val > 0:
                    players.append((pid, bps_val))
            if players:
                fix_players[f.get('id')] = players
        _award_provisional_bonus_groups(pts_map, fix_players)
        return pts_map, mins_map

    # Fallback path when fixtures upstream is unavailable: read per-fixture ex['stats']
    fix_players = {}
    fix_max_mins = {}
    fix_has_official_bonus = {}
    for el in els:
        eid = el.get('id')
        st = el.get('stats', {})
        cum_mins = int(st.get('minutes') or 0)
        cum_bps = int(st.get('bps') or 0)
        off_bonus = int(st.get('bonus') or 0)
        explain_list = el.get('explain', []) or []
        is_single_fx = len(explain_list) == 1
        for ex in explain_list:
            fid = ex.get('fixture')
            if fid is None:
                continue
            ex_stats = ex.get('stats', []) or []
            min_stat = next((s for s in ex_stats if isinstance(s, dict) and s.get('identifier') == 'minutes'), None)
            fx_mins = int(min_stat.get('value') or 0) if min_stat else (cum_mins if is_single_fx else 0)
            if fx_mins > fix_max_mins.get(fid, 0):
                fix_max_mins[fid] = fx_mins
            has_ex_bonus = any(s.get('identifier') == 'bonus' and int(s.get('points') or 0) > 0 for s in ex_stats)
            if has_ex_bonus or (is_single_fx and off_bonus > 0):
                fix_has_official_bonus[fid] = True
            bps_stat = next((s for s in ex_stats if isinstance(s, dict) and s.get('identifier') == 'bps'), None)
            fx_bps = int(bps_stat.get('value') or 0) if bps_stat else (cum_bps if is_single_fx else 0)
            if fx_mins > 0 and fx_bps > 0:
                fix_players.setdefault(fid, []).append((eid, fx_bps))

    eligible_fix_players = {
        fid: plist for fid, plist in fix_players.items()
        if not fix_has_official_bonus.get(fid, False) and fix_max_mins.get(fid, 0) >= 60
    }
    _award_provisional_bonus_groups(pts_map, eligible_fix_players)
    return pts_map, mins_map


def atomic_json_dump(data, file_path, create_backup=False):
    """Safely write JSON to an isolated temp file first, then atomically replace the target file."""
    temp_path = f"{file_path}.tmp.{os.getpid()}_{time.time_ns()}"
    try:
        with open(temp_path, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
        if create_backup and os.path.exists(file_path):
            bak_path = f"{file_path}.bak"
            bak_tmp = f"{bak_path}.tmp.{os.getpid()}_{time.time_ns()}"
            try:
                shutil.copyfile(file_path, bak_tmp)
                os.replace(bak_tmp, bak_path)
            except Exception as bak_exc:
                logging.debug("Could not rotate backup file %s: %s", bak_path, bak_exc)
                if os.path.exists(bak_tmp):
                    try:
                        os.remove(bak_tmp)
                    except Exception as rm_exc:
                        logging.debug("Could not remove temp backup %s: %s", bak_tmp, rm_exc)
        os.replace(temp_path, file_path)
    except Exception as e:
        if os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except Exception as rm_exc:
                logging.debug("Could not remove temp file %s: %s", temp_path, rm_exc)
        raise e

def check_data_has_changed(cached_data, new_output):
    """
    Compare cached data and new output to detect any meaningful changes:
    - Gameweek count / max_gw
    - League structure or team count
    - Team scores (points, hits, net_points, captain, chip) in any gameweek
    - Gameweek is_finished status
    Returns True if data changed, False if 100% identical.
    """
    if not cached_data or "leagues" not in cached_data:
        return True

    if cached_data.get("max_gw") != new_output.get("max_gw"):
        return True
    if cached_data.get("sync_status") != new_output.get("sync_status"):
        return True
    if bool(cached_data.get("season_finished")) != bool(new_output.get("season_finished")):
        return True
    if (cached_data.get("next_deadline") or {}) != (new_output.get("next_deadline") or {}):
        return True
    if (cached_data.get("events_deadlines") or []) != (new_output.get("events_deadlines") or []):
        return True

    cached_leagues = cached_data.get("leagues", {})
    new_leagues = new_output.get("leagues", {})

    if set(cached_leagues.keys()) != set(new_leagues.keys()):
        return True

    if (cached_data.get("overall_cup_meta") or {}) != (new_output.get("overall_cup_meta") or {}):
        return True

    for lid, new_l in new_leagues.items():
        cached_l = cached_leagues.get(lid, {})
        
        # Compare teams count and departed teams map
        if len(cached_l.get("teams", [])) != len(new_l.get("teams", [])):
            return True
        if (cached_l.get("departed_teams") or {}) != (new_l.get("departed_teams") or {}):
            return True
        if (cached_l.get("joined_teams") or {}) != (new_l.get("joined_teams") or {}):
            return True
        if (cached_l.get("cup") or {}) != (new_l.get("cup") or {}):
            return True

        # Compare gameweeks results
        cached_gws = cached_l.get("gameweeks", {})
        new_gws = new_l.get("gameweeks", {})

        if set(cached_gws.keys()) != set(new_gws.keys()):
            return True

        for gw_str, new_gw in new_gws.items():
            cached_gw = cached_gws.get(gw_str, {})
            if (cached_gw.get("is_finished") != new_gw.get("is_finished") or
                cached_gw.get("is_started") != new_gw.get("is_started") or
                cached_gw.get("data_checked") != new_gw.get("data_checked") or
                cached_gw.get("finalized") != new_gw.get("finalized") or
                cached_gw.get("picks_synced") != new_gw.get("picks_synced") or
                cached_gw.get("unstarted_teams") != new_gw.get("unstarted_teams")):
                return True
            
            # Compare results list
            c_res = {r["entry_id"]: r for r in cached_gw.get("results", [])}
            n_res = {r["entry_id"]: r for r in new_gw.get("results", [])}

            if set(c_res.keys()) != set(n_res.keys()):
                return True

            for eid, nr in n_res.items():
                cr = c_res.get(eid)
                if not cr:
                    return True
                # Check points, hits, net_points, total_points, captain, chip, bench_points, team_value, bank, transfers
                if (cr.get("points") != nr.get("points") or
                    cr.get("hits") != nr.get("hits") or
                    cr.get("net_points") != nr.get("net_points") or
                    cr.get("total_points") != nr.get("total_points") or
                    cr.get("captain") != nr.get("captain") or
                    cr.get("chip") != nr.get("chip") or
                    cr.get("bench_points") != nr.get("bench_points") or
                    cr.get("team_value") != nr.get("team_value") or
                    cr.get("bank") != nr.get("bank") or
                    cr.get("transfers_count") != nr.get("transfers_count") or
                    cr.get("transfers_net_impact") != nr.get("transfers_net_impact")):
                    return True

        # Check active GW squads for auto_subs or player status updates
        max_gw_s = str(new_output.get("max_gw", ""))
        if max_gw_s:
            c_squads = cached_l.get("squads", {})
            n_squads = new_l.get("squads", {})
            for r in new_gws.get(max_gw_s, {}).get("results", []):
                s_key = f"{r['entry_id']}_{max_gw_s}"
                csq = c_squads.get(s_key, {})
                nsq = n_squads.get(s_key, {})
                if csq.get("auto_subs") != nsq.get("auto_subs"):
                    return True
                c_start = [(p.get("id"), p.get("points"), p.get("not_played_yet")) for p in csq.get("starting", [])]
                n_start = [(p.get("id"), p.get("points"), p.get("not_played_yet")) for p in nsq.get("starting", [])]
                if c_start != n_start:
                    return True

    return False


def fetch_overall_cup_meta(cached_meta=None):
    """Fetch Official Overall FPL Cup status (league 314) once per sync with cache fallback."""
    fallback = dict(cached_meta) if isinstance(cached_meta, dict) else {}
    try:
        resp = fetch('https://fantasy.premierleague.com/api/league/314/cup-status/', retries=2, delay=1.0, timeout=12)
        if isinstance(resp, dict):
            qual_ev = resp.get('qualification_event')
            return {
                "cup_league_id": resp.get('league') or fallback.get('cup_league_id'),
                "qualification_event": qual_ev if qual_ev is not None else fallback.get('qualification_event'),
                "qualification_numbers": resp.get('qualification_numbers') or fallback.get('qualification_numbers'),
                "name": resp.get('name') or fallback.get('name') or "Overall Cup",
            }
    except Exception as exc:
        logging.debug("Overall Cup meta fetch skipped (using cache): %s", exc)
    return fallback


def fetch_mini_league_cup(lid, cached_cup_ml=None):
    """Fetch Official Mini-League Cup status & knockout matches (when cup_league exists)."""
    fallback = dict(cached_cup_ml) if isinstance(cached_cup_ml, dict) else {"status": {}, "matches": []}
    try:
        st_resp = fetch(f'https://fantasy.premierleague.com/api/league/{lid}/cup-status/', retries=2, delay=1.0, timeout=12)
        if not isinstance(st_resp, dict):
            return fallback
        qual_ev = st_resp.get('qualification_event')
        cup_lid = st_resp.get('league')
        raw_ml_name = (st_resp.get('name') or '').strip()
        clean_ml_name = re.sub(r'(\bcup)(\s+cup)+$', r'\1', raw_ml_name, flags=re.IGNORECASE)
        status_obj = {
            "name": clean_ml_name,
            "qualifying_league": st_resp.get('qualifying_league') or lid,
            "qualification_event": qual_ev,
            "start_event": (int(qual_ev) + 1) if qual_ev is not None else None,
            "qualification_numbers": st_resp.get('qualification_numbers'),
            "has_byes": bool(st_resp.get('has_byes')),
            "draw_type": st_resp.get('draw_type') or 'r',
            "cup_league_id": cup_lid,
        }
        matches_list = []
        if cup_lid:
            page = 1
            while page <= 20:
                m_resp = fetch(f'https://fantasy.premierleague.com/api/leagues-h2h-matches/league/{cup_lid}/?page={page}', retries=2, delay=1.0, timeout=12)
                if not isinstance(m_resp, dict):
                    break
                for m in (m_resp.get('results') or []):
                    matches_list.append({
                        "id": m.get('id'),
                        "event": m.get('event'),
                        "round": m.get('knockout_name') or '',
                        "is_bye": bool(m.get('is_bye')),
                        "winner": m.get('winner'),
                        "tiebreak": m.get('tiebreak'),
                        "e1": m.get('entry_1_entry'),
                        "e1_name": m.get('entry_1_name'),
                        "e1_player": m.get('entry_1_player_name'),
                        "e1_pts": m.get('entry_1_points'),
                        "e2": m.get('entry_2_entry'),
                        "e2_name": m.get('entry_2_name'),
                        "e2_player": m.get('entry_2_player_name'),
                        "e2_pts": m.get('entry_2_points'),
                    })
                if not m_resp.get('has_next'):
                    break
                page += 1
        elif fallback.get("matches"):
            matches_list = []
        return {"status": status_obj, "matches": matches_list}
    except Exception as exc:
        logging.debug("Mini-league cup fetch skipped for League %s (using cache): %s", lid, exc)
        return fallback


def _normalize_cup_match(m):
    """Normalize an Official FPL cup match object into our compact JSON schema."""
    return {
        "id": m.get("id"),
        "event": m.get("event"),
        "round": m.get("knockout_name") or m.get("round") or "",
        "is_bye": bool(m.get("is_bye")),
        "winner": m.get("winner"),
        "tiebreak": m.get("tiebreak"),
        "e1": m.get("entry_1_entry") if "entry_1_entry" in m else m.get("e1"),
        "e1_name": m.get("entry_1_name") if "entry_1_name" in m else m.get("e1_name"),
        "e1_player": m.get("entry_1_player_name") if "entry_1_player_name" in m else m.get("e1_player"),
        "e1_pts": m.get("entry_1_points") if "entry_1_points" in m else m.get("e1_pts"),
        "e2": m.get("entry_2_entry") if "entry_2_entry" in m else m.get("e2"),
        "e2_name": m.get("entry_2_name") if "entry_2_name" in m else m.get("e2_name"),
        "e2_player": m.get("entry_2_player_name") if "entry_2_player_name" in m else m.get("e2_player"),
        "e2_pts": m.get("entry_2_points") if "entry_2_points" in m else m.get("e2_pts"),
    }


def fetch_overall_cup_entry_history(overall_cup_id, eid):
    """Fetch complete multi-round Overall Cup match history for an entry via H2H matches endpoint."""
    if not overall_cup_id or not eid:
        return None
    all_matches = []
    page = 1
    while page <= 5:
        try:
            resp = fetch(
                f'https://fantasy.premierleague.com/api/leagues-h2h-matches/league/{overall_cup_id}/?page={page}&entry={eid}',
                retries=2,
                delay=1.0,
                timeout=12,
            )
            if not isinstance(resp, dict):
                break
            results = resp.get('results') or []
            for m in results:
                if isinstance(m, dict) and m.get('event'):
                    all_matches.append(_normalize_cup_match(m))
            if not resp.get('has_next'):
                break
            page += 1
        except Exception as exc:
            logging.debug("Overall Cup H2H history fetch skipped for %s page %s: %s", eid, page, exc)
            return all_matches if all_matches else None
    return all_matches


def extract_overall_cup_entry(e_summary, eid, overall_cup_id, overall_qual_gw, max_gw, cached_entry_cup=None, h2h_history_matches=None):
    """Extract & preserve multi-round Official Overall FPL Cup matches and survival status for one entry."""
    has_summary = isinstance(e_summary, dict) and bool(overall_cup_id)
    has_h2h_hist = isinstance(h2h_history_matches, list)
    if not has_summary and not has_h2h_hist:
        return cached_entry_cup if isinstance(cached_entry_cup, dict) else {"status": "pending", "eliminated_gw": None, "matches": []}

    merged_by_event = {}
    if isinstance(cached_entry_cup, dict):
        for cm in (cached_entry_cup.get("matches") or []):
            if isinstance(cm, dict):
                ev = int(cm.get("event") or 0)
                if ev > 0:
                    merged_by_event[ev] = dict(cm)

    if has_h2h_hist:
        for hm in h2h_history_matches:
            if isinstance(hm, dict):
                ev = int(hm.get("event") or 0)
                if ev > 0:
                    merged_by_event[ev] = dict(hm)

    if has_summary:
        raw_matches = (e_summary.get("leagues") or {}).get("cup_matches") or []
        filtered = [m for m in raw_matches if m.get("league") == overall_cup_id]
        for m in filtered:
            norm = _normalize_cup_match(m)
            ev = int(norm.get("event") or 0)
            if ev > 0:
                merged_by_event[ev] = norm

    norm_matches = sorted(merged_by_event.values(), key=lambda m: (int(m.get("event") or 0), int(m.get("id") or 0)))

    qual_start = (int(overall_qual_gw) + 1) if overall_qual_gw is not None else 15
    if not norm_matches:
        if has_summary:
            classic_314 = next((c for c in (e_summary.get("leagues") or {}).get("classic") or [] if c.get("id") == 314), None)
            if max_gw >= qual_start and classic_314 is not None and classic_314.get("cup_qualified") is False:
                return {"status": "not_qualified", "eliminated_gw": None, "matches": []}
        elif isinstance(cached_entry_cup, dict) and cached_entry_cup.get("status"):
            return cached_entry_cup
        return {"status": "not_qualified" if max_gw >= qual_start else "pending", "eliminated_gw": None, "matches": []}

    eliminated_gw = None
    for m in norm_matches:
        w = m.get("winner")
        if w is not None and int(w) != int(eid):
            eliminated_gw = int(m.get("event") or 0) or None
            break

    if eliminated_gw is not None:
        status = "eliminated"
    else:
        latest_m = norm_matches[-1]
        if int(latest_m.get("event") or 0) == int(max_gw) and latest_m.get("is_bye"):
            status = "bye"
        else:
            status = "alive"

    return {
        "status": status,
        "eliminated_gw": eliminated_gw,
        "matches": norm_matches,
    }


def sync_cup_opponent_picks(leagues_output, max_gw, overall_qual_gw, base_dir, current_season, gw_checked_map=None):
    """Fetch & cache external Overall Cup opponent picks across all Cup GWs and finalize settled rounds."""
    qual_start = (int(overall_qual_gw) + 1) if overall_qual_gw is not None else 15
    if max_gw < qual_start:
        return False

    # Discover all Cup GWs present in Tier-1 leagues (>= qual_start and <= max_gw)
    gws_to_check_set = {max_gw}
    if max_gw - 1 >= qual_start:
        gws_to_check_set.add(max_gw - 1)
    for l_data in leagues_output.values():
        if not isinstance(l_data, dict) or int(l_data.get("tier") or 1) != 1:
            continue
        ov_entries = ((l_data.get("cup") or {}).get("overall_cup") or {}).get("entries") or {}
        for e_cup in ov_entries.values():
            for m in (e_cup.get("matches") or []):
                ev = int(m.get("event") or 0)
                if qual_start <= ev <= max_gw:
                    gws_to_check_set.add(ev)

    any_file_written = False
    for tgw in sorted(gws_to_check_set):
        opp_eids = set()
        for l_data in leagues_output.values():
            if not isinstance(l_data, dict) or int(l_data.get("tier") or 1) != 1:
                continue
            member_ids = {int(t["entry_id"]) for t in (l_data.get("teams") or []) if t.get("entry_id")}
            ov_entries = ((l_data.get("cup") or {}).get("overall_cup") or {}).get("entries") or {}
            for eid_str, e_cup in ov_entries.items():
                eid_int = int(eid_str)
                for m in (e_cup.get("matches") or []):
                    if int(m.get("event") or 0) != tgw or m.get("is_bye"):
                        continue
                    e1, e2 = m.get("e1"), m.get("e2")
                    opp_id = e2 if e1 == eid_int else e1
                    if opp_id and int(opp_id) not in member_ids:
                        opp_eids.add(int(opp_id))

        if not opp_eids:
            continue

        opp_path = os.path.join(base_dir, 'data', f'cup_opponents_gw{tgw}.json')
        existing_opps = {}
        existing_payload = None
        if os.path.exists(opp_path):
            try:
                with open(opp_path, 'r', encoding='utf-8') as f_opp:
                    existing_payload = json.load(f_opp)
                if isinstance(existing_payload, dict) and existing_payload.get("season") == current_season:
                    existing_opps = dict(existing_payload.get("opponents") or {})
            except Exception:
                existing_opps = {}

        is_tgw_checked = bool((gw_checked_map or {}).get(tgw))
        already_finalized = bool(
            isinstance(existing_payload, dict)
            and existing_payload.get("season") == current_season
            and existing_payload.get("finalized") is True
        )
        missing_only = sorted(eid for eid in opp_eids if str(eid) not in existing_opps)
        if is_tgw_checked and not already_finalized:
            # One-time finalization refresh to lock official automatic_subs, final pts, and ov_rank
            ids_to_fetch = sorted(opp_eids)
        else:
            ids_to_fetch = missing_only

        if ids_to_fetch:
            mode_label = "finalizing settled" if (is_tgw_checked and not already_finalized) else "new"
            print(f"Fetching Overall Cup opponent picks for GW {tgw} ({len(ids_to_fetch)} {mode_label}, {len(existing_opps)} cached)...")
            def _fetch_opp_picks(opp_id):
                try:
                    p_resp = fetch(f'https://fantasy.premierleague.com/api/entry/{opp_id}/event/{tgw}/picks/', retries=2, delay=1.0, timeout=12)
                    if not isinstance(p_resp, dict) or not p_resp.get('picks'):
                        return (opp_id, None)
                    eh = p_resp.get('entry_history') or {}
                    compact_picks = [
                        [
                            int(pk.get('element')),
                            int(pk.get('position') or 0),
                            int(pk.get('multiplier') or 0),
                            1 if pk.get('is_captain') else 0,
                            1 if pk.get('is_vice_captain') else 0,
                            int(pk.get('element_type') or 0),
                        ]
                        for pk in (p_resp.get('picks') or [])
                        if pk.get('element')
                    ]
                    compact_subs = [
                        [int(s.get('element_in')), int(s.get('element_out'))]
                        for s in (p_resp.get('automatic_subs') or [])
                        if s.get('element_in') and s.get('element_out')
                    ]
                    return (opp_id, {
                        "chip": p_resp.get('active_chip'),
                        "hits": int(eh.get('event_transfers_cost') or 0),
                        "pts": int(eh.get('points') or 0),
                        "ov_rank": eh.get('overall_rank'),
                        "as": compact_subs,
                        "p": compact_picks,
                    })
                except Exception as exc:
                    logging.debug("Cup opponent picks fetch skipped for %s GW %s: %s", opp_id, tgw, exc)
                    return (opp_id, None)

            opp_fetch_errors = 0
            with ThreadPoolExecutor(max_workers=5) as opp_exec:
                for opp_id, rec in opp_exec.map(_fetch_opp_picks, ids_to_fetch):
                    if rec:
                        existing_opps[str(opp_id)] = rec
                    else:
                        opp_fetch_errors += 1

        is_now_finalized = bool(
            is_tgw_checked
            and (opp_fetch_errors == 0 if ids_to_fetch else True)
            and (already_finalized or all(str(eid) in existing_opps for eid in opp_eids))
        )
        new_payload = {
            "gw": tgw,
            "season": current_season,
            "finalized": is_now_finalized,
            "opponents": existing_opps,
        }
        if new_payload != existing_payload and existing_opps:
            os.makedirs(os.path.dirname(opp_path), exist_ok=True)
            atomic_json_dump(new_payload, opp_path, create_backup=False)
            any_file_written = True
            print(f" -> Saved {len(existing_opps)} Overall Cup opponent picks -> data/cup_opponents_gw{tgw}.json (finalized={is_now_finalized})")

    return any_file_written


def _safe_float(val, default=0.0):
    try:
        if val is None or val == "":
            return default
        return float(val)
    except (TypeError, ValueError):
        return default


def _safe_int(val, default=0):
    try:
        if val is None or val == "":
            return default
        return int(float(val))
    except (TypeError, ValueError):
        return default


def build_hybrid_transfer_suggestions(
    elements,
    teams_by_id,
    element_types,
    max_gw,
    upcoming_gw,
    all_fixtures,
    azure_ts_data,
    leagues_output,
):
    """Build hybrid 1-GW and 3-GW transfer suggestions blending official FPL data, FDR fixtures, and Azure xP."""
    horizon_gws = [g for g in (upcoming_gw, upcoming_gw + 1, upcoming_gw + 2) if 1 <= int(g) <= 38]
    if not horizon_gws:
        horizon_gws = [min(38, max(1, int(max_gw or 1)))]
    horizon_set = set(horizon_gws)

    # 1. Build club -> gw -> fixture list map
    team_gw_fixtures = {}
    if isinstance(all_fixtures, list):
        for fx in all_fixtures:
            ev = fx.get("event")
            if ev not in horizon_set or fx.get("postponed"):
                continue
            th = fx.get("team_h")
            ta = fx.get("team_a")
            if th and ta:
                team_gw_fixtures.setdefault(th, {}).setdefault(ev, []).append({
                    "gw": ev,
                    "opp": teams_by_id.get(ta, "PL"),
                    "h": True,
                    "fdr": _safe_int(fx.get("team_h_difficulty"), 3),
                })
                team_gw_fixtures.setdefault(ta, {}).setdefault(ev, []).append({
                    "gw": ev,
                    "opp": teams_by_id.get(th, "PL"),
                    "h": False,
                    "fdr": _safe_int(fx.get("team_a_difficulty"), 3),
                })

    # 2. Index Azure player signals (when available)
    azure_by_id = {}
    if isinstance(azure_ts_data, dict):
        for cat_key in ("GoalKeepers", "Defenders", "Midfielders", "Forwards"):
            for item in azure_ts_data.get(cat_key) or []:
                if not isinstance(item, dict):
                    continue
                for sub_key in ("ValuePlayer", "GoodPlayer"):
                    sub = item.get(sub_key)
                    if not isinstance(sub, dict):
                        continue
                    pid = _safe_int(sub.get("Id"), 0)
                    if pid <= 0:
                        continue
                    prev = azure_by_id.get(pid)
                    axp = _safe_float(sub.get("ExpectedPoints"), 0.0)
                    apct = _safe_int(sub.get("PercentMinutesRecentMatches"), 0)
                    if prev is None or axp > prev["xp"]:
                        azure_by_id[pid] = {
                            "xp": axp,
                            "val": _safe_float(sub.get("PlayerValue"), 0.0),
                            "recent_pct": apct,
                        }

    fdr_mult_map = {1: 1.22, 2: 1.14, 3: 1.00, 4: 0.86, 5: 0.74}
    total_possible_mins = max(1, _safe_int(max_gw, 1) * 90)
    all_records = {}

    # Shared club fixture schedule across [upcoming_gw, upcoming_gw + 1, upcoming_gw + 2]
    club_fx = {}
    for tid_k, club_short in teams_by_id.items():
        c_list = []
        for gw_num in horizon_gws:
            gw_matches = team_gw_fixtures.get(tid_k, {}).get(gw_num, [])
            if not gw_matches:
                c_list.append({"gw": gw_num, "opp": "BGW", "h": False, "fdr": 5, "bgw": True})
            else:
                for m in gw_matches:
                    c_list.append(m)
        club_fx[club_short] = c_list

    # 3. Compute in-house + hybrid xP for every player
    for pid, p in elements.items():
        pos = element_types.get(p.get("element_type"), "MID")
        tid = _safe_int(p.get("team"), 0)
        cost = round(_safe_float(p.get("now_cost"), 0) / 10.0, 1)
        ep_next = max(0.0, _safe_float(p.get("ep_next"), 0.0))
        form = max(0.0, _safe_float(p.get("form"), 0.0))
        ppg = max(0.0, _safe_float(p.get("points_per_game"), 0.0))
        minutes = max(0, _safe_int(p.get("minutes"), 0))
        sel_pct = max(0.0, _safe_float(p.get("selected_by_percent"), 0.0))
        status = (p.get("status") or "a").strip().lower()
        raw_chance = p.get("chance_of_playing_next_round")

        if raw_chance is None:
            chance = 0 if status in ("i", "s", "u") else 100
        else:
            chance = max(0, min(100, _safe_int(raw_chance, 100)))

        min_pct = min(100, round((minutes / total_possible_mins) * 100))
        az = azure_by_id.get(pid)
        if az and az.get("recent_pct", 0) > min_pct:
            min_pct = min(100, int(az["recent_pct"]))

        cs90 = max(0.0, _safe_float(p.get("clean_sheets_per_90"), 0.0))
        saves90 = max(0.0, _safe_float(p.get("saves_per_90"), 0.0))
        xg90 = max(0.0, _safe_float(p.get("expected_goals_per_90"), 0.0))
        xa90 = max(0.0, _safe_float(p.get("expected_assists_per_90"), 0.0))

        if pos == "GKP":
            underlying = 2.0 + 4.0 * cs90 + 0.33 * saves90 + 0.03 * form
        elif pos == "DEF":
            underlying = 2.0 + 4.0 * cs90 + 6.0 * xg90 + 3.0 * xa90
        elif pos == "MID":
            underlying = 2.0 + 1.0 * cs90 + 5.0 * xg90 + 3.0 * xa90
        else:
            underlying = 2.0 + 4.0 * xg90 + 3.0 * xa90

        blended_base = 0.40 * ep_next + 0.30 * form + 0.15 * ppg + 0.15 * underlying
        if minutes > 0:
            base_match_pts = max(0.5, min(11.0, blended_base))
        else:
            base_match_pts = max(0.0, min(2.0, blended_base))

        if status in ("i", "s", "u") and chance == 0:
            mins_factor = 0.0
        elif minutes == 0:
            mins_factor = 0.2
        else:
            mins_factor = 0.45 + 0.55 * (min_pct / 100.0)

        gw_xps = []
        for idx, gw_num in enumerate(horizon_gws):
            gw_matches = team_gw_fixtures.get(tid, {}).get(gw_num, [])
            if not gw_matches:
                gw_xps.append(0.0)
                continue

            gw_raw_xp = 0.0
            for m in gw_matches:
                mult = fdr_mult_map.get(m["fdr"], 1.0) * (1.05 if m["h"] else 0.96)
                gw_raw_xp += base_match_pts * mult * mins_factor
            if len(gw_matches) >= 2:
                gw_raw_xp *= 0.94

            if idx == 0:
                avail = chance / 100.0
            elif status == "d":
                avail = min(1.0, (chance / 100.0) + 0.25)
            elif status in ("i", "s", "u"):
                avail = 0.35 * (chance / 100.0)
            else:
                avail = 1.0
            gw_xps.append(gw_raw_xp * avail)

        gw1_is_bgw = bool(team_gw_fixtures.get(tid, {}).get(upcoming_gw, []) == [])
        if az and az["xp"] > 0 and not gw1_is_bgw and status == "a":
            xp1 = round(0.55 * az["xp"] + 0.45 * gw_xps[0], 1)
            xp3 = round(xp1 + gw_xps[1] + gw_xps[2], 1)
            src = "hybrid"
        else:
            xp1 = round(gw_xps[0], 1)
            xp3 = round(sum(gw_xps), 1)
            src = "fpl"

        val1 = round(xp1 / cost, 2) if cost > 0 else 0.0
        val3 = round(xp3 / cost, 2) if cost > 0 else 0.0
        news_str = (p.get("news") or "").strip()[:120]

        rec = {
            "id": pid,
            "name": p.get("web_name", ""),
            "team": teams_by_id.get(tid, "PL"),
            "pos": pos,
            "cost": cost,
            "xp1": xp1,
            "xp3": xp3,
            "val1": val1,
            "val3": val3,
            "form": round(form, 1),
            "min_pct": min_pct,
            "chance": chance,
            "status": status,
            "sel_pct": round(sel_pct, 1),
            "src": src,
        }
        if news_str:
            rec["news"] = news_str
        all_records[pid] = rec

    # 4. Curate pool (~65-80 candidates across 4 positions)
    pos_caps = {"GKP": 12, "DEF": 24, "MID": 26, "FWD": 18}
    pool = []
    pool_ids = set()
    for pos, cap in pos_caps.items():
        cands = [
            rec for rec in all_records.values()
            if rec["pos"] == pos
            and rec["status"] in ("a", "d")
            and rec["chance"] >= 50
            and (rec["min_pct"] >= 25 or rec["id"] in azure_by_id)
            and rec["xp3"] > 0
        ]
        chosen_ids = set()
        slice_n = max(6, (cap * 2) // 3)
        for sort_key in ("xp1", "xp3", "val1", "val3"):
            top_slice = sorted(cands, key=lambda r: (r[sort_key], r["xp3"], -r["cost"]), reverse=True)[:slice_n]
            chosen_ids.update(r["id"] for r in top_slice)
        for r in cands:
            if r["id"] in azure_by_id:
                chosen_ids.add(r["id"])
        curated = sorted(
            [all_records[cid] for cid in chosen_ids if cid in all_records],
            key=lambda r: (r["xp1"], r["xp3"], r["val1"]),
            reverse=True,
        )[:cap]
        for r in curated:
            pool.append(r)
            pool_ids.add(r["id"])

    # 5. Build squad_index ONLY from each Tier 1 team's latest GW squad
    squad_index = {}
    for l_obj in (leagues_output or {}).values():
        if _safe_int(l_obj.get("tier"), 1) != 1:
            continue
        squads_map = l_obj.get("squads") or {}
        latest_by_eid = {}
        for s_key, s_data in squads_map.items():
            if not isinstance(s_data, dict) or "_" not in str(s_key):
                continue
            parts = str(s_key).rsplit("_", 1)
            eid_str, gw_num = parts[0], _safe_int(parts[1], 0)
            prev = latest_by_eid.get(eid_str)
            if prev is None or gw_num > prev[0]:
                latest_by_eid[eid_str] = (gw_num, s_data)
        for _gw_n, s_data in latest_by_eid.values():
            for p_entry in (s_data.get("starting") or []) + (s_data.get("bench") or []):
                pid = _safe_int(p_entry.get("id"), 0)
                if pid > 0 and pid not in pool_ids and pid in all_records:
                    squad_index[str(pid)] = all_records[pid]

    # 6. Backward-compatible GoalKeepers/Defenders/Midfielders/Forwards lists
    def _to_legacy_player(rec):
        c_fx = club_fx.get(rec["team"], [])
        return {
            "Id": rec["id"],
            "PlayerWebName": rec["name"],
            "TeamName": rec["team"],
            "Difficulty": c_fx[0]["fdr"] if c_fx else 0,
            "ChanceOfPlaying": rec["chance"],
            "MinutesLastMatch": 90 if rec["min_pct"] >= 60 else 0,
            "PercentMinutesRecentMatches": rec["min_pct"],
            "FplPlayerPosition": {"GKP": 1, "DEF": 2, "MID": 3, "FWD": 4}.get(rec["pos"], 3),
            "Cost": rec["cost"],
            "ExpectedPoints": rec["xp1"],
            "PlayerValue": rec["val1"],
        }

    legacy_cats = {}
    for cat_key, pos, count in (
        ("GoalKeepers", "GKP", 2),
        ("Defenders", "DEF", 5),
        ("Midfielders", "MID", 5),
        ("Forwards", "FWD", 3),
    ):
        az_list = azure_ts_data.get(cat_key) if isinstance(azure_ts_data, dict) else None
        if az_list:
            legacy_cats[cat_key] = az_list
        else:
            pos_pool = [r for r in pool if r["pos"] == pos]
            by_best = sorted(pos_pool, key=lambda r: (r["xp1"], r["xp3"]), reverse=True)[:count]
            by_val = sorted(pos_pool, key=lambda r: (r["val1"], r["xp1"]), reverse=True)[:count]
            pairs = []
            for idx in range(min(len(by_best), len(by_val))):
                pairs.append({
                    "GoodPlayer": _to_legacy_player(by_best[idx]),
                    "ValuePlayer": _to_legacy_player(by_val[idx]),
                })
            legacy_cats[cat_key] = pairs

    return {
        "version": 2,
        "engine": "hybrid" if azure_by_id else "fpl",
        "gw": upcoming_gw,
        "horizon_gws": horizon_gws,
        "club_fx": club_fx,
        "pool": pool,
        "squad_index": squad_index,
        **legacy_cats,
    }


def resolve_lineup_and_points(
    picks,
    chip,
    auto_subs,
    elements,
    teams_by_id,
    element_types,
    live_pts_gw,
    live_mins_gw,
    gw_is_fin,
    finished_tids,
    unstarted_tids,
):
    """Resolve starting 11, bench, auto-subs, Cap->VC promotion, and gross/bench points."""
    raw_picks = [dict(p) for p in picks]

    cap_pick = next((p for p in raw_picks if p.get('is_captain')), None)
    vc_pick = next((p for p in raw_picks if p.get('is_vice_captain')), None)
    orig_cap_id = cap_pick['element'] if cap_pick else None
    orig_vc_id = vc_pick['element'] if vc_pick else None

    capt_name = "-"
    if cap_pick:
        el_info = elements.get(cap_pick['element'], {})
        capt_name = el_info.get('web_name', 'Captain')

    actual_starters_picks = [dict(p) for p in raw_picks if p.get('position', 1) <= 11]
    actual_bench_picks = [dict(p) for p in raw_picks if p.get('position', 1) > 11]
    final_auto_subs = list(auto_subs or [])
    is_bboost = chip in ('bboost', 'bench_boost')
    default_cap_mult = 3 if chip in ('3xc', 'triple_captain') else 2

    # 1. Apply official FPL automatic substitutions (when confirmed by FPL)
    if auto_subs:
        for sub in auto_subs:
            el_in = sub.get('element_in')
            el_out = sub.get('element_out')
            s_match = next((p for p in actual_starters_picks if p['element'] == el_out), None)
            b_match = next((p for p in actual_bench_picks if p['element'] == el_in), None)
            if s_match and b_match:
                s_idx = actual_starters_picks.index(s_match)
                b_idx = actual_bench_picks.index(b_match)
                b_match_copy = dict(b_match)
                b_match_copy['multiplier'] = b_match.get('multiplier') if b_match.get('multiplier', 0) > 0 else 1
                s_match_copy = dict(s_match)
                s_match_copy['multiplier'] = 0
                actual_starters_picks[s_idx] = b_match_copy
                actual_bench_picks[b_idx] = s_match_copy
                if s_match.get('is_captain'):
                    s_match_copy['is_captain'] = False
    elif not is_bboost:
        # 2. Provisional Real-Time Auto-Substitutions during live matches
        bench_sorted = sorted(actual_bench_picks, key=lambda x: x.get('position', 99))
        used_bench_elements = set()

        for s_pick in list(actual_starters_picks):
            s_eid = s_pick['element']
            s_info = elements.get(s_eid, {})
            s_tid = s_info.get('team')
            s_finished = gw_is_fin or (s_tid in finished_tids)
            s_mins = live_mins_gw.get(s_eid, 0)

            if s_finished and s_mins == 0:
                s_pos_type = element_types.get(s_info.get('element_type'), 'MID')
                for b_pick in bench_sorted:
                    b_eid = b_pick['element']
                    if b_eid in used_bench_elements:
                        continue
                    b_info = elements.get(b_eid, {})
                    b_tid = b_info.get('team')
                    b_finished = gw_is_fin or (b_tid in finished_tids)
                    b_mins = live_mins_gw.get(b_eid, 0)
                    if b_finished and b_mins == 0:
                        continue
                    b_pos_type = element_types.get(b_info.get('element_type'), 'MID')

                    if (s_pos_type == 'GKP') != (b_pos_type == 'GKP'):
                        continue

                    hypo_starters = [p for p in actual_starters_picks if p['element'] != s_eid] + [b_pick]
                    hypo_types = [element_types.get(elements.get(p['element'], {}).get('element_type'), 'MID') for p in hypo_starters]
                    if (
                        hypo_types.count('GKP') == 1
                        and hypo_types.count('DEF') >= 3
                        and hypo_types.count('MID') >= 2
                        and hypo_types.count('FWD') >= 1
                    ):
                        if b_mins == 0 and not b_finished:
                            used_bench_elements.add(b_eid)
                            break
                        s_idx = actual_starters_picks.index(s_pick)
                        b_idx = actual_bench_picks.index(b_pick)

                        b_copy = dict(b_pick)
                        b_copy['multiplier'] = 1
                        s_copy = dict(s_pick)
                        s_copy['multiplier'] = 0

                        actual_starters_picks[s_idx] = b_copy
                        actual_bench_picks[b_idx] = s_copy
                        used_bench_elements.add(b_eid)
                        final_auto_subs.append({
                            "element_in": b_eid,
                            "element_out": s_eid,
                            "is_provisional": True
                        })
                        if s_pick.get('is_captain'):
                            s_copy['is_captain'] = False
                        break

    # 3. Robust Captain and Vice-Captain Resolution
    scoring_pool = actual_starters_picks + (actual_bench_picks if is_bboost else [])
    orig_cap_in_pool = next((p for p in scoring_pool if p['element'] == orig_cap_id), None)
    orig_cap_tid = elements.get(orig_cap_id, {}).get('team') if orig_cap_id else None
    orig_cap_fixture_fin = gw_is_fin or (orig_cap_tid in finished_tids)
    orig_cap_played_zero = orig_cap_fixture_fin and live_mins_gw.get(orig_cap_id, 0) == 0

    orig_vc_tid = elements.get(orig_vc_id, {}).get('team') if orig_vc_id else None
    orig_vc_fixture_fin = gw_is_fin or (orig_vc_tid in finished_tids)
    orig_vc_played_zero = orig_vc_fixture_fin and live_mins_gw.get(orig_vc_id, 0) == 0

    active_vc_in_pool = next((p for p in scoring_pool if p['element'] == orig_vc_id), None)
    fpl_promoted_vc = active_vc_in_pool and active_vc_in_pool.get('multiplier', 1) >= 2
    cap_failed = (orig_cap_in_pool is None) or orig_cap_played_zero or (orig_cap_in_pool.get('multiplier') == 0)

    if orig_vc_id and active_vc_in_pool and ((cap_failed and not orig_vc_played_zero) or fpl_promoted_vc):
        active_vc_in_pool['multiplier'] = default_cap_mult
        active_vc_in_pool['is_captain'] = True
        active_vc_in_pool['is_vice_captain'] = False
        if orig_cap_in_pool and orig_cap_in_pool['element'] != active_vc_in_pool['element']:
            orig_cap_in_pool['is_captain'] = False
            if orig_cap_in_pool.get('multiplier', 1) > 1:
                orig_cap_in_pool['multiplier'] = 1
        for bp in actual_bench_picks:
            if bp['element'] == orig_cap_id:
                bp['is_captain'] = False
                bp['multiplier'] = 0
        vc_info = elements.get(orig_vc_id, {})
        capt_name = vc_info.get('web_name', 'Captain')
    elif orig_cap_in_pool:
        orig_cap_in_pool['multiplier'] = 0 if orig_cap_played_zero else default_cap_mult
        orig_cap_in_pool['is_captain'] = True
        cap_info = elements.get(orig_cap_id, {})
        capt_name = cap_info.get('web_name', 'Captain')
    elif orig_cap_id:
        for bp in actual_bench_picks:
            if bp['element'] == orig_cap_id:
                bp['is_captain'] = True
                bp['multiplier'] = 0
        cap_info = elements.get(orig_cap_id, {})
        capt_name = cap_info.get('web_name', 'Captain')

    starters = []
    for p in actual_starters_picks:
        pid = p['element']
        mult = p.get('multiplier', 1)
        is_cap = p.get('is_captain', False)
        is_vice = p.get('is_vice_captain', False)
        el_info = elements.get(pid, {})
        el_tid = el_info.get('team')
        team_code = teams_by_id.get(el_tid, 'PL')
        pos_code = element_types.get(el_info.get('element_type'), 'MID')
        p_pts = live_pts_gw.get(pid, 0)
        not_played = (not gw_is_fin) and (el_tid in unstarted_tids)
        p_obj = {
            "id": pid,
            "name": el_info.get('web_name', 'Player'),
            "pos": pos_code,
            "team": team_code,
            "team_code": el_info.get('team_code', 0),
            "points": p_pts * mult,
            "raw_points": p_pts,
            "multiplier": mult,
            "is_captain": is_cap,
            "is_vice": is_vice,
            "not_played_yet": not_played
        }
        if is_cap:
            capt_name = el_info.get('web_name', 'Captain')
        starters.append(p_obj)

    bench = []
    for p in actual_bench_picks:
        pid = p['element']
        mult = p.get('multiplier', 1) if is_bboost else 1
        is_cap = p.get('is_captain', False)
        is_vice = p.get('is_vice_captain', False)
        el_info = elements.get(pid, {})
        el_tid = el_info.get('team')
        team_code = teams_by_id.get(el_tid, 'PL')
        pos_code = element_types.get(el_info.get('element_type'), 'MID')
        p_pts = live_pts_gw.get(pid, 0)
        not_played = (not gw_is_fin) and (el_tid in unstarted_tids)
        p_obj = {
            "id": pid,
            "name": el_info.get('web_name', 'Player'),
            "pos": pos_code,
            "team": team_code,
            "team_code": el_info.get('team_code', 0),
            "points": p_pts * (mult if mult > 0 else 1),
            "raw_points": p_pts,
            "multiplier": mult,
            "is_captain": is_cap,
            "is_vice": is_vice,
            "not_played_yet": not_played
        }
        if is_cap:
            capt_name = el_info.get('web_name', 'Captain')
        bench.append(p_obj)

    start_raw = sum(p['points'] for p in starters)
    bench_raw = sum(p['points'] for p in bench)
    if is_bboost:
        raw_points = start_raw + bench_raw
        bench_pts_disp = 0
    else:
        raw_points = start_raw
        bench_pts_disp = bench_raw

    return raw_picks, starters, bench, final_auto_subs, raw_points, bench_pts_disp, capt_name

def sync_once(args):
    start_time = time.time()
    with _gw_fixtures_cache_lock:
        _gw_fixtures_cache.clear()
    _fpl_breaker.budget_seconds = float(os.environ.get("FPL_SYNC_BUDGET_SECONDS") or 0)
    _fpl_breaker.reset()
    base_dir = os.path.dirname(os.path.abspath(__file__))
    print(f"[{datetime.now().strftime('%H:%M:%S')}] Starting FPL Sync Engine (force={args.force})...")

    # 1. Fetch bootstrap-static (with FPL Maintenance Window resiliency)
    status_file_path = os.environ.get("SYNC_STATUS_FILE", "").strip()
    def _write_sync_status_marker(val):
        if status_file_path:
            try:
                with open(status_file_path, "w", encoding="utf-8") as sf:
                    sf.write(val)
            except Exception:
                pass

    print("Fetching bootstrap-static...")
    try:
        boot = fetch('https://fantasy.premierleague.com/api/bootstrap-static/')
    except Exception as e:
        print(f"\n⚠️  [Resilience Notice] FPL API unavailable (possible maintenance / 503 / network issue): {e}")
        base_dir = os.path.dirname(os.path.abspath(__file__))
        multi_json_path = os.path.join(base_dir, 'multi_fpl_data.json')
        c_data = load_cached_data(multi_json_path)
        if c_data:
            print("   Safely preserving existing cached data untouched on disk (0 mutations).")
            print("   SYNC_STATUS=offline")
            _write_sync_status_marker("offline")
            print("   Dashboard will continue serving latest available scores. Exiting cleanly (code 0).")
            return False, 1
        else:
            print("   Fatal: No existing cache found to fall back to.")
            raise e
    elements = {p['id']: p for p in boot['elements']}
    teams_by_id = {t['id']: t['short_name'] for t in boot['teams']}
    element_types = {et['id']: et['singular_name_short'] for et in boot['element_types']}

    events = boot['events']
    current_season = derive_season_from_events(events)
    print(f"Active FPL Season detected: {current_season}")
    current_event = next((e for e in events if e['is_current']), events[0])
    max_gw = current_event['id']

    # 2. Load leagues config
    config_path = os.path.join(base_dir, 'config', 'leagues_config.json')
    if os.path.exists(config_path):
        with open(config_path, 'r', encoding='utf-8') as f:
            leagues_config = json.load(f)
    else:
        leagues_config = {
            "40700": {"id": 40700, "name": "เซียนอยู่รู หมูอยู่ตึก"},
            "675290": {"id": 675290, "name": "NudNee"},
            "38491": {"id": 38491, "name": "รอ แมน โอน"},
            "1101958": {"id": 1101958, "name": "Barley's Official League"},
            "438691": {"id": 438691, "name": "2 spade"},
            "187827": {"id": 187827, "name": "Shi62"},
            "5349": {"id": 5349, "name": "Bramann League"}
        }

    # 3. Load existing multi_fpl_data.json for Incremental Sync caching (with season mismatch guard)
    multi_json_path = os.path.join(base_dir, 'multi_fpl_data.json')
    cached_data = load_cached_data(multi_json_path)
    # Determine which leagues will be actively synced in this run
    ict_today = datetime.now(timezone(timedelta(hours=7))).strftime('%Y-%m-%d')
    def is_league_inactive_for_sync(cfg_item):
        st_val = str(cfg_item.get('status', 'active')).strip().lower()
        if st_val in ('paused', 'archived'):
            return True, st_val
        exp_val = str(cfg_item.get('expires_at', '') or '').strip()
        if len(exp_val) == 10 and exp_val[4] == '-' and exp_val[7] == '-' and exp_val.replace('-', '').isdigit() and ict_today > exp_val:
            return True, 'expired'
        return False, st_val

    target_league_arg = str(getattr(args, 'league', '') or '').strip()
    active_sync_lids = []
    live_lids = {str(k) for k, v in leagues_config.items() if not is_league_inactive_for_sync(v)[0]}
    for lid_str, lcfg in leagues_config.items():
        if target_league_arg and str(lid_str) != target_league_arg:
            continue
        is_inact, _ = is_league_inactive_for_sync(lcfg)
        if is_inact and not (target_league_arg and args.force):
            continue
        active_sync_lids.append(str(lid_str))

    # Data guard: decide before the first write whether this FPL response may replace saved data
    health_path = os.path.join(base_dir, sync_guard.SYNC_HEALTH_REL_PATH)
    def _save_sync_health(**problems):
        old_health = sync_guard.load_sync_health(health_path)
        new_health, alert_lines = sync_guard.update_sync_health(
            old_health, time.time(), known_lids=live_lids,
            last_ok=(cached_data or {}).get("last_sync_iso"), **problems
        )
        if new_health != {"hold": old_health.get("hold"), "leagues": old_health.get("leagues") or {}}:
            os.makedirs(os.path.dirname(health_path), exist_ok=True)
            atomic_json_dump(new_health, health_path)
        sync_guard.write_alert_file(os.environ.get("SYNC_ALERT_FILE", "").strip(), alert_lines)

    held_leagues = sync_guard.find_season_held_leagues(leagues_config, current_season, active_sync_lids)
    hold = sync_guard.evaluate_sync_hold(cached_data, current_season, max_gw, held_leagues)
    if hold:
        print(f"\n⛔ [Data Guard] {hold[1]}")
        print("   Saved league data left untouched. Exiting cleanly (code 0).")
        _save_sync_health(hold=hold)
        _write_sync_status_marker("hold")
        return False, max_gw

    if cached_data and cached_data.get("season") and str(cached_data.get("season")) != current_season:
        print(f" -> [Season Rollover Guard] Cached season '{cached_data.get('season')}' != '{current_season}'; resetting stale cache.")
        cached_data = None
    if cached_data and not args.force:
        print("Loaded existing multi_fpl_data.json cache for incremental sync.")
    elif cached_data and args.force:
        print("Loaded existing multi_fpl_data.json cache as fallback buffer for --force sync.")

    _write_sync_status_marker("ok")

    # Save lightweight players dictionary for On-Demand Tier 2 Squad rendering (~43 KB raw / ~6.5 KB gzipped)
    try:
        players_dict = {
            str(p['id']): {
                "name": p.get('web_name', 'Player'),
                "pos": element_types.get(p.get('element_type'), 'MID'),
                "team": teams_by_id.get(p.get('team'), 'PL'),
                "team_code": p.get('team_code', 0)
            }
            for p in boot['elements']
        }
        players_json_path = os.path.join(base_dir, 'data', 'players.json')
        os.makedirs(os.path.dirname(players_json_path), exist_ok=True)
        atomic_json_dump(players_dict, players_json_path)
        print(f" -> Saved lightweight players dictionary: {len(players_dict)} players -> data/players.json")
    except Exception as e:
        print(f"⚠️  [Warning] Failed to save data/players.json: {e}")

    # Extract gameweek deadlines and next upcoming deadline
    events_deadlines = []
    next_deadline_event = None
    now_epoch = int(time.time())
    for ev in events:
        ev_id = ev.get('id')
        ev_name = ev.get('name', f"Gameweek {ev_id}")
        ev_deadline_epoch = ev.get('deadline_time_epoch', 0)
        ev_deadline_iso = ev.get('deadline_time', '')
        ev_is_current = bool(ev.get('is_current'))
        ev_is_next = bool(ev.get('is_next'))
        ev_finished = bool(ev.get('finished'))
        item = {
            "id": ev_id,
            "name": ev_name,
            "deadline_epoch": ev_deadline_epoch,
            "deadline_iso": ev_deadline_iso,
            "is_current": ev_is_current,
            "is_next": ev_is_next,
            "finished": ev_finished
        }
        events_deadlines.append(item)
        if ev_is_next and not next_deadline_event:
            next_deadline_event = {
                "id": ev_id,
                "name": ev_name,
                "deadline_epoch": ev_deadline_epoch,
                "deadline_iso": ev_deadline_iso
            }

    if not next_deadline_event:
        for ev in events_deadlines:
            if ev["deadline_epoch"] > now_epoch:
                next_deadline_event = {
                    "id": ev["id"],
                    "name": ev["name"],
                    "deadline_epoch": ev["deadline_epoch"],
                    "deadline_iso": ev["deadline_iso"]
                }
                break

    # 4. Determine Smart Finished and Started status for all GWs up to max_gw
    gw_status_map = {}
    gw_started_map = {}
    gw_deadline_passed_map = {}
    gw_checked_map = {}
    gw_finished_teams_map = {}
    gw_unstarted_teams_map = {}
    for gw_info in events:
        gw_id = gw_info['id']
        if gw_id <= max_gw:
            bootstrap_finished = bool(gw_info.get('finished'))
            data_checked = bool(gw_info.get('data_checked'))
            ev_dl_epoch = int(gw_info.get('deadline_time_epoch') or 0)
            gw_checked_map[gw_id] = data_checked
            if bootstrap_finished:
                gw_status_map[gw_id] = True
                gw_started_map[gw_id] = True
                gw_deadline_passed_map[gw_id] = True
                gw_finished_teams_map[gw_id] = set(teams_by_id.keys())
                gw_unstarted_teams_map[gw_id] = set()
            else:
                is_started, fixtures_fin, fin_teams, unstarted_teams = get_gw_fixture_status(gw_id)
                gw_status_map[gw_id] = fixtures_fin
                gw_started_map[gw_id] = is_started or fixtures_fin
                gw_deadline_passed_map[gw_id] = bool(
                    gw_started_map[gw_id] or (ev_dl_epoch > 0 and now_epoch >= ev_dl_epoch)
                )
                gw_finished_teams_map[gw_id] = fin_teams
                gw_unstarted_teams_map[gw_id] = unstarted_teams
                if fixtures_fin:
                    print(f" -> Smart Fixture Check: GW {gw_id} matches all finished! Marked as finished (provisional).")
                elif is_started:
                    print(f" -> GW {gw_id}: Currently LIVE in progress. (Unstarted teams: {len(unstarted_teams)})")
                else:
                    print(f" -> GW {gw_id}: Pre-Match / Squads locked (0 matches kicked off).")

    _fpl_response_cache.open(
        os.environ.get("FPL_RESPONSE_CACHE", "").strip(),
        current_season,
        {gw for gw, checked in gw_checked_map.items() if checked and gw_status_map.get(gw)},
    )

    # Determine which GWs need live points fetched
    gws_to_fetch_live = set()
    for gw in range(1, max_gw + 1):
        if args.force or not gw_status_map.get(gw, False) or (gw == max_gw and not gw_checked_map.get(gw, False)):
            gws_to_fetch_live.add(gw)
        else:
            needs_gw = False
            if cached_data and "leagues" in cached_data:
                for lid_str in active_sync_lids:
                    cached_league = cached_data["leagues"].get(lid_str)
                    if not cached_league or str(gw) not in cached_league.get("gameweeks", {}):
                        needs_gw = True
                        break
            else:
                needs_gw = True
            if needs_gw:
                gws_to_fetch_live.add(gw)

    def get_gw_fixtures_raw(gw_num):
        try:
            fx_list = get_gw_fixtures_cached(gw_num)
            return fx_list if isinstance(fx_list, list) else None
        except Exception:
            return None

    live_by_gw = {}
    live_mins_by_gw = {}
    live_fetch_failed_gws = set()
    for gw in range(1, max_gw + 1):
        if gw in gws_to_fetch_live:
            try:
                print(f"Fetching live elements for GW {gw}...")
                live_data = fetch(f'https://fantasy.premierleague.com/api/event/{gw}/live/')
                live_by_gw[gw], live_mins_by_gw[gw] = extract_live_points_and_mins(live_data, get_gw_fixtures_raw(gw))
            except Exception as e:
                print(f"Error fetching live GW {gw}: {e}")
                live_fetch_failed_gws.add(gw)
                live_by_gw[gw] = {}
                live_mins_by_gw[gw] = {}
        else:
            print(f"Skipping live elements fetch for completed GW {gw} (using cached squad points).")

    def ensure_live_gw(gw_num):
        if gw_num not in live_by_gw or not live_by_gw[gw_num]:
            try:
                print(f" -> Fetching live elements for GW {gw_num}...")
                ld = fetch(f'https://fantasy.premierleague.com/api/event/{gw_num}/live/')
                live_by_gw[gw_num], live_mins_by_gw[gw_num] = extract_live_points_and_mins(ld, get_gw_fixtures_raw(gw_num))
                if gw_num in live_fetch_failed_gws:
                    live_fetch_failed_gws.remove(gw_num)
            except Exception as err:
                print(f"Error fetching live GW {gw_num}: {err}")
                live_fetch_failed_gws.add(gw_num)
                if gw_num not in live_by_gw:
                    live_by_gw[gw_num] = {}
                if gw_num not in live_mins_by_gw:
                    live_mins_by_gw[gw_num] = {}
        return live_by_gw[gw_num]

    # Thai timestamp formatting
    thai_months = ['', 'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.']
    tz_th = timezone(timedelta(hours=7))
    now_th = datetime.now(tz_th)
    sync_time_str = f"{now_th.day} {thai_months[now_th.month]} {now_th.year}, {now_th.strftime('%H:%M น.')}"
    sync_iso_str = now_th.strftime('%Y-%m-%d %H:%M:%S')

    overall_cup_meta = fetch_overall_cup_meta(cached_data.get("overall_cup_meta") if cached_data else None)
    overall_cup_id = overall_cup_meta.get("cup_league_id")
    overall_cup_qual_gw = overall_cup_meta.get("qualification_event")
    print(f"Overall Cup Meta: league={overall_cup_id}, qual_gw={overall_cup_qual_gw}")

    multi_league_output = {
        "season": current_season,
        "season_finished": False,
        "last_sync": sync_time_str,
        "last_sync_iso": sync_iso_str,
        "sync_status": "ok",
        "max_gw": max_gw,
        "overall_cup_meta": overall_cup_meta,
        "league_order": list(leagues_config.keys()),
        "next_deadline": next_deadline_event,
        "events_deadlines": events_deadlines,
        "leagues": {}
    }

    global_picks_cache = {}
    global_entry_cache = {}
    global_cup_history_cache = {}
    global_history_cache = {}
    picks_lock = threading.Lock()

    HEARTBEAT_INTERVAL_SECONDS = 6 * 3600
    is_heartbeat_window = True
    if cached_data and cached_data.get("last_sync_iso"):
        try:
            _last_sync_dt = datetime.strptime(cached_data["last_sync_iso"], '%Y-%m-%d %H:%M:%S').replace(tzinfo=tz_th)
            is_heartbeat_window = (now_th - _last_sync_dt).total_seconds() >= HEARTBEAT_INTERVAL_SECONDS
        except Exception:
            is_heartbeat_window = True

    summary_stats = []
    league_problems = {}
    synced_lids = []

    for lid_str, lcfg in leagues_config.items():
        lid = int(lid_str)
        league_name_cfg = lcfg.get('name', 'League')
        league_status = str(lcfg.get('status', 'active')).lower()

        # Single-league fast sync mode (--league) or paused/archived/expired league preservation
        is_inactive_status, inactive_reason = is_league_inactive_for_sync(lcfg)
        if (target_league_arg and str(lid_str) != target_league_arg) or (is_inactive_status and not (target_league_arg and args.force)):
            cached_l = cached_data.get("leagues", {}).get(str(lid_str)) if (cached_data and isinstance(cached_data.get("leagues"), dict)) else None
            if cached_l:
                multi_league_output["leagues"][str(lid_str)] = cached_l
                summary_stats.append({
                    "id": lid,
                    "name": cached_l.get("name", league_name_cfg),
                    "tier": cached_l.get("tier", lcfg.get("tier", 1)),
                    "teams_count": len(cached_l.get("teams", [])),
                    "gws_count": len(cached_l.get("gameweeks", {}))
                })
                reason = f"{inactive_reason.capitalize()} (API skipped)" if is_inactive_status else "Skipped (--league filter)"
                print(f"\nPreserving League {lid} ({league_name_cfg}) from cache [{reason}].")
            elif is_inactive_status:
                multi_league_output["leagues"][str(lid_str)] = {
                    "id": lid,
                    "name": league_name_cfg,
                    "season": lcfg.get("season", current_season),
                    "tier": lcfg.get("tier", 1),
                    "status": inactive_reason if inactive_reason in ('paused', 'archived') else league_status,
                    "teams": [],
                    "gameweeks": {},
                    "squads": {}
                }
                print(f"\nLeague {lid} ({league_name_cfg}) is {inactive_reason} with no prior cache; skipping FPL API.")
            continue

        if str(lid_str) in held_leagues:
            held_msg = f"config season is {held_leagues[str(lid_str)]} but FPL is on {current_season}; waiting for the new league ID"
            print(f"\n⛔ [Data Guard] League {lid} ({league_name_cfg}): {held_msg}.")
            league_problems[str(lid_str)] = ("season_mismatch", held_msg)
            multi_league_output["leagues"][str(lid_str)] = ((cached_data or {}).get("leagues") or {}).get(str(lid_str)) or {
                "id": lid,
                "name": league_name_cfg,
                "season": held_leagues[str(lid_str)],
                "tier": lcfg.get("tier", 1),
                "teams": [],
                "gameweeks": {},
                "squads": {}
            }
            continue

        print(f"\nProcessing League {lid} ({league_name_cfg})...")
        _fpl_breaker.begin_scope()
        try:
            page = 1
            standings_teams = []
            league_name = league_name_cfg
            has_next = False
            first_league_resp = None
            while True:
                league_resp = fetch(f'https://fantasy.premierleague.com/api/leagues-classic/{lid}/standings/?page_standings={page}')
                if first_league_resp is None:
                    first_league_resp = league_resp
                if 'league' in league_resp and 'name' in league_resp['league']:
                    league_name = league_resp['league']['name']
                results = league_resp.get('standings', {}).get('results', [])
                standings_teams.extend(results)
                has_next = league_resp.get('standings', {}).get('has_next', False)
                if not has_next or not results:
                    break
                page += 1

            # Fallback for brand-new customer leagues before their first GW calculation (entries live in new_entries.results)
            if not standings_teams and isinstance(first_league_resp, dict):
                ne_page = 1
                ne_resp = first_league_resp
                while True:
                    ne_block = ne_resp.get('new_entries', {}) if isinstance(ne_resp, dict) else {}
                    ne_results = ne_block.get('results', []) or []
                    for ne in ne_results:
                        if not isinstance(ne, dict) or not ne.get('entry'):
                            continue
                        p_name = f"{ne.get('player_first_name', '')} {ne.get('player_last_name', '')}".strip()
                        standings_teams.append({
                            'entry': int(ne['entry']),
                            'entry_name': ne.get('entry_name') or f"Team {ne['entry']}",
                            'player_name': p_name or str(ne.get('entry_name') or ''),
                            'rank': None,
                            'last_rank': None,
                            'total': 0,
                            'event_total': 0,
                        })
                    ne_has_next = bool(ne_block.get('has_next'))
                    if not ne_has_next or not ne_results:
                        break
                    ne_page += 1
                    ne_resp = fetch(f'https://fantasy.premierleague.com/api/leagues-classic/{lid}/standings/?page_new_entries={ne_page}')
                if standings_teams:
                    print(f" -> [New League Fallback] Loaded {len(standings_teams)} teams from new_entries.results for League {lid}.")
            standings_fetch_complete = (not has_next and len(standings_teams) > 0)

            # Deduplicate by entry_id if needed
            seen_entries = set()
            unique_standings_teams = []
            for t in standings_teams:
                if t['entry'] not in seen_entries:
                    seen_entries.add(t['entry'])
                    unique_standings_teams.append(t)
            standings_teams = unique_standings_teams

            # Only force-append teams explicitly configured under pinned_teams (never resurrect departed non_prize_teams)
            pinned_cfg = lcfg.get('pinned_teams', [])
            for pin_id in pinned_cfg:
                pin_id_int = int(pin_id)
                if not any(t['entry'] == pin_id_int for t in standings_teams):
                    try:
                        e_info = fetch(f'https://fantasy.premierleague.com/api/entry/{pin_id_int}/')
                        with picks_lock:
                            global_entry_cache[pin_id_int] = e_info
                        p_name = f"{e_info.get('player_first_name', '')} {e_info.get('player_last_name', '')}".strip()
                        standings_teams.append({
                            'entry': pin_id_int,
                            'entry_name': e_info.get('name', 'GEMINI UNITED'),
                            'player_name': p_name or 'GEMINI UNITED',
                            'rank': 999,
                            'last_rank': 999,
                            'total': e_info.get('summary_overall_points', 0),
                            'event_total': e_info.get('summary_event_points', 0)
                        })
                        print(f" -> [Pinned] Appended {e_info.get('name')} ({pin_id_int}) to standings for league {lid}.")
                    except Exception as e:
                        print(f"Notice fetching pinned team {pin_id_int}: {e}")

            cached_league = cached_data.get("leagues", {}).get(lid_str, {}) if cached_data else {}
            league_tier = int(lcfg.get('tier', 1 if len(standings_teams) <= 30 else 2))
            tier_label = "Tier 1 (Full Analytics & Pitch View)" if league_tier == 1 else "Tier 2 (Standings & Leaderboard Only)"
            print(f" -> League Tier: {tier_label}")
            cached_teams_map = {ct.get('entry_id'): ct for ct in cached_league.get('teams', [])} if cached_league else {}
            teams_list = []
            for t in standings_teams:
                ct = cached_teams_map.get(t['entry'])
                tot_hits = ct.get('total_hits', 0) if ct else 0
                teams_list.append({
                    "entry_id": t['entry'],
                    "entry_name": t['entry_name'],
                    "player_name": t['player_name'],
                    "rank": t.get('rank'),
                    "last_rank": t.get('last_rank'),
                    "total_points": t.get('total'),
                    "event_total": t.get('event_total'),
                    "total_hits": tot_hits
                })

            gameweeks_dict = {}
            for gw_id in range(1, max_gw + 1):
                gameweeks_dict[str(gw_id)] = {
                    "gw": gw_id,
                    "is_finished": gw_status_map.get(gw_id, False),
                    "is_started": gw_started_map.get(gw_id, False),
                    "data_checked": gw_checked_map.get(gw_id, False),
                    "results": []
                }

            squads_dict = {}
            cached_gw_data = cached_league.get("gameweeks", {})
            cached_squads = cached_league.get("squads", {})

            if league_tier == 2:
                tier2_chunk_dir = os.path.join(base_dir, "data", "leagues", str(lid))
                os.makedirs(tier2_chunk_dir, exist_ok=True)
                tier2_autopicks_eligible = len(standings_teams) <= TIER2_AUTO_PICKS_MAX_TEAMS
                use_tier2_autopicks = (
                    tier2_autopicks_eligible
                    and (gw_started_map.get(max_gw, False) or gw_deadline_passed_map.get(max_gw, False))
                )
                print(
                    f" -> [Tier 2] League {lid} ({len(standings_teams)} teams) — "
                    + ("Auto-Picks Live Mode (1x/GW)" if use_tier2_autopicks else ("Pre-Deadline Auto-Picks Guard (prior GWs preserved)" if tier2_autopicks_eligible else "Standings & Leaderboard Only mode"))
                )

                # Track cumulative Tier 2 totals/hits/ranks sequentially across gw 1..max_gw
                prev_gw_totals = {}
                running_totals = {}
                running_hits = {}
                running_ranks = {}
                repair_tier2_history = bool(getattr(args, "repair_tier2_history", False))
                repair_gw = int(getattr(args, "repair_gw", 0) or 0)
                t2_teams_lookup = {
                    int(tm["entry_id"]): tm
                    for tm in (cached_league.get("teams") or [])
                    if isinstance(tm, dict) and tm.get("entry_id")
                }
                for d_meta in (cached_league.get("departed_teams") or {}).values():
                    if isinstance(d_meta, dict) and d_meta.get("entry_id"):
                        t2_teams_lookup[int(d_meta["entry_id"])] = d_meta
                for tm in teams_list:
                    if tm.get("entry_id"):
                        t2_teams_lookup[int(tm["entry_id"])] = tm

                # Self-heal up to MAX_T2_BACKFILL_PER_RUN unfinalized historical Tier-2 GWs per hourly run (oldest-first)
                t2_backfill_targets = set()
                if tier2_autopicks_eligible and not args.force and not repair_tier2_history and repair_gw <= 0:
                    unfinalized_gws = []
                    for cand_gw in range(1, max_gw):
                        if not (gw_status_map.get(cand_gw, False) and gw_checked_map.get(cand_gw, False)):
                            continue
                        cand_pk_path = os.path.join(tier2_chunk_dir, f"gw{cand_gw}_picks.json")
                        cand_chk_path = os.path.join(tier2_chunk_dir, f"gw{cand_gw}.json")
                        pk_fin = False
                        if os.path.exists(cand_pk_path):
                            try:
                                with open(cand_pk_path, "r", encoding="utf-8") as pkf_chk:
                                    pk_meta = json.load(pkf_chk)
                                pk_s = str(pk_meta.get("season") or "").strip() if isinstance(pk_meta, dict) else ""
                                pk_fin = bool(isinstance(pk_meta, dict) and (not pk_s or pk_s == current_season) and pk_meta.get("finalized"))
                            except Exception:
                                pk_fin = False
                        chk_fin = False
                        if os.path.exists(cand_chk_path):
                            try:
                                with open(cand_chk_path, "r", encoding="utf-8") as chkf_chk:
                                    chk_meta = json.load(chkf_chk)
                                chk_s = str(chk_meta.get("season") or "").strip() if isinstance(chk_meta, dict) else ""
                                chk_fin = bool(
                                    isinstance(chk_meta, dict)
                                    and (not chk_s or chk_s == current_season)
                                    and chk_meta.get("is_finished")
                                    and chk_meta.get("data_checked")
                                    and chk_meta.get("finalized")
                                )
                            except Exception:
                                chk_fin = False
                        if not (pk_fin and chk_fin):
                            unfinalized_gws.append(cand_gw)
                    t2_backfill_targets = set(unfinalized_gws[:MAX_T2_BACKFILL_PER_RUN])
                    if t2_backfill_targets:
                        print(f" -> [Tier 2 Auto-Backfill] Scheduling historical finalization for GW {sorted(t2_backfill_targets)}...")
                any_prior_t2_mutated = False
                cascaded_t2_gws = set()

                for gw in range(1, max_gw + 1):
                    gw_str = str(gw)
                    is_current_gw = (gw == max_gw)
                    cached_gw = cached_gw_data.get(gw_str, {})
                    cached_res = cached_gw.get("results", [])
                    disk_gw_obj = None
                    disk_gw_path = os.path.join(tier2_chunk_dir, f"gw{gw}.json")
                    if os.path.exists(disk_gw_path):
                        try:
                            with open(disk_gw_path, "r", encoding="utf-8") as df:
                                disk_gw_obj = json.load(df)
                            disk_season = str(disk_gw_obj.get("season") or "").strip() if isinstance(disk_gw_obj, dict) else ""
                            if (not disk_season or disk_season == current_season) and isinstance(disk_gw_obj, dict) and disk_gw_obj.get("results"):
                                if not cached_res:
                                    cached_gw = dict(disk_gw_obj)
                                    cached_res = hydrate_tier2_results(disk_gw_obj, t2_teams_lookup)
                                elif not cached_gw.get("finalized") and disk_gw_obj.get("finalized"):
                                    cached_gw = dict(cached_gw)
                                    cached_gw["finalized"] = True
                        except Exception:
                            pass
                    needs_gw_repair = (gw == repair_gw) or (gw in t2_backfill_targets)
                    is_settled_prev = (
                        gw < max_gw
                        and not args.force
                        and not repair_tier2_history
                        and not needs_gw_repair
                        and bool(cached_res)
                        and bool(cached_gw.get("is_finished"))
                        and bool(cached_gw.get("data_checked"))
                        and (not tier2_autopicks_eligible or bool(cached_gw.get("picks_synced")))
                    )
                    if is_settled_prev:
                        settled_rows = [dict(r) for r in cached_res]
                        if any_prior_t2_mutated:
                            for pr in settled_rows:
                                peid = pr.get("entry_id")
                                if not peid:
                                    continue
                                peid = int(peid)
                                prev_t = 0 if gw == 1 else int(running_totals.get(peid, pr.get("prev_total") or 0))
                                pr["prev_total"] = prev_t
                                pr["total_points"] = prev_t + int(pr.get("net_points") or 0)
                                pr["total_hits"] = int(running_hits.get(peid, 0)) + int(pr.get("hits") or 0)
                                if peid in running_ranks:
                                    pr["last_rank"] = running_ranks[peid]
                            ranked_ov_settled = sorted(
                                settled_rows,
                                key=lambda x: (-int(x.get("total_points") or 0), -int(x.get("net_points") or 0), int(x.get("entry_id") or 0))
                            )
                            cur_ov_rank = 1
                            prev_tot_seen = None
                            for idx_t, r_ov in enumerate(ranked_ov_settled, start=1):
                                tp_val = int(r_ov.get("total_points") or 0)
                                if prev_tot_seen is not None and tp_val < prev_tot_seen:
                                    cur_ov_rank = idx_t
                                prev_tot_seen = tp_val
                                r_ov["overall_rank"] = cur_ov_rank
                            cascaded_t2_gws.add(gw)
                        gameweeks_dict[gw_str]["results"] = settled_rows
                        gameweeks_dict[gw_str]["data_checked"] = True
                        gameweeks_dict[gw_str]["picks_synced"] = bool(cached_gw.get("picks_synced"))
                        gameweeks_dict[gw_str]["finalized"] = bool(cached_gw.get("finalized"))
                        for pr in settled_rows:
                            peid = pr.get("entry_id")
                            if not peid:
                                continue
                            peid = int(peid)
                            if pr.get("total_points") is not None:
                                running_totals[peid] = int(pr.get("total_points") or 0)
                                prev_gw_totals[peid] = running_totals[peid]
                            if pr.get("total_hits") is not None:
                                running_hits[peid] = int(pr.get("total_hits") or 0)
                            else:
                                running_hits[peid] = running_hits.get(peid, 0) + int(pr.get("hits") or 0)
                            ov_r = pr.get("overall_rank") or pr.get("rank")
                            if ov_r:
                                running_ranks[peid] = int(ov_r)
                        continue

                    if needs_gw_repair or args.force or repair_tier2_history:
                        any_prior_t2_mutated = True

                    this_gw_finished = gw_status_map.get(gw, False)
                    this_gw_checked = gw_checked_map.get(gw, False)
                    teams_by_id_map = {t["entry_id"]: t for t in teams_list}
                    use_gw_autopicks = (
                        tier2_autopicks_eligible
                        and (gw < max_gw or gw_started_map.get(gw, False) or gw_deadline_passed_map.get(gw, False))
                    )

                    if use_gw_autopicks:
                        ensure_live_gw(gw)
                        live_pts_gw = live_by_gw.get(gw, {})
                        live_mins_gw = live_mins_by_gw.get(gw, {})
                        finished_tids = gw_finished_teams_map.get(gw, set())
                        unstarted_tids = gw_unstarted_teams_map.get(gw, set())
                        gameweeks_dict[gw_str]["unstarted_teams"] = sorted(
                            {teams_by_id.get(tid, str(tid)) for tid in unstarted_tids}
                        )

                        picks_file = os.path.join(tier2_chunk_dir, f"gw{gw}_picks.json")
                        cached_picks_map = {}
                        existing_finalized = False
                        if not args.force and os.path.exists(picks_file):
                            try:
                                with open(picks_file, "r", encoding="utf-8") as pkf:
                                    existing_picks_payload = json.load(pkf)
                                pk_season = str(existing_picks_payload.get("season") or "").strip() if isinstance(existing_picks_payload, dict) else ""
                                if (not pk_season or pk_season == current_season) and isinstance(existing_picks_payload.get("picks"), dict):
                                    cached_picks_map = dict(existing_picks_payload["picks"])
                                    existing_finalized = bool(existing_picks_payload.get("finalized"))
                            except Exception as pk_exc:
                                logging.debug("Could not read Tier 2 picks cache %s: %s", picks_file, pk_exc)

                        needs_final_refresh = bool(
                            this_gw_finished
                            and this_gw_checked
                            and not existing_finalized
                            and (gw == max_gw or args.force or gw == repair_gw or gw in t2_backfill_targets)
                        )
                        if repair_tier2_history and not args.force and gw != repair_gw:
                            missing_entries = [] if cached_picks_map else list(standings_teams)
                        elif gw == repair_gw and cached_picks_map and args.force:
                            missing_entries = list(standings_teams)
                        else:
                            missing_entries = (
                                list(standings_teams)
                                if (args.force or needs_final_refresh)
                                else [t for t in standings_teams if str(t["entry"]) not in cached_picks_map]
                            )
                        t2_fetch_errors = 0
                        if missing_entries:
                            print(f" -> [Tier 2 Auto-Picks] Fetching GW {gw} picks for {len(missing_entries)}/{len(standings_teams)} teams (1x/GW)...")
                            standings_by_eid = {int(t["entry"]): t for t in standings_teams}

                            def _fetch_tier2_compact_pick(t_item):
                                eid = int(t_item["entry"])
                                cache_key = (eid, gw)
                                try:
                                    with picks_lock:
                                        picks_resp = global_picks_cache.get(cache_key)
                                    if picks_resp is None:
                                        picks_resp = fetch(f'https://fantasy.premierleague.com/api/entry/{eid}/event/{gw}/picks/')
                                        with picks_lock:
                                            global_picks_cache[cache_key] = picks_resp
                                    eh = picks_resp.get("entry_history") or {}
                                    chip = picks_resp.get("active_chip")
                                    h = int(eh.get("event_transfers_cost") or 0)
                                    chip_norm = str(chip or "").strip().lower().replace("_", "")
                                    if chip_norm in ("wildcard", "freehit"):
                                        h = 0
                                    raw_p = sorted(picks_resp.get("picks") or [], key=lambda x: x.get("position", 99))
                                    cap_p = next((pk for pk in raw_p if pk.get("is_captain")), None)
                                    vc_p = next((pk for pk in raw_p if pk.get("is_vice_captain")), None)
                                    st_row = standings_by_eid.get(eid, {})
                                    if gw == 1:
                                        pt = 0
                                    elif eid in running_totals:
                                        pt = int(running_totals[eid])
                                    elif eid in prev_gw_totals:
                                        pt = int(prev_gw_totals[eid])
                                    elif is_current_gw:
                                        pt = int(st_row.get("total") or 0) - (int(st_row.get("event_total") or 0) - h)
                                    else:
                                        pt = 0
                                    rec = {
                                        "p": [int(pk["element"]) for pk in raw_p],
                                        "c": int(cap_p["element"]) if cap_p else None,
                                        "v": int(vc_p["element"]) if vc_p else None,
                                        "ch": chip,
                                        "h": h,
                                        "tx": int(eh.get("event_transfers") or 0),
                                        "tv": round((eh.get("value") or 1000) / 10.0, 1),
                                        "bk": round((eh.get("bank") or 0) / 10.0, 1),
                                        "ov": eh.get("overall_rank"),
                                        "pt": pt,
                                    }
                                    as_pairs = [
                                        [int(s["element_in"]), int(s["element_out"])]
                                        for s in (picks_resp.get("automatic_subs") or [])
                                        if s.get("element_in") and s.get("element_out")
                                    ]
                                    if as_pairs:
                                        rec["as"] = as_pairs
                                    return (str(eid), rec)
                                except urllib.error.HTTPError as http_err:
                                    if http_err.code == 404:
                                        return (str(eid), {"dnp": True})
                                    logging.warning("Tier 2 picks HTTP %s for %s GW %s", http_err.code, eid, gw)
                                    return (str(eid), None)
                                except Exception as pk_err:
                                    logging.warning("Tier 2 picks fetch error for %s GW %s: %s", eid, gw, pk_err)
                                    return (str(eid), None)

                            fetched_count = 0
                            with ThreadPoolExecutor(max_workers=8) as t2_exec:
                                for eid_str, rec in t2_exec.map(_fetch_tier2_compact_pick, missing_entries):
                                    if rec is not None:
                                        cached_picks_map[eid_str] = rec
                                        fetched_count += 1
                                        if fetched_count % 250 == 0:
                                            atomic_json_dump(
                                                {
                                                    "season": current_season,
                                                    "league_id": str(lid),
                                                    "gw": gw,
                                                    "finalized": False,
                                                    "count": len(cached_picks_map),
                                                    "picks": cached_picks_map,
                                                },
                                                picks_file,
                                                create_backup=False,
                                            )
                                    else:
                                        t2_fetch_errors += 1
                            all_active_picks_present = all(str(t["entry"]) in cached_picks_map for t in standings_teams)
                            picks_now_finalized = bool(
                                this_gw_finished
                                and this_gw_checked
                                and t2_fetch_errors == 0
                                and all_active_picks_present
                                and (existing_finalized or needs_final_refresh or args.force or gw == max_gw)
                            )
                            atomic_json_dump(
                                {
                                    "season": current_season,
                                    "league_id": str(lid),
                                    "gw": gw,
                                    "finalized": picks_now_finalized,
                                    "count": len(cached_picks_map),
                                    "picks": cached_picks_map,
                                },
                                picks_file,
                                create_backup=False,
                            )
                            if t2_fetch_errors > 0:
                                print(f" -> ⚠️ [Tier 2 Auto-Picks] {t2_fetch_errors} fetch error(s) for GW {gw}; deferring finalization until next run.")
                            print(f" -> [Tier 2 Auto-Picks] Saved {len(cached_picks_map)}/{len(standings_teams)} picks to {os.path.relpath(picks_file, base_dir)}")

                        current_results = []
                        valid_picks_count = 0
                        for t in standings_teams:
                            eid = int(t["entry"])
                            rec = cached_picks_map.get(str(eid))
                            ev_official = int(t.get("event_total") or 0) if is_current_gw else 0
                            tot_official = int(t.get("total") or 0) if is_current_gw else 0
                            last_rank_val = t.get("last_rank") if is_current_gw else running_ranks.get(eid)

                            if rec and not rec.get("dnp") and rec.get("p"):
                                valid_picks_count += 1
                                chip = rec.get("ch")
                                is_bboost = chip in ("bboost", "bench_boost")
                                default_cap_mult = 3 if chip in ("3xc", "triple_captain") else 2
                                cap_id = rec.get("c")
                                vc_id = rec.get("v")
                                synthetic_picks = [
                                    {
                                        "element": pid,
                                        "position": idx,
                                        "is_captain": (pid == cap_id),
                                        "is_vice_captain": (pid == vc_id),
                                        "multiplier": default_cap_mult if pid == cap_id else (1 if (idx <= 11 or is_bboost) else 0),
                                    }
                                    for idx, pid in enumerate(rec["p"], start=1)
                                ]
                                official_subs = [
                                    {"element_in": s[0], "element_out": s[1]}
                                    for s in (rec.get("as") or [])
                                    if isinstance(s, (list, tuple)) and len(s) >= 2
                                ]
                                _, _, _, _, raw_points, bench_pts_disp, capt_name = resolve_lineup_and_points(
                                    synthetic_picks,
                                    chip,
                                    official_subs,
                                    elements,
                                    teams_by_id,
                                    element_types,
                                    live_pts_gw,
                                    live_mins_gw,
                                    this_gw_finished,
                                    finished_tids,
                                    unstarted_tids,
                                )
                                hits = int(rec.get("h") or 0)
                                chip_norm = str(chip or "").strip().lower().replace("_", "")
                                if chip_norm in ("wildcard", "freehit"):
                                    hits = 0
                                if is_current_gw and this_gw_finished and this_gw_checked and ev_official > 0:
                                    raw_points = ev_official
                                elif is_current_gw and raw_points == 0 and not live_pts_gw and ev_official > 0:
                                    raw_points = ev_official
                                net_points = raw_points - hits
                                if gw == 1:
                                    prev_total = 0
                                elif eid in running_totals:
                                    prev_total = int(running_totals[eid])
                                elif is_current_gw and rec.get("pt") is not None:
                                    prev_total = int(rec["pt"])
                                elif is_current_gw:
                                    prev_total = tot_official - (ev_official - hits)
                                else:
                                    prev_total = 0
                                live_total = tot_official if (is_current_gw and this_gw_finished and this_gw_checked) else (prev_total + net_points)
                                ov_rank = rec.get("ov") if is_current_gw else None
                                team_val = rec.get("tv")
                                team_bank = rec.get("bk")
                                tx_count = int(rec.get("tx") or 0)
                            else:
                                hits = 0
                                chip = None
                                capt_name = "-"
                                bench_pts_disp = 0
                                raw_points = ev_official if is_current_gw else 0
                                net_points = raw_points
                                if gw == 1:
                                    prev_total = 0
                                elif eid in running_totals:
                                    prev_total = int(running_totals[eid])
                                elif is_current_gw:
                                    prev_total = tot_official - ev_official
                                else:
                                    prev_total = 0
                                live_total = tot_official if is_current_gw else (prev_total + net_points)
                                ov_rank = None
                                team_val = None
                                team_bank = None
                                tx_count = 0

                            total_hits_val = int(running_hits.get(eid, 0)) + hits
                            if is_current_gw and eid in teams_by_id_map:
                                t_obj = teams_by_id_map[eid]
                                t_obj["event_total"] = net_points
                                t_obj["total_points"] = live_total
                                t_obj["prev_total"] = prev_total
                                t_obj["total_hits"] = total_hits_val
                                t_obj["last_rank"] = last_rank_val
                                if ov_rank:
                                    t_obj["fpl_overall_rank"] = ov_rank

                            current_results.append({
                                "entry_id": eid,
                                "entry_name": t["entry_name"],
                                "team_name": t["entry_name"],
                                "player_name": t["player_name"],
                                "rank": t.get("rank") if is_current_gw else None,
                                "last_rank": last_rank_val,
                                "overall_rank": t.get("rank") if is_current_gw else None,
                                "fpl_overall_rank": ov_rank,
                                "points": raw_points,
                                "net_points": net_points,
                                "hits": hits,
                                "total_hits": total_hits_val,
                                "total_points": live_total,
                                "prev_total": prev_total,
                                "chip": chip,
                                "captain": capt_name,
                                "bench_points": bench_pts_disp,
                                "team_value": team_val,
                                "bank": team_bank,
                                "transfers_count": tx_count,
                                "transfers_pts_gain": 0,
                                "transfers_net_impact": 0,
                                "transfer_moves": [],
                            })

                        if not is_current_gw and cached_res:
                            active_eids_t2 = {int(t["entry"]) for t in standings_teams}
                            for cr in cached_res:
                                ceid = cr.get("entry_id")
                                if ceid is None:
                                    continue
                                ceid = int(ceid)
                                if ceid in active_eids_t2:
                                    continue
                                row_copy = dict(cr)
                                net_pts_c = int(row_copy.get("net_points") or 0)
                                hits_c = int(row_copy.get("hits") or 0)
                                prev_tot_c = 0 if gw == 1 else int(running_totals.get(ceid, row_copy.get("prev_total") or 0))
                                row_copy["prev_total"] = prev_tot_c
                                row_copy["total_points"] = prev_tot_c + net_pts_c
                                row_copy["total_hits"] = int(running_hits.get(ceid, 0)) + hits_c
                                if ceid in running_ranks:
                                    row_copy["last_rank"] = running_ranks[ceid]
                                current_results.append(row_copy)

                        # Overall cumulative standings ranking for this GW
                        if is_current_gw:
                            if not (this_gw_finished and this_gw_checked):
                                teams_list.sort(
                                    key=lambda x: (-int(x.get("total_points") or 0), int(x.get("last_rank") or 999999))
                                )
                                cur_ov_rank = 1
                                prev_tot_seen = None
                                for idx_t, t_obj in enumerate(teams_list, start=1):
                                    tp_val = int(t_obj.get("total_points") or 0)
                                    if prev_tot_seen is not None and tp_val < prev_tot_seen:
                                        cur_ov_rank = idx_t
                                    prev_tot_seen = tp_val
                                    t_obj["rank"] = cur_ov_rank
                            live_ov_rank_map = {t_obj["entry_id"]: t_obj.get("rank") for t_obj in teams_list}
                            for r_item in current_results:
                                r_item["overall_rank"] = live_ov_rank_map.get(r_item["entry_id"], r_item["overall_rank"])
                        else:
                            ranked_ov = sorted(
                                current_results,
                                key=lambda x: (-int(x.get("total_points") or 0), -int(x.get("net_points") or 0), int(x.get("entry_id") or 0))
                            )
                            cur_ov_rank = 1
                            prev_tot_seen = None
                            for idx_t, r_ov in enumerate(ranked_ov, start=1):
                                tp_val = int(r_ov.get("total_points") or 0)
                                if prev_tot_seen is not None and tp_val < prev_tot_seen:
                                    cur_ov_rank = idx_t
                                prev_tot_seen = tp_val
                                r_ov["overall_rank"] = cur_ov_rank

                        for r_item in current_results:
                            reid = int(r_item["entry_id"])
                            running_totals[reid] = int(r_item.get("total_points") or 0)
                            running_hits[reid] = int(r_item.get("total_hits") or 0)
                            if r_item.get("overall_rank"):
                                running_ranks[reid] = int(r_item["overall_rank"])
                            prev_gw_totals[reid] = running_totals[reid]

                        # Matchday ranking by net_points descending, fewest hits tie-breaker
                        current_results.sort(
                            key=lambda x: (-int(x.get("net_points") or 0), int(x.get("hits") or 0), int(x.get("overall_rank") or 999999))
                        )
                        for idx_m, r_item in enumerate(current_results, start=1):
                            r_item["rank"] = idx_m

                        gameweeks_dict[gw_str]["picks_synced"] = (
                            t2_fetch_errors == 0
                            and valid_picks_count >= max(1, int(len(standings_teams) * 0.9))
                        )
                        if t2_fetch_errors > 0:
                            gameweeks_dict[gw_str]["data_checked"] = False
                        gameweeks_dict[gw_str]["finalized"] = bool(
                            this_gw_finished
                            and this_gw_checked
                            and t2_fetch_errors == 0
                            and all(str(t["entry"]) in cached_picks_map for t in standings_teams)
                            and (existing_finalized or needs_final_refresh or args.force or gw == max_gw)
                            and gameweeks_dict[gw_str]["picks_synced"]
                        )
                        gameweeks_dict[gw_str]["results"] = current_results
                    else:
                        chunk_file = os.path.join(tier2_chunk_dir, f"gw{gw}.json")
                        enriched_loaded = False
                        if os.path.exists(chunk_file):
                            try:
                                with open(chunk_file, "r", encoding="utf-8") as cf:
                                    existing_chk = json.load(cf)
                                existing_res = hydrate_tier2_results(existing_chk, t2_teams_lookup)
                                if existing_chk.get("is_finished") and is_tier2_results_enriched(existing_chk):
                                    gameweeks_dict[gw_str]["results"] = existing_res
                                    gameweeks_dict[gw_str]["finalized"] = bool(existing_chk.get("finalized"))
                                    gameweeks_dict[gw_str]["picks_synced"] = bool(existing_chk.get("picks_synced"))
                                    enriched_loaded = True
                                    for pr in existing_res:
                                        peid = int(pr["entry_id"]) if pr.get("entry_id") else 0
                                        if not peid:
                                            continue
                                        if pr.get("total_points") is not None:
                                            running_totals[peid] = int(pr.get("total_points") or 0)
                                            prev_gw_totals[peid] = running_totals[peid]
                                        if pr.get("total_hits") is not None:
                                            running_hits[peid] = int(pr.get("total_hits") or 0)
                                        if pr.get("overall_rank") or pr.get("rank"):
                                            running_ranks[peid] = int(pr.get("overall_rank") or pr.get("rank"))
                            except Exception:
                                pass
                        if not enriched_loaded:
                            current_results = []
                            for t in standings_teams:
                                eid = int(t['entry'])
                                ev_pts = int(t.get('event_total') or 0) if is_current_gw else 0
                                prev_t = int(running_totals.get(eid, prev_gw_totals.get(eid, 0)))
                                tot_pts = int(t.get('total') if t.get('total') is not None else (prev_t + ev_pts)) if is_current_gw else prev_t
                                if is_current_gw and eid not in running_totals and eid not in prev_gw_totals:
                                    prev_t = max(0, tot_pts - ev_pts)
                                tot_hits = int(running_hits.get(eid, 0))
                                ov_r = t.get('rank') if is_current_gw else running_ranks.get(eid)
                                current_results.append({
                                    "entry_id": eid,
                                    "entry_name": t['entry_name'],
                                    "team_name": t['entry_name'],
                                    "player_name": t['player_name'],
                                    "rank": ov_r,
                                    "last_rank": t.get('last_rank') if is_current_gw else running_ranks.get(eid),
                                    "overall_rank": ov_r,
                                    "fpl_overall_rank": None,
                                    "points": ev_pts,
                                    "net_points": ev_pts,
                                    "hits": 0,
                                    "total_hits": tot_hits,
                                    "total_points": tot_pts,
                                    "prev_total": prev_t,
                                    "chip": None,
                                    "captain": "-",
                                    "bench_points": 0,
                                    "team_value": None,
                                    "bank": None,
                                    "transfers_count": 0,
                                    "transfers_pts_gain": 0,
                                    "transfers_net_impact": 0,
                                    "transfer_moves": [],
                                })
                                running_totals[eid] = tot_pts
                                prev_gw_totals[eid] = tot_pts
                                if ov_r:
                                    running_ranks[eid] = int(ov_r)
                            gameweeks_dict[gw_str]["results"] = current_results
                            if tier2_autopicks_eligible or gw < max_gw:
                                gameweeks_dict[gw_str]["data_checked"] = False
                                gameweeks_dict[gw_str]["finalized"] = False

                # Outage guard: stop before incomplete GW chunks are written; the except below keeps saved data
                _fpl_breaker.raise_if_unavailable()
                tier2_departed_teams_map = compute_departed_teams(
                    standings_teams=standings_teams,
                    cached_league=cached_league,
                    gameweeks_dict=gameweeks_dict,
                    non_prize_ids=lcfg.get('non_prize_teams', []),
                    standings_fetch_complete=standings_fetch_complete,
                )
                squads_dict = {}
                for gw in range(1, max_gw + 1):
                    gw_str = str(gw)
                    res = gameweeks_dict[gw_str].get("results", [])
                    chunk_file = os.path.join(tier2_chunk_dir, f"gw{gw}.json")
                    is_gw_finalized = bool(gameweeks_dict[gw_str].get("finalized"))
                    if res:
                        skip_write = False
                        if os.path.exists(chunk_file):
                            try:
                                with open(chunk_file, "r", encoding="utf-8") as cf:
                                    existing_chk = json.load(cf)
                                existing_season = str(existing_chk.get("season") or "").strip()
                                is_enriched = is_tier2_results_enriched(existing_chk)
                                if (
                                    (not args.force and not repair_tier2_history and gw != repair_gw and gw not in t2_backfill_targets and gw not in cascaded_t2_gws)
                                    and existing_season == current_season
                                    and existing_chk.get("_rc") == 2
                                    and existing_chk.get("is_finished")
                                    and existing_chk.get("data_checked")
                                    and bool(existing_chk.get("finalized")) == is_gw_finalized
                                    and is_enriched
                                ):
                                    skip_write = True
                            except Exception:
                                skip_write = False
                        if not skip_write:
                            chunk_payload = {
                                "season": current_season,
                                "league_id": lid,
                                "gw": gw,
                                "_rc": 2,
                                "is_finished": gameweeks_dict[gw_str].get("is_finished", False),
                                "is_started": gameweeks_dict[gw_str].get("is_started", False),
                                "data_checked": gameweeks_dict[gw_str].get("data_checked", False),
                                "finalized": is_gw_finalized,
                                "unstarted_teams": gameweeks_dict[gw_str].get("unstarted_teams", []),
                                "picks_synced": gameweeks_dict[gw_str].get("picks_synced", False),
                                "results": compact_tier2_results(res)
                            }
                            atomic_json_dump(chunk_payload, chunk_file)
                    if gw < max_gw and os.path.exists(chunk_file):
                        # Tier 2 historical GW results live in data/leagues/{lid}/gw{gw}.json to cap multi_fpl_data.json growth
                        gameweeks_dict[gw_str]["results"] = []
            else:
                tier2_departed_teams_map = None
                work_items = []
                gw_can_reuse_raw_picks_map = {}
                for gw in range(1, max_gw + 1):
                    gw_is_finished = gw_status_map.get(gw, False)
                    gw_is_started = gw_started_map.get(gw, False)
                    cached_gw = cached_gw_data.get(str(gw), {})
                    cached_res = cached_gw.get("results", [])
                
                    # Check if cached results exist and are non-corrupted (> 0 pts) and contain enriched transfer data
                    has_corrupt_cache = (not cached_res) or all(r.get("points", 0) == 0 and r.get("net_points", 0) == 0 for r in cached_res)
                    needs_enrichment = any(r.get("team_value") is None or r.get("transfers_net_impact") is None for r in cached_res)
                
                    # Resiliency: Only treat a GW as fully finalized once it was ALREADY cached with data_checked=True
                    is_checked = gw_checked_map.get(gw, False)
                    cached_checked = cached_gw.get("data_checked", False)
                    gw_fully_finalized = bool(cached_checked)

                    # Check for points mismatch against official event_total (GROSS) for max_gw
                    has_points_mismatch = False
                    if gw == max_gw and gw_is_finished and cached_res:
                        c_pts_map = {r.get("entry_id"): r.get("points") for r in cached_res}
                        for t_obj in standings_teams:
                            ev_tot = t_obj.get('event_total')
                            if ev_tot is not None and t_obj['entry'] in c_pts_map:
                                if c_pts_map[t_obj['entry']] != ev_tot:
                                    has_points_mismatch = True
                                    break

                    # Only reuse raw_picks when:
                    # 1. GW is live in progress (started but not finished -> picks are locked and automatic_subs haven't run yet), OR
                    # 2. GW is finished provisionally (data_checked=False -> official automatic_subs haven't run yet), OR
                    # 3. GW is finished, fully finalized (data_checked settled), and has no points mismatch.
                    gw_can_reuse_raw_picks_map[gw] = (
                        (not gw_is_finished and gw_is_started)
                        or (gw_is_finished and not is_checked and not has_corrupt_cache)
                        or (gw_is_finished and gw_fully_finalized and not has_points_mismatch and not has_corrupt_cache)
                    )

                    if not args.force and gw_is_finished and cached_gw.get("is_finished") and gw_fully_finalized and not has_corrupt_cache and not needs_enrichment and not has_points_mismatch:
                        cached_res_map = {r["entry_id"]: r for r in cached_res if (r.get("points", 0) > 0 or r.get("net_points", 0) > 0 or f"{r['entry_id']}_{gw}" in cached_squads)}
                    
                        teams_to_fetch_gw = []
                        for t_obj in sorted(standings_teams, key=lambda t: int(t.get('entry', 0))):
                            eid = t_obj['entry']
                            s_key = f"{eid}_{gw}"
                            if (gw < max_gw or gw_is_started) and s_key in cached_squads and cached_squads[s_key] and cached_squads[s_key].get("dnp"):
                                squads_dict[s_key] = cached_squads[s_key]
                                continue
                            if eid in cached_res_map and s_key in cached_squads:
                                gameweeks_dict[str(gw)]["results"].append(dict(cached_res_map[eid]))
                                c_sq_obj = cached_squads.get(s_key)
                                if gw < max_gw and gw_fully_finalized and isinstance(c_sq_obj, dict):
                                    c_sq_obj = {k: v for k, v in c_sq_obj.items() if k not in ("raw_picks", "raw_hist")}
                                squads_dict[s_key] = c_sq_obj
                            else:
                                teams_to_fetch_gw.append(t_obj)
                            
                        if len(teams_to_fetch_gw) == 0:
                            print(f" -> Reusing cached data for League {lid} GW {gw} (Finished, {len(standings_teams)} teams)")
                            gameweeks_dict[str(gw)]["is_finished"] = True
                            gameweeks_dict[str(gw)]["is_started"] = True
                            continue
                        else:
                            print(f" -> Reused {len(gameweeks_dict[str(gw)]['results'])} cached teams, fetching {len(teams_to_fetch_gw)} new/missing teams for League {lid} GW {gw}...")
                            for t_obj in teams_to_fetch_gw:
                                work_items.append((t_obj, gw))
                    else:
                        for t_obj in standings_teams:
                            work_items.append((t_obj, gw))

                if work_items:
                    # Ensure live elements are available for any GW present in work_items
                    work_gws = set(gw for (_, gw) in work_items)
                    live_fetch_failed_gws = set()
                    t1_fetch_errors_by_gw = {}
                    for wgw in work_gws:
                        if wgw not in live_by_gw or not live_by_gw[wgw]:
                            try:
                                print(f" -> Fetching live elements for GW {wgw} (required for team picks)...")
                                live_data = fetch(f'https://fantasy.premierleague.com/api/event/{wgw}/live/')
                                live_by_gw[wgw], live_mins_by_gw[wgw] = extract_live_points_and_mins(live_data, get_gw_fixtures_raw(wgw))
                            except Exception as e:
                                print(f"Error fetching live GW {wgw}: {e}")
                                live_fetch_failed_gws.add(wgw)
                                if wgw not in live_by_gw:
                                    live_by_gw[wgw] = {}
                                if wgw not in live_mins_by_gw:
                                    live_mins_by_gw[wgw] = {}

                    print(f" -> Fetching {len(work_items)} team-gameweek picks for League {lid}...")

                    def process_team_picks(entry_tuple):
                        t_obj, gw = entry_tuple
                        eid = t_obj['entry']
                        this_gw_finished = gw_status_map.get(gw, False)
                        this_gw_started = gw_started_map.get(gw, False)
                        this_gw_checked = gw_checked_map.get(gw, False)
                        can_reuse_raw_picks = gw_can_reuse_raw_picks_map.get(gw, False)
                        s_key = f"{eid}_{gw}"
                        c_gw = cached_gw_data.get(str(gw), {}) if cached_gw_data else {}
                        c_res = next((r for r in c_gw.get("results", []) if r.get("entry_id") == eid), None)
                        c_sq = cached_squads.get(s_key) if cached_squads else None
                        try:
                            cached_sq = c_sq
                            is_safe_cached_sq = cached_sq and cached_sq.get("raw_picks") and (
                                (not this_gw_finished and this_gw_started) or cached_sq.get("final_checked") or not this_gw_checked
                            )
                            if not args.force and can_reuse_raw_picks and is_safe_cached_sq:
                                picks = cached_sq.get("raw_picks", [])
                                hist = cached_sq.get("raw_hist", {})
                                chip = cached_sq.get("chip")
                                hits = int(hist.get('event_transfers_cost') if hist.get('event_transfers_cost') is not None else (cached_sq.get("hits") or 0))
                                chip_norm = str(chip or '').strip().lower().replace('_', '')
                                if chip_norm in ('wildcard', 'freehit'):
                                    hits = 0
                                auto_subs = [s for s in cached_sq.get("auto_subs", []) if not s.get("is_provisional")]
                            else:
                                cache_key = (eid, gw)
                                with picks_lock:
                                    picks_resp = global_picks_cache.get(cache_key)
                                if picks_resp is None:
                                    picks_resp = fetch(f'https://fantasy.premierleague.com/api/entry/{eid}/event/{gw}/picks/')
                                    with picks_lock:
                                        global_picks_cache[cache_key] = picks_resp
                                hist = picks_resp.get('entry_history', {})
                                chip = picks_resp.get('active_chip')
                                hits = int(hist.get('event_transfers_cost') or 0)
                                chip_norm = str(chip or '').strip().lower().replace('_', '')
                                if chip_norm in ('wildcard', 'freehit'):
                                    hits = 0
                                auto_subs = picks_resp.get('automatic_subs', [])
                                picks = picks_resp.get('picks', [])
                            live_pts_gw = live_by_gw.get(gw, {})
                            live_mins_gw = live_mins_by_gw.get(gw, {})
                            raw_picks, starters, bench, final_auto_subs, raw_points, bench_pts_disp, capt_name = resolve_lineup_and_points(
                                picks,
                                chip,
                                auto_subs,
                                elements,
                                teams_by_id,
                                element_types,
                                live_pts_gw,
                                live_mins_gw,
                                gw_status_map.get(gw, False),
                                gw_finished_teams_map.get(gw, set()),
                                gw_unstarted_teams_map.get(gw, set()),
                            )

                            # Resiliency: Only override with official entry_history points once data_checked is True (settled)
                            # or if live raw_points is 0 while official_pts > 0.
                            official_pts = hist.get('points')
                            if official_pts is not None and official_pts > 0 and (raw_points == 0 or (this_gw_finished and this_gw_checked)):
                                raw_points = official_pts

                            # Resiliency: If live elements fetch failed during active GW, preserve cached non-zero points
                            if raw_points == 0 and (gw in live_fetch_failed_gws or not live_pts_gw) and c_res and (c_res.get('points', 0) > 0 or c_res.get('net_points', 0) > 0) and not this_gw_checked:
                                print(f" -> Preserving cached live points for team {eid} GW {gw} (live elements fetch was unavailable).")
                                return (gw, eid, copy.deepcopy(c_res), copy.deepcopy(c_sq) if c_sq else {})

                            hits = int(hits or 0)
                            net_points = raw_points - hits
                            team_val = round((hist.get('value') or 1000) / 10.0, 1)
                            team_bank = round((hist.get('bank') or 0) / 10.0, 1)
                            event_tx = hist.get('event_transfers', 0)

                            result_item = {
                                "entry_id": eid,
                                "team_name": t_obj['entry_name'],
                                "player_name": t_obj['player_name'],
                                "points": raw_points,
                                "hits": hits,
                                "net_points": net_points,
                                "captain": capt_name,
                                "chip": chip,
                                "bench_points": bench_pts_disp,
                                "team_value": team_val,
                                "bank": team_bank,
                                "transfers_count": event_tx,
                                "overall_rank": hist.get('overall_rank')
                            }

                            is_settled_past_gw = bool(gw < max_gw and this_gw_finished and this_gw_checked)
                            squad_item = {
                                "starting": starters,
                                "bench": bench,
                                "auto_subs": final_auto_subs,
                                "chip": chip,
                                "hits": hits,
                                "final_checked": bool(this_gw_finished and this_gw_checked)
                            }
                            if not is_settled_past_gw:
                                squad_item["raw_picks"] = raw_picks
                                squad_item["raw_hist"] = hist
                            return (gw, eid, result_item, squad_item)
                        except Exception as err:
                            print(f"Error {eid} GW {gw}: {err}")
                            if cached_gw_data and cached_squads:
                                c_gw = cached_gw_data.get(str(gw), {})
                                c_res = next((r for r in c_gw.get("results", []) if r.get("entry_id") == eid), None)
                                c_sq = cached_squads.get(f"{eid}_{gw}")
                                if (gw < max_gw or this_gw_started) and c_sq and c_sq.get("dnp"):
                                    return (gw, eid, None, copy.deepcopy(c_sq))
                                if c_res:
                                    print(f" -> Recovered cached data for team {eid} GW {gw} following fetch error.")
                                    t1_fetch_errors_by_gw[gw] = t1_fetch_errors_by_gw.get(gw, 0) + 1
                                    return (gw, eid, copy.deepcopy(c_res), copy.deepcopy(c_sq) if c_sq else {})
                        
                            # Resilient fallback for 404 / late joiner / missing event picks (only mark DNP after GW starts)
                            if ("404" in str(err) or "Not Found" in str(err)) and (gw < max_gw or this_gw_started):
                                print(f" -> Team {eid} was not active in GW {gw} (404/joined late). Marking as DNP.")
                                dnp_squad = {
                                    "dnp": True,
                                    "starting": [],
                                    "bench": [],
                                    "auto_subs": []
                                }
                                return (gw, eid, None, dnp_squad)
                            print(f"⚠️ [WARNING] Failed to fetch team {eid} for GW {gw} and no valid cache exists! Team may be missing from this run.")
                            t1_fetch_errors_by_gw[gw] = t1_fetch_errors_by_gw.get(gw, 0) + 1
                            return None

                    with ThreadPoolExecutor(max_workers=5) as executor:
                        fetched_results = list(executor.map(process_team_picks, work_items))
                    _fpl_breaker.raise_if_unavailable()

                    for res in fetched_results:
                        if res:
                            gw, eid, result_item, squad_item = res
                            if result_item:
                                gameweeks_dict[str(gw)]["results"].append(result_item)
                            if squad_item:
                                squads_dict[f"{eid}_{gw}"] = squad_item

                    # Partial-failure guard: never finalize a GW as data_checked=True if live/picks fetch failed
                    for failed_gw in set(live_fetch_failed_gws) | {g for g, cnt in t1_fetch_errors_by_gw.items() if cnt > 0}:
                        if str(failed_gw) in gameweeks_dict:
                            gameweeks_dict[str(failed_gw)]["data_checked"] = False
                            print(f" -> ⚠️ [Partial Failure Guard] League {lid} GW {failed_gw} kept data_checked=False due to fetch errors.")

                # Cache Corruption Prevention: Recover any missing teams from previous cache
                # Historical finalized GWs keep departed teams intact; active/current unfinalized GW restricts recovery to active standings
                active_eids_t1 = {int(t["entry"]) for t in standings_teams}
                prev_t1_count = len((cached_league or {}).get("teams") or [])
                safe_t1_standings = (
                    bool(standings_fetch_complete)
                    and len(active_eids_t1) > 0
                    and (prev_t1_count == 0 or len(active_eids_t1) >= max(1, int(prev_t1_count * 0.7)))
                )
                for gw_idx in range(1, max_gw + 1):
                    gw_k = str(gw_idx)
                    c_gw_obj = cached_gw_data.get(gw_k, {}) if cached_gw_data else {}
                    cached_gw_res = c_gw_obj.get("results", [])
                    is_hist_finalized = (gw_idx < max_gw) or (bool(c_gw_obj.get("is_finished")) and bool(c_gw_obj.get("data_checked")))
                    allowed_recovery = None if (is_hist_finalized or not safe_t1_standings) else active_eids_t1
                    gameweeks_dict[gw_k]["results"] = recover_missing_teams_from_cache(
                        gameweeks_dict[gw_k]["results"],
                        cached_gw_res,
                        allowed_eids=allowed_recovery,
                    )

                # Preserve any existing cached squads that were not refreshed
                if cached_squads:
                    for s_k, s_v in cached_squads.items():
                        if s_k not in squads_dict:
                            squads_dict[s_k] = s_v

                # Resiliency: Strictly deduplicate results by entry_id for all gameweeks
                for gw_key in gameweeks_dict:
                    seen_eids = set()
                    unique_res = []
                    for r in gameweeks_dict[gw_key]["results"]:
                        reid = r.get("entry_id")
                        if reid not in seen_eids:
                            seen_eids.add(reid)
                            unique_res.append(r)
                    gameweeks_dict[gw_key]["results"] = unique_res

                # Precompute O(1) web_name lookup map and helper to extract player element ID safely
                web_name_to_id = {el.get("web_name"): el_id for el_id, el in elements.items() if el.get("web_name")}
                def extract_pid(p):
                    if isinstance(p, dict):
                        if "id" in p and p["id"]:
                            return p["id"]
                        return web_name_to_id.get(p.get("name"))
                    return None

                # Calculate transfer impact between consecutive GWs for each team
                for gw in range(1, max_gw + 1):
                    gw_str = str(gw)
                    gw_res_list = gameweeks_dict[gw_str]["results"]
                    has_stale_dnp_diff = any(
                        squads_dict.get(f"{r['entry_id']}_{gw - 1}", {}).get("dnp")
                        and ((r.get("transfers_count") or 0) > 0 or bool(r.get("transfer_moves")))
                        for r in gw_res_list
                    )
                    if (
                        not args.force
                        and not has_stale_dnp_diff
                        and gw < max_gw
                        and gw_status_map.get(gw, False)
                        and gw_res_list
                        and all(r.get("transfers_net_impact") is not None and r.get("transfer_moves") is not None for r in gw_res_list)
                    ):
                        continue
                    gw_live = ensure_live_gw(gw) if gw > 1 else None
                    for r in gw_res_list:
                        eid = r["entry_id"]
                        if gw == 1:
                            r["transfers_count"] = 0
                            r["transfers_pts_gain"] = 0
                            r["transfers_net_impact"] = 0
                            r["transfer_moves"] = []
                        else:
                            sq_curr = squads_dict.get(f"{eid}_{gw}")
                            # If previous gameweek was Free Hit, the baseline squad reverts back to before Free Hit
                            prev_gw = gw - 1
                            while prev_gw >= 1:
                                prev_res = gameweeks_dict.get(str(prev_gw), {}).get("results", [])
                                prev_r = next((x for x in prev_res if x.get("entry_id") == eid), None)
                                prev_chip = str(prev_r.get("chip") or '').strip().lower().replace('_', '') if prev_r else ''
                                if prev_r and prev_chip == "freehit":
                                    prev_gw -= 1
                                else:
                                    break
                            sq_prev = squads_dict.get(f"{eid}_{prev_gw}")
                            if sq_curr and sq_prev and not sq_curr.get("dnp") and not sq_prev.get("dnp"):
                                curr_ids = set(extract_pid(p) for p in sq_curr.get("starting", []) + sq_curr.get("bench", []) if extract_pid(p) is not None)
                                prev_ids = set(extract_pid(p) for p in sq_prev.get("starting", []) + sq_prev.get("bench", []) if extract_pid(p) is not None)
                                tin = curr_ids - prev_ids
                                tout = prev_ids - curr_ids
                                pts_in = sum(gw_live.get(pid, 0) for pid in tin) if gw_live else 0
                                pts_out = sum(gw_live.get(pid, 0) for pid in tout) if gw_live else 0
                                moves_gain = pts_in - pts_out
                                team_hits = int(r.get("hits") or 0)
                                net_impact = moves_gain - team_hits

                                moves = []
                                in_list = sorted(list(tin), key=lambda x: elements.get(x, {}).get('element_type', 99))
                                out_list = sorted(list(tout), key=lambda x: elements.get(x, {}).get('element_type', 99))
                                max_len = max(len(in_list), len(out_list))
                                for i in range(max_len):
                                    m_in_id = in_list[i] if i < len(in_list) else None
                                    m_out_id = out_list[i] if i < len(out_list) else None
                                    m_in_name = elements.get(m_in_id, {}).get("web_name", "-") if m_in_id else "-"
                                    m_out_name = elements.get(m_out_id, {}).get("web_name", "-") if m_out_id else "-"
                                    m_in_pts = gw_live.get(m_in_id, 0) if (gw_live and m_in_id) else 0
                                    m_out_pts = gw_live.get(m_out_id, 0) if (gw_live and m_out_id) else 0
                                    moves.append({
                                        "in": m_in_name,
                                        "in_id": m_in_id,
                                        "in_pts": m_in_pts,
                                        "out": m_out_name,
                                        "out_id": m_out_id,
                                        "out_pts": m_out_pts,
                                        "net": m_in_pts - m_out_pts
                                    })

                                r["transfers_count"] = len(tin)
                                r["transfers_pts_gain"] = moves_gain
                                r["transfers_net_impact"] = net_impact
                                r["transfer_moves"] = moves
                            else:
                                if (sq_curr and sq_curr.get("dnp")) or (sq_prev and sq_prev.get("dnp")) or "transfers_count" not in r:
                                    r["transfers_count"] = 0
                                r["transfers_pts_gain"] = 0
                                r["transfers_net_impact"] = -int(r.get("hits") or 0)
                                r["transfer_moves"] = []

            # Sort and finalize all gameweeks results
            for gw in range(1, max_gw + 1):
                gw_str = str(gw)
                gameweeks_dict[gw_str]["results"].sort(key=lambda x: x.get("net_points", 0), reverse=True)
                gameweeks_dict[gw_str]["is_finished"] = gw_status_map.get(gw, False)
                gameweeks_dict[gw_str]["is_started"] = gw_started_map.get(gw, False)
                gameweeks_dict[gw_str]["unstarted_teams"] = sorted(teams_by_id.get(tid, str(tid)) for tid in gw_unstarted_teams_map.get(gw, set()))

            # Backfill missing historical GW overall_rank via /history/ (Tier 1 only, once per missing GW)
            if league_tier == 1:
                gws_missing_ov = {}
                for gw_num in range(1, max_gw + 1):
                    if not gw_status_map.get(gw_num, False):
                        continue
                    res_list = gameweeks_dict.get(str(gw_num), {}).get("results", [])
                    missing_in_gw = [r["entry_id"] for r in res_list if not r.get("overall_rank")]
                    if missing_in_gw:
                        gws_missing_ov[gw_num] = set(missing_in_gw)

                if gws_missing_ov:
                    all_missing_eids = sorted({eid for s in gws_missing_ov.values() for eid in s})
                    to_fetch_hist = [eid for eid in all_missing_eids if eid not in global_history_cache]
                    if to_fetch_hist:
                        print(f" -> Backfilling historical overall_rank for {len(to_fetch_hist)} Tier 1 team(s) across {len(gws_missing_ov)} finished GW(s)...")
                        def _fetch_entry_hist(eid_val):
                            try:
                                h_resp = fetch(f'https://fantasy.premierleague.com/api/entry/{eid_val}/history/')
                                ev_map = {
                                    int(item['event']): item.get('overall_rank')
                                    for item in (h_resp.get('current') or [])
                                    if item.get('event') and item.get('overall_rank')
                                }
                                return (eid_val, ev_map)
                            except Exception as h_err:
                                logging.debug("History backfill skipped for %s: %s", eid_val, h_err)
                                return (eid_val, None)
                        with ThreadPoolExecutor(max_workers=5) as h_exec:
                            for eid_val, ev_map in h_exec.map(_fetch_entry_hist, to_fetch_hist):
                                if ev_map is not None:
                                    with picks_lock:
                                        global_history_cache[eid_val] = ev_map
                    for gw_num in gws_missing_ov:
                        for r in gameweeks_dict.get(str(gw_num), {}).get("results", []):
                            if not r.get("overall_rank"):
                                hist_ev_map = global_history_cache.get(r["entry_id"])
                                if hist_ev_map and gw_num in hist_ev_map:
                                    r["overall_rank"] = hist_ev_map[gw_num]

            # Enrich teams_list with official Overall Rank and exact cumulative total_hits
            if league_tier == 1:
                hits_by_eid = {}
                for gw_num in range(1, max_gw + 1):
                    for r in gameweeks_dict.get(str(gw_num), {}).get("results", []):
                        reid = r.get("entry_id")
                        if reid is not None:
                            hits_by_eid[reid] = hits_by_eid.get(reid, 0) + int(r.get("hits") or 0)
                for t_obj in teams_list:
                    if t_obj.get("entry_id") in hits_by_eid:
                        t_obj["total_hits"] = hits_by_eid[t_obj["entry_id"]]
                latest_gw_res = {r["entry_id"]: r.get("overall_rank") for r in gameweeks_dict.get(str(max_gw), {}).get("results", []) if r.get("overall_rank")}
                max_gw_finished = gw_status_map.get(max_gw, False)
                max_gw_checked = gw_checked_map.get(max_gw, False)
                cached_max_gw_obj = cached_gw_data.get(str(max_gw), {}) if cached_gw_data else {}
                cached_max_gw_fin = bool(cached_max_gw_obj.get("is_finished"))
                cached_max_gw_checked = bool(cached_max_gw_obj.get("data_checked"))
                gw_just_settled = bool(
                    (max_gw_finished and not cached_max_gw_fin)
                    or (max_gw_checked and not cached_max_gw_checked)
                )
                cached_ov_entries = ((cached_league.get("cup") or {}).get("overall_cup") or {}).get("entries") or {} if cached_league else {}
                qual_start_gw = (int(overall_cup_qual_gw) + 1) if overall_cup_qual_gw is not None else 15
                cup_active_for_gw = bool(overall_cup_id and max_gw >= qual_start_gw)
                entries_needing_refresh = set()
                for t in teams_list:
                    eid = t["entry_id"]
                    if not (cached_teams_map.get(eid, {}).get("overall_rank")):
                        entries_needing_refresh.add(eid)
                    if cup_active_for_gw:
                        c_cup = cached_ov_entries.get(str(eid))
                        if not isinstance(c_cup, dict) or not c_cup.get("status") or c_cup.get("status") == "pending":
                            entries_needing_refresh.add(eid)
                        elif c_cup.get("status") in ("alive", "bye"):
                            c_matches = c_cup.get("matches") or []
                            max_gw_match = next((m for m in c_matches if int(m.get("event") or 0) == max_gw), None)
                            if max_gw_match is None:
                                entries_needing_refresh.add(eid)
                            elif (max_gw_finished or max_gw_checked) and not max_gw_match.get("is_bye") and max_gw_match.get("winner") is None:
                                entries_needing_refresh.add(eid)

                should_refresh_entry_summary = bool(
                    args.force
                    or not cached_data
                    or len(entries_needing_refresh) > 0
                    or ((max_gw_finished or max_gw_checked) and (gw_just_settled or is_heartbeat_window))
                )

                if should_refresh_entry_summary:
                    if args.force or not cached_data or ((max_gw_finished or max_gw_checked) and (gw_just_settled or is_heartbeat_window)):
                        t1_eids = [t["entry_id"] for t in teams_list]
                    else:
                        t1_eids = sorted(entries_needing_refresh)
                    to_fetch_entry = [eid for eid in t1_eids if eid not in global_entry_cache]
                    if to_fetch_entry:
                        def _fetch_entry_summary(eid_val):
                            try:
                                e_resp = fetch(f'https://fantasy.premierleague.com/api/entry/{eid_val}/')
                                return (eid_val, e_resp)
                            except Exception as e_err:
                                logging.debug("Entry summary fetch skipped for %s: %s", eid_val, e_err)
                                return (eid_val, None)
                        with ThreadPoolExecutor(max_workers=5) as e_exec:
                            for eid_val, e_resp in e_exec.map(_fetch_entry_summary, to_fetch_entry):
                                if isinstance(e_resp, dict):
                                    with picks_lock:
                                        global_entry_cache[eid_val] = e_resp

                entries_needing_cup_history = set()
                if cup_active_for_gw and max_gw > qual_start_gw and overall_cup_id:
                    for t in teams_list:
                        eid = t["entry_id"]
                        c_cup = cached_ov_entries.get(str(eid)) or {}
                        c_matches = c_cup.get("matches") or []
                        cached_evs = {int(m.get("event") or 0) for m in c_matches if m.get("event")}
                        e_summary = global_entry_cache.get(eid)
                        raw_sum_matches = (e_summary.get("leagues") or {}).get("cup_matches") or [] if isinstance(e_summary, dict) else []
                        sum_evs = {int(m.get("event") or 0) for m in raw_sum_matches if m.get("league") == overall_cup_id and m.get("event")}
                        combined_evs = cached_evs | sum_evs
                        latest_ev = max(combined_evs) if combined_evs else 0
                        # Backfill if team has a match beyond qual_start_gw (or is alive/bye) and lacks prior round(s)
                        if latest_ev > qual_start_gw:
                            expected_prior = set(range(qual_start_gw, latest_ev))
                            if not expected_prior.issubset(cached_evs):
                                entries_needing_cup_history.add(eid)
                        elif c_cup.get("status") in ("alive", "bye"):
                            expected_up_to = set(range(qual_start_gw, max_gw))
                            if not expected_up_to.issubset(cached_evs):
                                entries_needing_cup_history.add(eid)

                    to_fetch_cup_hist = [eid for eid in sorted(entries_needing_cup_history) if eid not in global_cup_history_cache]
                    if to_fetch_cup_hist:
                        print(f"Backfilling multi-round Overall Cup history for League {lid} ({len(to_fetch_cup_hist)} teams)...")
                        def _fetch_cup_hist_entry(eid_val):
                            return (eid_val, fetch_overall_cup_entry_history(overall_cup_id, eid_val))
                        with ThreadPoolExecutor(max_workers=5) as h_exec:
                            for eid_val, h_matches in h_exec.map(_fetch_cup_hist_entry, to_fetch_cup_hist):
                                if isinstance(h_matches, list):
                                    with picks_lock:
                                        global_cup_history_cache[eid_val] = h_matches

                overall_cup_entries_out = {}
                for t in teams_list:
                    eid = t["entry_id"]
                    cached_ov = cached_teams_map.get(eid, {}).get("overall_rank")
                    e_summary = global_entry_cache.get(eid, {})
                    sum_ov = e_summary.get("summary_overall_rank") if isinstance(e_summary, dict) else None
                    if sum_ov and int(sum_ov) > 0:
                        t["overall_rank"] = int(sum_ov)
                    elif (gw_just_settled or max_gw_checked) and eid in latest_gw_res:
                        t["overall_rank"] = latest_gw_res[eid]
                    elif cached_ov and max_gw_finished:
                        t["overall_rank"] = cached_ov
                    elif eid in latest_gw_res:
                        t["overall_rank"] = latest_gw_res[eid]
                    elif cached_ov:
                        t["overall_rank"] = cached_ov

                    overall_cup_entries_out[str(eid)] = extract_overall_cup_entry(
                        e_summary=e_summary if isinstance(e_summary, dict) and e_summary else None,
                        eid=eid,
                        overall_cup_id=overall_cup_id,
                        overall_qual_gw=overall_cup_qual_gw,
                        max_gw=max_gw,
                        cached_entry_cup=cached_ov_entries.get(str(eid)),
                        h2h_history_matches=global_cup_history_cache.get(eid),
                    )

                cached_ml_cup = (cached_league.get("cup") or {}).get("mini_league_cup") if cached_league else None
                mini_league_cup_out = fetch_mini_league_cup(lid, cached_ml_cup)
                league_cup_obj = {
                    "overall_cup": {
                        "cup_league_id": overall_cup_id,
                        "qualification_event": overall_cup_qual_gw,
                        "qualification_numbers": overall_cup_meta.get("qualification_numbers"),
                        "name": overall_cup_meta.get("name") or "Overall Cup",
                        "entries": overall_cup_entries_out,
                    },
                    "mini_league_cup": mini_league_cup_out,
                }
            else:
                league_cup_obj = (cached_league.get("cup") or {}) if cached_league else {}
                latest_fpl_ov = {r["entry_id"]: r.get("fpl_overall_rank") for r in gameweeks_dict.get(str(max_gw), {}).get("results", []) if r.get("fpl_overall_rank")}
                for t in teams_list:
                    eid = t["entry_id"]
                    cached_fpl_ov = cached_teams_map.get(eid, {}).get("fpl_overall_rank")
                    if eid in latest_fpl_ov:
                        t["fpl_overall_rank"] = latest_fpl_ov[eid]
                    elif cached_fpl_ov:
                        t["fpl_overall_rank"] = cached_fpl_ov

            if cached_league and cached_league.get("teams") and len(teams_list) == 0:
                print(f" -> [Resilience] Fetched teams empty for League {lid}. Safely falling back to cached league data.")
                multi_league_output["leagues"][str(lid)] = cached_league
                league_problems[str(lid)] = ("empty_standings", "FPL returned no teams; saved data kept")
            else:
                departed_teams_map = (
                    tier2_departed_teams_map
                    if tier2_departed_teams_map is not None
                    else compute_departed_teams(
                        standings_teams=standings_teams,
                        cached_league=cached_league,
                        gameweeks_dict=gameweeks_dict,
                        non_prize_ids=lcfg.get('non_prize_teams', []),
                        standings_fetch_complete=standings_fetch_complete,
                    )
                )
                if departed_teams_map:
                    print(f" -> [Departed] Tracked {len(departed_teams_map)} mid-season departed team(s) in League {lid}: {list(departed_teams_map.keys())}")
                multi_league_output["leagues"][str(lid)] = {
                    "id": lid,
                    "name": league_name,
                    "season": current_season,
                    "tier": league_tier,
                    "teams": teams_list,
                    "departed_teams": departed_teams_map,
                    "joined_teams": sync_guard.update_joined_teams(
                        cached_league=cached_league,
                        standings_eids=[int(t["entry"]) for t in standings_teams],
                        new_entries=((first_league_resp or {}).get("new_entries") or {}).get("results"),
                        league_created=((first_league_resp or {}).get("league") or {}).get("created"),
                        events_deadlines=events_deadlines,
                        max_gw=max_gw,
                        max_gw_finished=gw_status_map.get(max_gw, False),
                    ),
                    "gameweeks": gameweeks_dict,
                    "squads": squads_dict,
                    "cup": league_cup_obj,
                }
                synced_lids.append(str(lid))

            summary_stats.append({
                "id": lid,
                "name": league_name,
                "tier": league_tier,
                "teams_count": len(teams_list),
                "gws_count": max_gw
            })

        except Exception as e:
            print(f"Error processing league {lid}: {e}")
            league_problems[str(lid)] = ("sync_error", str(e)[:200] or type(e).__name__)
            if cached_data and "leagues" in cached_data and str(lid) in cached_data["leagues"]:
                print(f" -> [Resilience] Safely preserving existing cached data for League {lid}.")
                multi_league_output["leagues"][str(lid)] = cached_data["leagues"][str(lid)]
                summary_stats.append({
                    "id": lid,
                    "name": cached_data["leagues"][str(lid)].get("name", f"League {lid}"),
                    "tier": cached_data["leagues"][str(lid)].get("tier", 1),
                    "teams_count": len(cached_data["leagues"][str(lid)].get("teams", [])),
                    "gws_count": max_gw
                })

    # Ensure every configured league is preserved in output, falling back to cache if missed
    if cached_data and "leagues" in cached_data:
        for lid_str in leagues_config.keys():
            if lid_str not in multi_league_output["leagues"] and lid_str in cached_data["leagues"]:
                print(f" -> [Resilience] Restoring missing League {lid_str} from cache.")
                multi_league_output["leagues"][lid_str] = cached_data["leagues"][lid_str]

    if league_problems:
        multi_league_output["sync_status"] = "partial"
        print(f"\n⚠️  [Data Guard] {len(league_problems)} league(s) kept on saved data: {', '.join(sorted(league_problems))}")
    _save_sync_health(league_problems=league_problems, ok_lids=synced_lids)
    _fpl_breaker.begin_scope()

    # 4.35 Sync External Overall Cup Opponent Picks once per GW (for 15s live scores & Pitch Modal)
    has_changed = False
    try:
        if sync_cup_opponent_picks(
            leagues_output=multi_league_output["leagues"],
            max_gw=max_gw,
            overall_qual_gw=overall_cup_qual_gw,
            base_dir=base_dir,
            current_season=current_season,
            gw_checked_map=gw_checked_map,
        ):
            has_changed = True
    except Exception as opp_err:
        print(f"Notice: Could not sync Overall Cup opponent picks: {opp_err}")

    # 4.4 Hybrid Transfer Suggestions Engine (FPL Official Model + Fixtures FDR + Azure AI xP)
    next_event = next((e for e in events if e.get('is_next')), None)
    is_season_finished = bool(
        max_gw >= 38
        and gw_status_map.get(38)
        and gw_checked_map.get(38)
        and next_event is None
    )
    multi_league_output["season_finished"] = is_season_finished
    raw_upcoming = next_event['id'] if next_event else (max_gw + 1 if gw_status_map.get(max_gw) else max_gw)
    upcoming_gw = max(1, min(38, int(raw_upcoming)))
    print(f"Building Hybrid Transfer Suggestions for upcoming GW {upcoming_gw}...")
    cached_ts = cached_data.get("transfer_suggestions", {}) if cached_data else {}
    azure_ts_data = cached_ts if (cached_ts.get("gw") == upcoming_gw and cached_ts.get("engine") == "hybrid") else {}

    try:
        azure_key = os.environ.get('AZURE_TRANSFER_FUNCTION_KEY', '').strip()
        if azure_key and not is_season_finished:
            ts_url = f'https://fontendfunctionsnortheuropenew.azurewebsites.net/api/TransferSuggestionsFunction?gameweeks={upcoming_gw}&generalSuggestions=1'
            ts_headers = {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
                'FunctionKey': azure_key
            }
            ts_resp = fetch(ts_url, headers_override=ts_headers, retries=3, delay=1.5, timeout=12)
            if ts_resp and ts_resp.get("Succeeded"):
                azure_ts_data = ts_resp
        elif is_season_finished:
            print("Notice: Season finalized (GW38 checked). Skipping Azure TransferSuggestions fetch.")
        else:
            print("Notice: AZURE_TRANSFER_FUNCTION_KEY is not configured. Using FPL In-House Model (+ cached Azure blend if matching GW).")
    except Exception as ts_err:
        print(f"Notice: Could not fetch Azure transfer suggestions (continuing with FPL In-House Model): {ts_err}")

    all_fixtures = []
    try:
        fx_resp = fetch('https://fantasy.premierleague.com/api/fixtures/', retries=3, delay=1.0, timeout=15)
        if isinstance(fx_resp, list):
            all_fixtures = fx_resp
            print(f" -> Loaded {len(all_fixtures)} fixtures for FDR / DGW / BGW analysis.")
    except Exception as fx_err:
        print(f"Notice: Could not fetch full FPL fixtures list: {fx_err}")

    if all_fixtures:
        try:
            fixtures_results_path = os.path.join(base_dir, 'data', 'fixtures_results.json')
            fixtures_payload = build_fixtures_results_payload(all_fixtures, teams_by_id)
            if isinstance(fixtures_payload, dict):
                fixtures_payload["season"] = current_season
            existing_fixtures_payload = None
            if os.path.exists(fixtures_results_path):
                with open(fixtures_results_path, 'r', encoding='utf-8') as f_fx:
                    existing_fixtures_payload = json.load(f_fx)
            if fixtures_payload != existing_fixtures_payload:
                os.makedirs(os.path.dirname(fixtures_results_path), exist_ok=True)
                atomic_json_dump(fixtures_payload, fixtures_results_path, create_backup=False)
                has_changed = True
                print(f" -> Updated data/fixtures_results.json ({len(fixtures_payload.get('events', {}))} events)")
            else:
                print(" -> data/fixtures_results.json unchanged")
        except Exception as fx_save_err:
            print(f"Notice: Could not save data/fixtures_results.json: {fx_save_err}")

    try:
        if not all_fixtures and cached_ts.get("gw") == upcoming_gw:
            raise RuntimeError("fixtures unavailable")
        built_ts = build_hybrid_transfer_suggestions(
            elements=elements,
            teams_by_id=teams_by_id,
            element_types=element_types,
            max_gw=max_gw,
            upcoming_gw=upcoming_gw,
            all_fixtures=all_fixtures,
            azure_ts_data=azure_ts_data,
            leagues_output=multi_league_output["leagues"],
        )
        ts_gw_changed = built_ts.get("gw") != cached_ts.get("gw")
        content_changed = (
            ts_gw_changed or
            built_ts.get("engine") != cached_ts.get("engine") or
            built_ts.get("club_fx") != cached_ts.get("club_fx") or
            built_ts.get("pool") != cached_ts.get("pool") or
            built_ts.get("squad_index") != cached_ts.get("squad_index") or
            built_ts.get("GoalKeepers") != cached_ts.get("GoalKeepers") or
            built_ts.get("Defenders") != cached_ts.get("Defenders") or
            built_ts.get("Midfielders") != cached_ts.get("Midfielders") or
            built_ts.get("Forwards") != cached_ts.get("Forwards")
        )
        updated_ts_time = datetime.now(timezone.utc).isoformat() if content_changed else cached_ts.get("updated_at", datetime.now(timezone.utc).isoformat())
        built_ts["updated_at"] = updated_ts_time
        multi_league_output["transfer_suggestions"] = built_ts

        print(f" -> Hybrid Transfer Suggestions ready (engine={built_ts.get('engine')}, pool={len(built_ts.get('pool', []))}, squad_index={len(built_ts.get('squad_index', {}))})")
        # Only a new GW rolls transfer suggestions immediately; off-matchday sel_pct drift waits for the 6h heartbeat
        if ts_gw_changed:
            has_changed = True
    except Exception as hybrid_err:
        print(f"Notice: Could not build hybrid transfer suggestions: {hybrid_err}")
        if cached_ts:
            print(" -> [Resilience] Preserving existing cached transfer suggestions.")
            multi_league_output["transfer_suggestions"] = cached_ts

    # 4.5 Smart Commit: Detect if any scores, standings, or GW status changed
    has_changed = check_data_has_changed(cached_data, multi_league_output) or has_changed

    # Heartbeat: Allow sync if it's been more than 6 hours since last sync (suppressed during off-season)
    HEARTBEAT_INTERVAL_SECONDS = 6 * 3600  # 6 hours
    last_sync_iso = cached_data.get("last_sync_iso") if cached_data else None
    is_heartbeat = False
    if last_sync_iso and not is_season_finished:
        try:
            last_dt = datetime.strptime(last_sync_iso, '%Y-%m-%d %H:%M:%S').replace(tzinfo=tz_th)
            if (now_th - last_dt).total_seconds() >= HEARTBEAT_INTERVAL_SECONDS:
                is_heartbeat = True
                print(f" -> [Smart Commit] Periodic Heartbeat triggered (> {HEARTBEAT_INTERVAL_SECONDS // 3600}h since last sync).")
        except Exception as hb_exc:
            logging.debug("Heartbeat timestamp parse fallback: %s", hb_exc)
            is_heartbeat = True
    elif is_season_finished:
        print(" -> [Off-Season] All 38 GWs checked and finalized. 6h periodic heartbeat suppressed.")

    if not has_changed and not is_heartbeat and not args.force and not getattr(args, "repair_tier2_history", False) and not int(getattr(args, "repair_gw", 0) or 0) and cached_data:
        print("\n⚡ [Smart Commit] No matchday score changes detected.")
        print(f"   Preserving sync timestamp: {cached_data.get('last_sync')}")
        print("   Skipping redundant Git commit (Zero Git Bloat) 🚀")
        elapsed = time.time() - start_time
        print(f"\n=======================================================")
        print(f"✅ Fast sync completed in {elapsed:.2f} seconds (0 disk mutations)!")
        print(f"   Last Sync: {cached_data.get('last_sync', sync_time_str)}")
        return False, max_gw
    else:
        change_reason = "Points/Rank change" if has_changed else ("Heartbeat" if is_heartbeat else "Initial/Force sync")
        print(f"\n🚀 [Smart Commit] Live data update triggered: {change_reason} -> Updating sync timestamp to {sync_time_str}")

    # Build fresh sync telemetry (estimate serialized size accurately before atomic write)
    elapsed = time.time() - start_time
    multi_league_output["sync_telemetry"] = {
        "sync_duration_sec": round(elapsed, 2),
        "api_calls_count": _api_call_count,
        "api_retry_count": _api_retry_count,
        "api_rate_limit_count": _api_rate_limit_count,
        "master_payload_bytes": 0,
        "tier1_teams_count": sum(s['teams_count'] for s in summary_stats if s.get('tier', 1) == 1),
        "tier2_teams_count": sum(s['teams_count'] for s in summary_stats if s.get('tier', 1) == 2),
        "total_teams_count": sum(s['teams_count'] for s in summary_stats),
        "tier1_leagues_count": len([s for s in summary_stats if s.get('tier', 1) == 1]),
        "tier2_leagues_count": len([s for s in summary_stats if s.get('tier', 1) == 2]),
        "total_leagues_count": len(summary_stats),
        "smart_commit_active": True,
        "last_sync": sync_time_str,
        "last_sync_iso": sync_iso_str
    }
    serialized_bytes = len(json.dumps(multi_league_output, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    multi_league_output["sync_telemetry"]["master_payload_bytes"] = serialized_bytes + max(0, len(str(serialized_bytes)) - 1)

    # 5. Write multi_fpl_data.json atomically
    atomic_json_dump(multi_league_output, multi_json_path)

    elapsed = time.time() - start_time
    print(f"\n=======================================================")
    print(f"✅ Successfully synced all leagues in {elapsed:.2f} seconds!")
    print(f"   Last Sync: {sync_time_str}")
    print(f"   Max Gameweek: GW {max_gw} ({'Finished' if gw_status_map.get(max_gw) else 'LIVE'})")
    print(f"=======================================================")
    for s in summary_stats:
        print(f"   - League {s['id']} ({s['name']}): {s['teams_count']} teams")
    print(f"=======================================================\n")

    # 7. Write to GITHUB_STEP_SUMMARY if running in GitHub Actions
    step_summary_path = os.environ.get('GITHUB_STEP_SUMMARY')
    if step_summary_path:
        try:
            status_badge = "✅ FINISHED" if gw_status_map.get(max_gw) else "🔴 LIVE"
            summary_md = f"""## ⚽ FPLSaWaDiKa Auto Sync Summary

- **🕒 Last Sync:** {sync_time_str} (`{sync_iso_str}`)
- **🏆 Active Gameweek:** **GW {max_gw}** ({status_badge})
- **⏱️ Execution Duration:** `{elapsed:.2f}s`

### 📊 Leagues Processed
| League ID | League Name | Tier | Teams | Gameweeks |
|:---|:---|:---:|:---:|:---:|
"""
            for s in summary_stats:
                summary_md += f"| `{s['id']}` | **{s['name']}** | Tier {s.get('tier', 1)} | {s['teams_count']} | GW 1 - {s['gws_count']} |\n"

            with open(step_summary_path, 'w', encoding='utf-8') as f:
                f.write(summary_md)
        except Exception as e:
            print(f"Notice: Could not write GITHUB_STEP_SUMMARY: {e}")

    return has_changed, max_gw

def main():
    parser = argparse.ArgumentParser(description="FPLSaWaDiKa Live Data Sync Engine")
    parser.add_argument('--force', action='store_true', help="Force full re-sync for all GWs (bypass cache)")
    parser.add_argument('--repair-tier2-history', action='store_true', help="Recalculate Tier 2 historical GW chunks sequentially from cached picks files")
    parser.add_argument('--repair-gw', type=int, default=0, help="Recalculate/refresh a specific single GW (e.g. --repair-gw 14)")
    parser.add_argument('--league', type=str, default=None, help="Sync only a single league ID and merge with existing cache")
    args = parser.parse_args()

    sync_once(args)

if __name__ == '__main__':
    main()
