#!/usr/bin/env python3
"""Guards that keep sync_live_fpl.py from replacing good data with bad data.

Pure helpers (no network): season / gameweek holds, the FPL outage circuit breaker,
joined_gw tracking, and the per-league sync health file with its alert throttle.
"""

import copy
import json
import os
import re
import sqlite3
import threading
import time
from datetime import datetime, timezone

SYNC_HEALTH_REL_PATH = os.path.join("data", "sync_health.json")
LEAGUE_ERROR_ALERT_AFTER_SECONDS = 3 * 3600  # about 3 hourly rounds
ALERT_REPEAT_SECONDS = 24 * 3600
WAITING_FOR_SEASON = "waiting_for_season"  # expected after an early rollover, so it is never emailed


# ---------------------------------------------------------------------------
# Outage circuit breaker (audit Med #25)
# ---------------------------------------------------------------------------
class FplUnavailableError(RuntimeError):
    """Raised instead of calling FPL once the outage breaker is open or the time budget is spent."""


class FplCircuitBreaker:
    """Stop hammering FPL after several requests in a row failed all of their retries.

    begin_scope() lets the next league try again, where one more failure is enough to stop it.
    After max_trips in one run the breaker stays open and the rest of the run uses cached data.
    """

    def __init__(self, threshold=5, max_trips=3, budget_seconds=0.0):
        self.threshold = threshold
        self.max_trips = max_trips
        self.budget_seconds = budget_seconds
        self._lock = threading.Lock()
        self.reset()

    def reset(self):
        with self._lock:
            self._consecutive = 0
            self._open = False
            self._trips = 0
            self._started = time.monotonic()

    def begin_scope(self):
        with self._lock:
            if self._open and self._trips < self.max_trips:
                self._open = False
                self._consecutive = self.threshold - 1

    def record_success(self):
        with self._lock:
            self._consecutive = 0

    def record_failure(self):
        with self._lock:
            self._consecutive += 1
            if not self._open and self._consecutive >= self.threshold:
                self._open = True
                self._trips += 1

    def unavailable_reason(self):
        with self._lock:
            if self._open:
                return "FPL API outage: too many requests in a row failed"
            if self.budget_seconds > 0 and time.monotonic() - self._started > self.budget_seconds:
                return f"sync time budget of {int(self.budget_seconds)}s is used up"
        return ""

    def raise_if_unavailable(self):
        reason = self.unavailable_reason()
        if reason:
            raise FplUnavailableError(reason)


# ---------------------------------------------------------------------------
# Saved FPL answers for gameweeks that can no longer change (audit Med #16)
# ---------------------------------------------------------------------------
class SettledResponseCache:
    """Keep the per-gameweek answers of settled gameweeks in one SQLite file.

    A new league needs one request per team and gameweek. When FPL goes down or the time budget
    ends halfway, the next round reads these answers instead of starting over.
    """

    _URL = re.compile(r"/api/(?:entry/\d+/event/(\d+)/picks|event/(\d+)/live)/$")

    def __init__(self):
        self._lock = threading.Lock()
        self._db = None
        self._season = ""
        self._settled = frozenset()

    def open(self, path, season, settled_gws):
        with self._lock:
            if self._db is not None:
                self._db.close()
                self._db = None
            self._season = season
            self._settled = frozenset(settled_gws)
            if path:
                self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
                self._db.execute("CREATE TABLE IF NOT EXISTS answers (season TEXT, url TEXT, body TEXT, PRIMARY KEY (season, url))")

    def _covers(self, url):
        match = self._URL.search(str(url)) if self._db is not None else None
        return bool(match) and int(match.group(1) or match.group(2)) in self._settled

    def get(self, url):
        if not self._covers(url):
            return None
        with self._lock:
            row = self._db.execute("SELECT body FROM answers WHERE season = ? AND url = ?", (self._season, url)).fetchone()
        return json.loads(row[0]) if row else None

    def put(self, url, data):
        if self._covers(url):
            body = json.dumps(data, separators=(",", ":"))
            with self._lock:
                self._db.execute("INSERT OR REPLACE INTO answers VALUES (?, ?, ?)", (self._season, url, body))


# ---------------------------------------------------------------------------
# Season / gameweek holds (audit High #5, Med #26)
# ---------------------------------------------------------------------------
def find_season_held_leagues(leagues_config, current_season, active_lids):
    """Active leagues whose configured season is not the one FPL is serving.

    FPL hands out new league IDs every season, so the old ID now belongs to strangers.
    """
    held = {}
    for lid in active_lids:
        cfg_season = str((leagues_config.get(lid) or {}).get("season") or "").strip()
        if cfg_season and cfg_season != current_season:
            held[lid] = cfg_season
    return held


def evaluate_sync_hold(cached_data, current_season, max_gw, held_leagues):
    """Return (code, message) when the whole run must leave existing data untouched, else None."""
    cached = cached_data or {}
    cached_season = str(cached.get("season") or "").strip()
    if cached_season and cached_season != current_season:
        if held_leagues and cached_season > current_season:
            return (
                WAITING_FOR_SEASON,
                f"Saved data is already prepared for {cached_season}; waiting for FPL to leave {current_season}.",
            )
        if held_leagues:
            return (
                "season_rollover",
                f"FPL is now on {current_season} but the saved data and {len(held_leagues)} league(s) are still "
                f"{cached_season}. Run rollover_season.py with the new league IDs first.",
            )
        return None
    cached_max = int(cached.get("max_gw") or 0)
    if cached_season and max_gw < cached_max:
        return (
            "gw_regression",
            f"FPL reported GW {max_gw} as current but GW {cached_max} is already saved for {current_season}.",
        )
    return None


