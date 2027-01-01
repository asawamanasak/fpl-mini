#!/usr/bin/env python3
"""Sync, build and publish one customer league without leaving a trace in this public repo (audit A8).

Runs in .github/workflows/private_leagues.yml. The workflow only knows a random job ID. This script
signs in to the Worker with the job's GitHub OIDC token, gets the settings, works in a folder outside
the checkout and uploads the result to the Worker's private storage.

Actions logs are public too: never print a league ID, name, setting or link here. Details of a failure
go to the Worker, which shows them in the admin page.
"""

import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import onboard_league

REPO_DIR = os.path.dirname(os.path.abspath(__file__))
AUDIENCE = "fplsawadika-private-leagues"
USER_AGENT = "FPLSaWaDiKa-PrivateJob/1.0"
SYNC_BUDGET_SECONDS = 1500
STATE_PART_BYTES = 20 * 1024 * 1024
HEARTBEAT_SECONDS = 6 * 3600
# Left out of the private workspace: other leagues' pages and data, and everything unrelated to a build
SKIP_TOP_LEVEL = {"data", "docs", "tests", "scratch", ".github", "multi_fpl_data.json"}
# Internal files that no page reads
SKIP_UPLOAD = {"data/admin_summary.json", "data/sync_health.json"}


def log(text):
    """The only way to write to the public log. Everything else printed during a job is dropped."""
    print(text, file=sys.__stdout__, flush=True)


class JobError(Exception):
    """A failure to report. retry=True means the next round continues from the saved progress."""

    def __init__(self, code, detail="", retry=False):
        super().__init__(code)
        self.code, self.detail, self.retry = code, detail, retry


class WorkerClient:
    def __init__(self, base_url, job_id):
        self.base_url = base_url.rstrip("/")
        self.job_id = job_id
        self._token, self._token_at = "", 0.0

    def _bearer(self):
        # GitHub's token is only valid for a few minutes
        if time.monotonic() - self._token_at > 120 or not self._token:
            url = f"{os.environ['ACTIONS_ID_TOKEN_REQUEST_URL']}&audience={AUDIENCE}"
            req = urllib.request.Request(url, headers={
                "Authorization": f"bearer {os.environ['ACTIONS_ID_TOKEN_REQUEST_TOKEN']}", "User-Agent": USER_AGENT,
            })
            with urllib.request.urlopen(req, timeout=20) as resp:
                self._token = json.load(resp)["value"]
            self._token_at = time.monotonic()
        return self._token

    def call(self, method, action, body=None, **query):
        data = json.dumps(body).encode("utf-8") if isinstance(body, dict) else body
        url = f"{self.base_url}/api/private-jobs/{action}?" + urllib.parse.urlencode({"job": self.job_id, **query})
        for attempt in range(1, 5):
            try:
                req = urllib.request.Request(url, data=data, method=method, headers={
                    "Authorization": f"Bearer {self._bearer()}", "User-Agent": USER_AGENT,
                    "Content-Type": "application/json" if isinstance(body, dict) else "application/octet-stream",
                })
                with urllib.request.urlopen(req, timeout=60) as resp:
                    return resp.read()
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", "replace")[:300]
                if (exc.code < 500 and exc.code != 429) or attempt == 4:
                    raise JobError("worker_refused", f"{action}: HTTP {exc.code} {detail}") from None
            except (urllib.error.URLError, OSError) as exc:
                if attempt == 4:
                    raise JobError("worker_unreachable", f"{action}: {exc}") from None
            time.sleep(attempt * 3)

    def post(self, action, body=None):
        return json.loads(self.call("POST", action, body or {}))


