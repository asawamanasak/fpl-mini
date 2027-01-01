"""A small fake FPL API, shared by the data guard tests and the private league tests."""

import io
import json
import re
import urllib.error
from datetime import datetime, timedelta, timezone

LID = "900001"
LID_B = "900002"


class FakeFpl:
    """Minimal FPL API. Team N scores N * 10 each gameweek through its captain-free squad of 15."""

    def __init__(self, season_start=2026, current_gw=3, teams=(1, 2, 3, 4)):
        self.season_start = season_start
        self.current_gw = current_gw  # None = FPL reports no current gameweek
        self.finished_through = current_gw or 0
        self.leagues = {LID: list(teams)}
        self.new_entries = {}
        self.broken = {}  # url fragment -> HTTP status
        self.requests = []

    def deadline(self, gw):
        return datetime(self.season_start, 8, 15, 10, 0, tzinfo=timezone.utc) + timedelta(days=7 * (gw - 1))

    def _events(self):
        return [{
            "id": gw, "name": f"Gameweek {gw}",
            "deadline_time": self.deadline(gw).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "deadline_time_epoch": int(self.deadline(gw).timestamp()),
            "is_current": gw == self.current_gw, "is_next": gw == (self.current_gw or 0) + 1,
            "finished": gw <= self.finished_through, "data_checked": gw <= self.finished_through,
        } for gw in range(1, 39)]

    def _respond(self, path):
        if path == "bootstrap-static/":
            return {
                "events": self._events(),
                "teams": [{"id": n, "name": f"Club {n}", "short_name": f"C{n}", "code": n} for n in range(1, 21)],
                "element_types": [
                    {"id": 1, "singular_name_short": "GKP"}, {"id": 2, "singular_name_short": "DEF"},
                    {"id": 3, "singular_name_short": "MID"}, {"id": 4, "singular_name_short": "FWD"},
                ],
                "elements": [{
                    "id": n, "web_name": f"P{n}", "team": (n % 20) + 1, "team_code": (n % 20) + 1,
                    "element_type": [1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 1, 2, 3, 4][(n - 1) % 15],
                    "now_cost": 50, "form": "1.0", "status": "a", "selected_by_percent": "1.0",
                } for n in range(1, 301)],
            }
        if path.startswith("fixtures/"):
            return []
        if re.match(r"event/\d+/live/", path):
            return {"elements": [
                {"id": n, "stats": {"total_points": (n - 1) // 15 + 1, "minutes": 90}, "explain": []}
                for n in range(1, 301)
            ]}
        m = re.match(r"leagues-classic/(\d+)/standings/", path)
        if m and m.group(1) in self.leagues:
            rows = [
                {"entry": e, "entry_name": f"Team {e}", "player_name": f"Manager {e}", "rank": i, "last_rank": i,
                 "total": 0, "event_total": 0}
                for i, e in enumerate(self.leagues[m.group(1)], 1)
            ]
            return {
                "league": {"id": int(m.group(1)), "name": f"League {m.group(1)}",
                           "created": (self.deadline(1) - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ")},
                "standings": {"results": rows, "has_next": False},
                "new_entries": {"results": self.new_entries.get(m.group(1), []), "has_next": False},
            }
        m = re.match(r"entry/(\d+)/event/(\d+)/picks/", path)
        if m:
            entry = int(m.group(1))
            first = (entry - 1) * 15 + 1
            return {
                "active_chip": None, "automatic_subs": [],
                "entry_history": {"event": int(m.group(2)), "points": entry * 12, "total_points": 0,
                                  "event_transfers": 0, "event_transfers_cost": 0, "overall_rank": entry,
                                  "points_on_bench": entry * 4, "bank": 0, "value": 1000},
                "picks": [{"element": first + i, "position": i + 1, "multiplier": (2 if i == 9 else 1 if i < 11 else 0),
                           "is_captain": i == 9, "is_vice_captain": i == 8} for i in range(15)],
            }
        if re.match(r"entry/\d+/history/", path):
            return {"current": [], "past": [], "chips": []}
        if re.match(r"entry/\d+/$", path):
            return {"leagues": {"classic": [], "h2h": [], "cup_matches": []}}
        return None

    def urlopen(self, req, timeout=None):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        path = url.split("/api/", 1)[-1]
        self.requests.append(path)
        for fragment, status in self.broken.items():
            if fragment in path:
                raise urllib.error.HTTPError(url, status, "broken", {}, io.BytesIO(b""))
        body = self._respond(path) if "fantasy.premierleague.com" in url else None
        if body is None:
            raise urllib.error.HTTPError(url, 404, "not found", {}, io.BytesIO(b""))
        return FakeResponse(json.dumps(body).encode("utf-8"))


class FakeResponse(io.BytesIO):
    status = 200
    headers = {}

    def __exit__(self, *exc):
        self.close()