# ---------------------------------------------------------------------------
# joined_gw (audit Med #3)
# ---------------------------------------------------------------------------
def _parse_iso_epoch(raw):
    try:
        dt = datetime.fromisoformat(str(raw or "").strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def first_gw_after(raw_time, events_deadlines):
    """First gameweek whose deadline is still ahead at raw_time (None when it cannot be worked out)."""
    joined = _parse_iso_epoch(raw_time)
    if joined is None:
        return None
    upcoming = [
        int(ev["id"]) for ev in (events_deadlines or [])
        if ev.get("id") and int(ev.get("deadline_epoch") or 0) > joined
    ]
    return min(upcoming) if upcoming else None


def update_joined_teams(
    cached_league,
    standings_eids,
    new_entries,
    league_created,
    events_deadlines,
    max_gw,
    max_gw_finished,
):
    """Track teams that joined a league after it started.

    Returns {entry_id: {"joined_gw": n, "not_counted": [[from_gw, to_gw], ...]}}. Gameweeks in
    not_counted are backfilled for statistics only and must never change a prize. A team that
    left and came back keeps the gameweeks it really played.
    """
    cached_league = cached_league or {}
    joined = copy.deepcopy(cached_league.get("joined_teams") or {})
    roster = {int(t["entry_id"]) for t in (cached_league.get("teams") or []) if t.get("entry_id")}
    if not roster:
        return joined

    join_times = {
        int(ne["entry"]): ne.get("joined_time")
        for ne in (new_entries or [])
        if isinstance(ne, dict) and ne.get("entry")
    }
    last_played = {}
    for key, meta in (cached_league.get("departed_teams") or {}).items():
        if isinstance(meta, dict):
            last_played[int(meta.get("entry_id") or key)] = int(meta.get("last_gw") or 0)
    for gw_key, gw_obj in (cached_league.get("gameweeks") or {}).items():
        for row in (gw_obj or {}).get("results") or []:
            if isinstance(row, dict) and row.get("entry_id"):
                eid = int(row["entry_id"])
                last_played[eid] = max(last_played.get(eid, 0), int(gw_key))

    founding_gw = first_gw_after(league_created, events_deadlines) or 1
    for eid in sorted((set(standings_eids) | set(join_times)) - roster):
        key = str(eid)
        start = last_played.get(eid, 0) + 1
        previous = joined.get(key)
        joined_gw = first_gw_after(join_times.get(eid), events_deadlines)
        if joined_gw is None:
            if previous and int(previous.get("joined_gw") or 0) >= start:
                continue  # already recorded while the team was waiting in FPL's new-entries list
            joined_gw = max_gw + 1 if max_gw_finished else max_gw
        ranges = [r for r in (previous or {}).get("not_counted") or [] if r[0] < start]
        if joined_gw > start and not (start == 1 and joined_gw <= founding_gw):
            ranges.append([start, joined_gw - 1])
        # Keep waiting teams on record even without a gap: FPL drops joined_time once they enter the table
        if ranges or eid in join_times:
            joined[key] = {"joined_gw": joined_gw, "not_counted": ranges}
        else:
            joined.pop(key, None)
    return joined


# ---------------------------------------------------------------------------
# Sync health + alerts (audit Med #24, High #5)
# ---------------------------------------------------------------------------
def load_sync_health(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            health = json.load(f)
    except (OSError, ValueError):
        return {}
    return health if isinstance(health, dict) else {}


def _advance_problem(previous, code, message, now, alert_after_seconds):
    """Carry one ongoing problem forward. Returns (problem, alert_due)."""
    same = isinstance(previous, dict) and previous.get("code") == code
    problem = {
        "code": code,
        "message": message if not same else previous.get("message", message),
        "since": previous["since"] if same else now,
        "alerted_at": previous.get("alerted_at", 0) if same else 0,
    }
    due = now - problem["since"] >= alert_after_seconds and now - problem["alerted_at"] >= ALERT_REPEAT_SECONDS
    if due:
        problem["alerted_at"] = now
    return problem, due


def update_sync_health(health, now, hold=None, league_problems=None, ok_lids=(), last_ok=None, known_lids=None):
    """Return (new_health, alert_lines).

    hold: (code, message) that stopped the whole run, or None.
    league_problems: {lid: (code, message)} for leagues kept on old data in this run.
    The result only changes when a problem starts, ends or is alerted, so healthy runs add no commits.
    """
    now = int(now)
    health = health or {}
    alerts = []
    hold_out = None
    if hold:
        hold_out, due = _advance_problem(health.get("hold"), hold[0], hold[1], now, 0)
        if due and hold[0] != WAITING_FOR_SEASON:
            alerts.append(f"All leagues kept on saved data: {hold[1]}")

    leagues = {
        lid: meta for lid, meta in (health.get("leagues") or {}).items()
        if known_lids is None or lid in known_lids
    }
    if not hold:
        for lid in ok_lids:
            leagues.pop(lid, None)
        for lid, (code, message) in (league_problems or {}).items():
            previous = leagues.get(lid)
            after = 0 if code == "season_mismatch" else LEAGUE_ERROR_ALERT_AFTER_SECONDS
            problem, due = _advance_problem(previous, code, message, now, after)
            problem["last_ok"] = previous.get("last_ok") if previous else last_ok
            leagues[lid] = problem
            if due:
                alerts.append(f"League {lid}: {problem['message']} (last good sync: {problem['last_ok'] or 'unknown'})")
    return {"hold": hold_out, "leagues": leagues}, alerts


def write_alert_file(path, lines):
    """Append alert lines for the workflow's email step; does nothing when no path is configured."""
    if not path or not lines:
        return
    with open(path, "a", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