def make_workspace(work_dir):
    """Copy the scripts and build sources. The scripts use their own folder as the data folder."""
    listed = subprocess.run(
        ["git", "ls-files", "-co", "--exclude-standard"], cwd=REPO_DIR, capture_output=True, text=True, check=True
    ).stdout.splitlines()
    for rel in listed:
        top = rel.split("/")[0]
        source = os.path.join(REPO_DIR, rel)
        if top in SKIP_TOP_LEVEL or top.isdigit() or rel == "config/leagues_config.json" or not os.path.isfile(source):
            continue
        target = os.path.join(work_dir, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copyfile(source, target)
    os.symlink(os.path.join(REPO_DIR, "node_modules"), os.path.join(work_dir, "node_modules"))
    os.makedirs(os.path.join(work_dir, "data", "leagues"), exist_ok=True)


def public_fleet():
    """League and team totals shown in every footer, from the public showcase leagues."""
    with open(os.path.join(REPO_DIR, "config", "leagues_config.json"), "r", encoding="utf-8") as f:
        config = json.load(f)
    with open(os.path.join(REPO_DIR, "multi_fpl_data.json"), "r", encoding="utf-8") as f:
        leagues = json.load(f).get("leagues") or {}
    active = [lid for lid, cfg in config.items() if str(cfg.get("status", "active")).lower() not in ("paused", "archived")]
    teams = {t["entry_id"] for lid in active for t in (leagues.get(lid) or {}).get("teams") or [] if t.get("entry_id")}
    return {"leagues": len(active), "teams": len(teams)}


def write_json(path, payload):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)


