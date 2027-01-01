"""Python loads this file by itself when tests/fixtures/fake_fpl is on PYTHONPATH (tests/verify_private_leagues.mjs).

Every FPL request of the private league job and the scripts it starts is answered by the fake FPL API,
described by the JSON file in FAKE_FPL_FILE. Requests to this computer pass through; anything else fails.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

if os.environ.get("FAKE_FPL_FILE"):
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
    from fake_fpl import FakeFpl

    with open(os.environ["FAKE_FPL_FILE"], "r", encoding="utf-8") as f:
        _spec = json.load(f)
    _fake = FakeFpl(current_gw=_spec["current_gw"])
    _fake.leagues = _spec["leagues"]
    _fake.broken = _spec.get("broken", {})
    _real_urlopen = urllib.request.urlopen

    def _urlopen(req, *args, **kwargs):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        host = urllib.parse.urlparse(url).hostname
        if host == "127.0.0.1":
            return _real_urlopen(req, *args, **kwargs)
        if host != "fantasy.premierleague.com":
            raise urllib.error.URLError(f"test: request to {host} blocked")
        with open(os.environ["FAKE_FPL_FILE"] + ".log", "a", encoding="utf-8") as log:
            log.write(url + "\n")
        return _fake.urlopen(req)

    urllib.request.urlopen = _urlopen
