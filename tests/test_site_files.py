#!/usr/bin/env python3
"""The files that go public: staging, the service worker, and the workflows that publish them."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import check_site_files  # noqa: E402


def read(rel):
    with open(os.path.join(ROOT, rel), "r", encoding="utf-8") as f:
        return f.read()


class TestStagePages(unittest.TestCase):
    """Runs the real scripts/stage_pages.sh on a small copy of the site."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        for rel in ("scripts/stage_pages.sh", "scripts/check_site_files.py", "private_guard.py"):
            self.write(rel, read(rel))
        self.write("config/leagues_config.json", json.dumps({"111": {"visibility": "showcase"}, "222": {"visibility": "showcase"}}))
        for rel in check_site_files.REQUIRED:
            self.write(rel, '{"leagues": {}}' if rel == "data/radar.json" else "x")
        self.write("index.html", '<meta http-equiv="Content-Security-Policy" content="connect-src \'self\' http://127.0.0.1:8787 http://localhost:8787">')
        for lid in ("111", "222"):
            self.write(f"{lid}/index.html", "x")
            self.write(f"data/leagues/{lid}.json", "{}")
            self.write(f"data/leagues/{lid}/gw1_squads.json", "{}")
        for rel in ("data/admin_summary.json", "data/sync_health.json", "data/old.json.bak", "assets/.DS_Store", "workers/secret.js"):
            self.write(rel, "private")

    def write(self, rel, text):
        path = os.path.join(self.dir, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def stage(self):
        return subprocess.run(["bash", "scripts/stage_pages.sh"], cwd=self.dir, capture_output=True, text=True)

    def assert_stopped(self, text):
        res = self.stage()
        self.assertNotEqual(res.returncode, 0, "staging must stop")
        self.assertIn(text, res.stdout + res.stderr)

    def test_clean_site_is_staged_without_private_files(self):
        res = self.stage()
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        staged = {os.path.relpath(os.path.join(d, n), os.path.join(self.dir, "_site"))
                  for d, _, names in os.walk(os.path.join(self.dir, "_site")) for n in names}
        self.assertIn("222/index.html", staged)
        self.assertFalse([p for p in staged if "admin_summary" in p or "sync_health" in p or p.endswith((".bak", ".DS_Store")) or p.startswith(("workers", "config", "scripts"))])
        with open(os.path.join(self.dir, "_site", "index.html"), encoding="utf-8") as f:
            self.assertNotIn("8787", f.read())

    def test_retired_league_folder_stops_the_deploy(self):
        self.write("333/index.html", "x")
        self.assert_stopped("not public leagues")

    def test_missing_league_page_stops_the_deploy(self):
        shutil.rmtree(os.path.join(self.dir, "222"))
        self.assert_stopped("222/index.html: missing")

    def test_missing_shared_file_stops_the_deploy(self):
        os.remove(os.path.join(self.dir, "404.html"))
        self.assert_stopped("404.html: missing")

    def test_unlisted_file_stops_the_deploy(self):
        for rel in ("data/customers.csv", "docs/notes.md", "assets/.env", "data/leagues/111/gw1_backup.json"):
            with self.subTest(rel):
                self.write(rel, "x")
                self.assert_stopped(f"{rel}: not on the list")
                os.remove(os.path.join(self.dir, rel))

    def test_this_repo_passes(self):
        files = subprocess.run(["git", "ls-files", "--cached", "--others", "--exclude-standard"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split("\n")
        public = [f for f in files if re.match(r"(assets|data|docs|images|pay|\d+)/", f) or f in check_site_files.REQUIRED]
        public = [f for f in public if f not in check_site_files.NEVER and os.path.exists(os.path.join(ROOT, f))]
        self.assertEqual(check_site_files.site_problems(public, json.loads(read("config/leagues_config.json"))), [])


class TestServiceWorker(unittest.TestCase):
    def test_it_only_clears_old_caches_and_removes_itself(self):
        """The site no longer uses a service worker. This file frees browsers that still have an old one."""
        script = """
const fs = require('fs');
const calls = [], listeners = {};
const caches = { keys: async () => ['v1', 'v2'], delete: async (k) => { calls.push('delete ' + k); } };
const self = {
  addEventListener: (name, fn) => { listeners[name] = fn; },
  skipWaiting: () => calls.push('skipWaiting'),
  registration: { unregister: async () => calls.push('unregister') },
  clients: { matchAll: async () => [{ url: 'https://x/40700/', navigate: async (u) => { calls.push('reload ' + u); } }] },
};
new Function('self', 'caches', fs.readFileSync(process.argv[1], 'utf8'))(self, caches);
(async () => {
  listeners.install();
  let work; listeners.activate({ waitUntil: (p) => { work = p; } });
  await work;
  console.log(JSON.stringify({ calls, events: Object.keys(listeners) }));
})();
"""
        res = subprocess.run(["node", "-e", script, os.path.join(ROOT, "sw.js")], capture_output=True, text=True, check=True)
        out = json.loads(res.stdout)
        self.assertEqual(out["events"], ["install", "activate"], "a fetch handler would put pages behind a cache again")
        self.assertEqual(out["calls"], ["skipWaiting", "delete v1", "delete v2", "unregister", "reload https://x/40700/"])

    def test_no_page_registers_a_service_worker(self):
        for rel in ("index.html", "preview.html", "404.html", "pay/index.html", "40700/index.html", "assets/dashboard-app.js"):
            self.assertNotIn("serviceWorker.register", read(rel), rel)


class TestPublishingRules(unittest.TestCase):
    def test_preview_page_stays_out_of_search_results(self):
        self.assertIn('<meta name="robots" content="noindex', read("preview.html"))
        for rel in ("index.html", "40700/index.html"):
            self.assertIn('<meta name="robots" content="index, follow', read(rel), rel)

    def test_failed_deploy_emails_the_admin(self):
        text = read(".github/workflows/deploy_pages.yml")
        step = text[text.index("- name: Alert on Deploy Failure"):]
        self.assertIn("if: failure() || cancelled()", step)
        self.assertIn("scripts/send_alert_email.py", step)
        self.assertEqual(step.count("- name:"), 1, "it must be the last step, or later failures go unreported")

    def test_sync_runs_the_code_that_is_on_main_now(self):
        text = read(".github/workflows/fpl_auto_sync.yml")
        checkouts = re.findall(r"uses: actions/checkout@.*?\n(.*?)\n\n", text, re.S)
        self.assertTrue(checkouts)
        for block in checkouts:
            self.assertIn("ref: main", block)


class TestSecrets(unittest.TestCase):
    def test_local_secrets_are_not_in_the_repo(self):
        path = os.path.join(ROOT, "workers", ".dev.vars")
        if not os.path.exists(path):
            self.skipTest("workers/.dev.vars is not on this computer")
        if os.name == "posix":
            self.assertEqual(os.stat(path).st_mode & 0o077, 0, "other users of this computer can read it: chmod 600 workers/.dev.vars")
        for line in read("workers/.dev.vars").split("\n"):
            name, _, value = line.partition("=")
            value = value.strip().strip("\"'")
            if not re.search(r"KEY|SECRET|TOKEN", name) or name.startswith("#") or len(value) < 8:
                continue
            found = subprocess.run(["git", "grep", "-l", "-F", "-f", "-"], cwd=ROOT, input=value, capture_output=True, text=True).stdout.split()
            self.assertEqual(found, [], f"the value of {name.strip()} is in a file of this public repo")


if __name__ == "__main__":
    unittest.main()