def run_script(work_dir, args, **extra_env):
    """Run a build script with its output kept out of the public log. Returns (exit code, last lines)."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GITHUB_", "ACTIONS_", "SYNC_"))}
    env.update(extra_env)
    res = subprocess.run([sys.executable, *args], cwd=work_dir, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    return res.returncode, res.stdout[-1500:]


# ---------------------------------------------------------------------------------------------
# Progress saved between rounds
# ---------------------------------------------------------------------------------------------

def restore_state(worker, job, work_dir, state_tag):
    parts = int(job.get("state_parts") or 0)
    if not parts:
        return
    archive = os.path.join(work_dir, "state.tgz")
    with open(archive, "wb") as f:
        for part in range(parts):
            f.write(worker.call("GET", "state", part=part))
    try:
        with tarfile.open(archive, "r:gz") as tar:
            tag = tar.extractfile("state_tag").read().decode("utf-8")
            if tag == state_tag:  # a new season or plan size starts from zero
                tar.extractall(work_dir, filter="data")
    except (tarfile.TarError, KeyError, OSError, EOFError):
        log("Saved progress could not be read; starting over.")
    finally:
        os.remove(archive)


def save_state(worker, work_dir, state_tag, with_cache):
    with open(os.path.join(work_dir, "state_tag"), "w", encoding="utf-8") as f:
        f.write(state_tag)
    archive = os.path.join(work_dir, "state.tgz")
    with tarfile.open(archive, "w:gz") as tar:
        for name in ["state_tag", "multi_fpl_data.json", "data"] + (["fpl_answers.sqlite"] if with_cache else []):
            path = os.path.join(work_dir, name)
            if os.path.exists(path):
                tar.add(path, arcname=name)
    size = os.path.getsize(archive)
    parts = -(-size // STATE_PART_BYTES)
    with open(archive, "rb") as f:
        for part in range(parts):
            query = {"parts": parts} if part == parts - 1 else {}
            worker.call("PUT", "state", f.read(STATE_PART_BYTES), part=part, **query)
    os.remove(archive)


# ---------------------------------------------------------------------------------------------
# Sync, build, publish
# ---------------------------------------------------------------------------------------------

def fetch_fpl_season():
    """(season, gameweeks FPL has finished checking)."""
    from sync_live_fpl import derive_season_from_events, fetch
    try:
        events = fetch("https://fantasy.premierleague.com/api/bootstrap-static/")["events"]
    except Exception as exc:
        raise JobError("fpl_unavailable", f"bootstrap-static: {exc}", retry=True) from None
    return derive_season_from_events(events), {e["id"] for e in events if e.get("finished") and e.get("data_checked")}


def sync_league(work_dir, lid, settled_gws, started):
    """Sync until the league is complete, progress stops or the time budget is used up. Returns the problem left, if any."""
    status_path = os.path.join(work_dir, "sync_status")
    cache_path = os.path.join(work_dir, "fpl_answers.sqlite")
    previous = None
    while True:
        left = SYNC_BUDGET_SECONDS - (time.monotonic() - started)
        if left < 60:
            return previous or ("incomplete", "time budget used up")
        if os.path.exists(status_path):
            os.remove(status_path)
        code, tail = run_script(
            work_dir, ["sync_live_fpl.py", "--league", lid],
            FPL_SYNC_BUDGET_SECONDS=str(int(left)), FPL_RESPONSE_CACHE=cache_path, SYNC_STATUS_FILE=status_path,
        )
        if code:
            raise JobError("sync_failed", tail)
        if os.path.exists(status_path):
            with open(status_path, "r", encoding="utf-8") as f:
                if f.read().strip() == "hold":
                    raise JobError("season_hold", "FPL moved to a new season or an earlier gameweek. Saved data was kept.")
        problem = onboard_league.league_data_problem(work_dir, lid, settled_gws)
        if problem is None or problem == previous:
            return problem
        previous = problem


def content_digest(work_dir, entry):
    """Changes only when customers would see something new, or every six hours."""
    with open(os.path.join(work_dir, "multi_fpl_data.json"), "r", encoding="utf-8") as f:
        data = json.load(f)
    digest = hashlib.sha256(json.dumps([
        entry, data.get("leagues"), data.get("max_gw"), data.get("next_deadline"), int(time.time() // HEARTBEAT_SECONDS),
    ], sort_keys=True, ensure_ascii=False).encode("utf-8"))
    for folder in ("", "src", "assets"):
        for name in sorted(os.listdir(os.path.join(REPO_DIR, folder))):
            if name.endswith((".py", ".css")) or (folder == "src" and name.endswith(".js")):
                with open(os.path.join(REPO_DIR, folder, name), "rb") as f:
                    digest.update(f.read())
    return digest.hexdigest()


def build_pages(work_dir, lid, entry, build_id):
    code, tail = run_script(work_dir, ["update_preview.py"], PRIVATE_BUILD_ID=build_id)
    if code:
        raise JobError("build_failed", tail)
    try:
        onboard_league.verify_built_league(work_dir, lid, entry)
    except RuntimeError as exc:
        raise JobError("check_failed", str(exc)) from None


def collect_files(work_dir, lid):
    """{served path: file}. Anything that belongs to another league is a reason to stop."""
    files = {"index.html": os.path.join(work_dir, lid, "index.html")}
    for folder in ("assets", "data"):
        for root, _dirs, names in os.walk(os.path.join(work_dir, folder)):
            for name in names:
                path = os.path.join(root, name)
                rel = os.path.relpath(path, work_dir).replace(os.sep, "/")
                if rel in SKIP_UPLOAD or not rel.endswith((".js", ".css", ".json")) or rel.endswith("-input.css"):
                    continue
                owner = re.match(r"data/leagues/(\d+)", rel)
                if owner and owner.group(1) != lid:
                    raise JobError("other_league_found", "files of another league were in the workspace")
                files[rel] = path
    return files


def upload(worker, files):
    def send(item):
        rel, path = item
        with open(path, "rb") as f:
            body = f.read()
        sha = hashlib.sha256(body).hexdigest()
        if json.loads(worker.call("PUT", "file", body, path=rel))["sha256"] != sha:
            raise JobError("upload_damaged", rel, retry=True)
        return {"path": rel, "sha256": sha}

    with ThreadPoolExecutor(max_workers=6) as pool:
        return list(pool.map(send, sorted(files.items())))


def wait_until_reachable(url, build_id):
    """Open the real customer link from outside, as a customer would."""
    for attempt in range(12):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT}), timeout=15) as resp:
                if resp.status == 200 and resp.headers.get("X-Private-Build") == build_id:
                    return True
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(float(os.environ.get("PRIVATE_JOB_PROBE_WAIT") or 5))
    return False


def run_job(worker, job, work_dir):
    started = time.monotonic()
    lid, params = str(job["league_id"]), job["params"]
    season, settled_gws = fetch_fpl_season()
    saved_entry = job.get("entry") or {}
    entry_season = saved_entry.get("season") or season
    state_tag = f"{entry_season}:tier{params.get('tier')}"
    try:
        meta = onboard_league.fetch_fpl_league_meta(lid)
    except urllib.error.HTTPError as exc:
        raise JobError("league_not_found" if exc.code == 404 else "fpl_unavailable", f"HTTP {exc.code}", retry=exc.code != 404) from None
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise JobError("fpl_unavailable", str(exc), retry=True) from None
    if not meta["team_count"]:
        raise JobError("no_teams", "FPL returned no teams for this league")

    make_workspace(work_dir)
    restore_state(worker, job, work_dir, state_tag)
    entry = onboard_league.build_private_entry(params, lid, meta["name"], entry_season, job["created_at"])
    write_json(os.path.join(work_dir, "config", "leagues_config.json"), {lid: entry})
    write_json(os.path.join(work_dir, "config", "public_fleet.json"), public_fleet())

    problem = sync_league(work_dir, lid, settled_gws, started)
    if problem:
        # Money totals would be wrong with gameweeks missing, so keep the progress and open the page later (Med #16)
        code, detail = problem
        if code != "no_teams":
            save_state(worker, work_dir, state_tag, with_cache=True)
            raise JobError(code, detail, retry=True)
        raise JobError(code, detail)
    log("Sync complete.")

    digest = content_digest(work_dir, entry)
    if digest == job.get("content_digest"):
        done = worker.post("finish", {"unchanged": True})
        log("Nothing changed; the published page stays.")
    else:
        build_pages(work_dir, lid, entry, job["build_id"])
        save_state(worker, work_dir, state_tag, with_cache=False)
        files = upload(worker, collect_files(work_dir, lid))
        log(f"Uploaded {len(files)} files.")
        with open(os.path.join(work_dir, "multi_fpl_data.json"), "r", encoding="utf-8") as f:
            data = json.load(f)
        done = worker.post("finish", {
            "files": files, "entry": entry, "content_digest": digest,
            "teams_count": len(data["leagues"][lid]["teams"]), "current_gw": int(data["max_gw"]),
        })
        log("Published.")
    return done


def main():
    job_id = os.environ.get("PRIVATE_JOB_ID", "").strip()
    if not re.fullmatch(r"[a-f0-9]{32}", job_id):
        log("Error: invalid job ID")
        return 1
    worker = WorkerClient(os.environ.get("PRIVATE_JOB_API") or "https://api.fplsawadika.com", job_id)
    try:
        job = worker.post("claim")
    except JobError as exc:
        log(f"Could not start the job ({exc.code}).")
        return 1
    log(f"Job started (round {job['round']}).")
    with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP")) as work_dir, open(os.devnull, "w") as quiet:
        try:
            with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                done = run_job(worker, job, work_dir)
        except Exception as exc:
            error = exc if isinstance(exc, JobError) else JobError("job_crashed", f"{type(exc).__name__}: {exc}")
            try:
                result = worker.post("fail", {"code": error.code, "detail": error.detail, "retry": error.retry})
            except JobError:
                result = {}
            log(f"Stopped ({error.code}). Details are in the admin page.")
            return 0 if result.get("status") == "waiting" else 1
    reachable = wait_until_reachable(done["url"], done["build_id"])
    worker.post("confirm", {"reachable": reachable})
    log("Confirmed: the page opens." if reachable else "Published, but the page did not open from outside. Check the Worker route.")
    return 0 if reachable else 1


if __name__ == "__main__":
    sys.exit(main())
