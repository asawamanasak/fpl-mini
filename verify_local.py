#!/usr/bin/env python3
"""
FPLSaWaDiKa - Local System Health & Verification Suite
Usage:
    python3 verify_local.py

Checks:
  1. Data Integrity: multi_fpl_data.json & leagues_config.json
  2. Backend Engine: sync_live_fpl.py runs cleanly
  3. Presentation Generator: update_preview.py generates all HTML files
  4. HTML Files: All 6 entry points exist and non-empty
  5. Front-End Health: Headless browser check for 0 JS console errors
  6. Git Working Tree Status
"""

import argparse
import os
import shutil
import sys
import json
import subprocess
import threading
import time
import functools
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

def print_header(title):
    print("\n" + "=" * 60)
    print(f"🔍 {title}")
    print("=" * 60)

def main():
    parser = argparse.ArgumentParser(description="FPLSaWaDiKa Local System Verification Suite")
    parser.add_argument('--check-only', action='store_true', help="Run syntax, asset, and headless browser checks without running sync or build")
    args = parser.parse_args()

    base_dir = os.path.dirname(os.path.abspath(__file__))
    all_passed = True

    print_header("FPLSaWaDiKa: Local System Verification Suite")

    # 1. Config & Data JSON Validation
    print("Step 1: Validating JSON Data Integrity...")
    cfg_path = os.path.join(base_dir, 'config', 'leagues_config.json')
    site_cfg_path = os.path.join(base_dir, 'config', 'site_config.json')
    data_path = os.path.join(base_dir, 'multi_fpl_data.json')

    try:
        with open(cfg_path, 'r', encoding='utf-8') as f:
            cfg = json.load(f)
        with open(site_cfg_path, 'r', encoding='utf-8') as f:
            site_cfg = json.load(f)
        with open(data_path, 'r', encoding='utf-8') as f:
            data = json.load(f)

        leagues = data.get("leagues", {})
        showcase_cnt = sum(1 for v in cfg.values() if isinstance(v, dict) and v.get("visibility", "showcase") == "showcase")
        print(f"  ✅ Config loaded: {len(cfg)} configured leagues ({', '.join(cfg.keys())})")
        print(f"  ✅ Site config loaded: brand={site_cfg.get('brand_name')}, showcase_leagues={showcase_cnt}")
        print(f"  ✅ Data JSON loaded: {len(leagues)} leagues cached, max_gw={data.get('max_gw')}")
    except Exception as e:
        print(f"  ❌ JSON validation failed: {e}")
        all_passed = False

    # 1b. JavaScript & CLI Syntax Checks
    print("\nStep 1b: Running Node & Python Syntax Checks...")
    for js_rel in [
        'assets/dashboard-app.js',
        'assets/chunk-about.js',
        'assets/chunk-minigames-views.js',
        'assets/chunk-excel.js',
        'assets/chunk-radar.js',
        'assets/minigame-runtime.js',
        'assets/minigame-admin.js',
        'assets/qrcode.min.js',
        'sw.js',
        'workers/fpl-live-worker.js',
        'workers/minigame-api.js',
        'workers/minigame-engine.js',
        'workers/admin-dashboard.js',
        'workers/admin-styles.js',
    ]:
        js_abs = os.path.join(base_dir, js_rel)
        res_js = subprocess.run(['node', '--check', js_abs], capture_output=True, text=True)
        if res_js.returncode == 0:
            print(f"  ✅ node --check {js_rel}")
        else:
            print(f"  ❌ node --check failed for {js_rel}: {res_js.stderr}")
            all_passed = False
    admin_check_script = (
        "import { renderDashboardHtml, renderLoginHtml } from './workers/admin-dashboard.js';"
        "const nonce = 'verify-nonce-123';"
        "const pages = ["
        "  ['dashboard', renderDashboardHtml({}, {}, {}, {}, nonce)],"
        "  ['login', renderLoginHtml('', nonce)]"
        "];"
        "for (const [name, html] of pages) {"
        "  if (html.includes('cdn.tailwindcss.com')) throw new Error(name + ': cdn.tailwindcss.com still present');"
        "  if (!html.includes('<link rel=\"stylesheet\" href=\"/admin/styles.css?v=')) throw new Error(name + ': missing compiled /admin/styles.css link');"
        "  if (/\\son(?:click|change|input|submit|keydown)=/i.test(html)) throw new Error(name + ': inline event handler found');"
        "  if (/\\/^d\\+\\$\\/\\.test|\\/^d\\{4\\}/.test(html)) throw new Error(name + ': stripped regex backslash found');"
        "  const scripts = [...html.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script>/gi)];"
        "  if (!scripts.length) throw new Error(name + ': no scripts rendered');"
        "  for (const m of scripts) {"
        "    if (!m[1].includes('nonce=\"' + nonce + '\"')) throw new Error(name + ': script missing CSP nonce');"
        "    if (m[2].trim()) new Function(m[2]);"
        "  }"
        "}"
        "console.log('Admin rendered JS/CSP OK (' + pages.length + ' pages)');"
    )
    res_admin = subprocess.run(['node', '--input-type=module', '-e', admin_check_script], cwd=base_dir, capture_output=True, text=True)
    if res_admin.returncode == 0:
        print(f"  ✅ {res_admin.stdout.strip()}")
    else:
        print(f"  ❌ Admin rendered JS/CSP guard failed: {res_admin.stderr.strip() or res_admin.stdout.strip()}")
        all_passed = False
    for py_rel in [
        'onboard_league.py',
        'sync_live_fpl.py',
        'update_preview.py',
        'rollover_season.py',
        'parse_bramann_games.py',
        'verify_live_accuracy.py',
        'audit_tier1_suite.py',
    ]:
        res_cli = subprocess.run([sys.executable, '-m', 'py_compile', os.path.join(base_dir, py_rel)], capture_output=True, text=True)
        if res_cli.returncode == 0:
            print(f"  ✅ py_compile {py_rel}")
        else:
            print(f"  ❌ py_compile {py_rel} failed: {res_cli.stderr}")
            all_passed = False

    if not args.check_only:
        # 2. Test Backend Sync Engine
        print("\nStep 2: Testing Backend Sync Engine (sync_live_fpl.py)...")
        t0 = time.time()
        res_sync = subprocess.run([sys.executable, os.path.join(base_dir, 'sync_live_fpl.py')], capture_output=True, text=True)
        t_sync = time.time() - t0
        if res_sync.returncode == 0:
            print(f"  ✅ sync_live_fpl.py executed successfully in {t_sync:.2f}s")
        else:
            print(f"  ❌ sync_live_fpl.py failed with code {res_sync.returncode}:")
            print(res_sync.stderr)
            all_passed = False

        # 3. Test HTML Presentation Generator
        print("\nStep 3: Testing Presentation Generator (update_preview.py)...")
        t0 = time.time()
        res_gen = subprocess.run([sys.executable, os.path.join(base_dir, 'update_preview.py')], capture_output=True, text=True)
        t_gen = time.time() - t0
        if res_gen.returncode == 0:
            print(f"  ✅ update_preview.py executed successfully in {t_gen:.2f}s")
        else:
            print(f"  ❌ update_preview.py failed with code {res_gen.returncode}:")
            print(res_gen.stderr)
            all_passed = False
    else:
        print("\nStep 2 & 3 skipped (--check-only mode).")

    # 4. Check All HTML Files, Landing Markers & SEO Assets
    print("\nStep 4: Checking Generated HTML Entry Points, Landing Content & SEO Assets...")
    configured_league_pages = [f"{lid}/index.html" for lid in cfg.keys()]
    required_files = [
        'index.html',
        'preview.html',
        '404.html',
        'pay/index.html',
        *configured_league_pages
    ]
    for rf in required_files:
        fpath = os.path.join(base_dir, rf)
        min_bytes = 3000 if rf in ('index.html', '404.html', 'pay/index.html') else 10000
        if os.path.exists(fpath) and os.path.getsize(fpath) > min_bytes:
            print(f"  ✅ {rf} exists ({os.path.getsize(fpath):,} bytes)")
        else:
            print(f"  ❌ {rf} missing or too small!")
            all_passed = False

    # Landing Page semantic & commercial markers
    with open(os.path.join(base_dir, 'index.html'), 'r', encoding='utf-8') as f:
        landing_html = f.read()
    for marker in ['order-form', 'pricing', 'line.me', 'support@fplsawadika.com', 'preview.html', '500', '900']:
        if marker not in landing_html:
            print(f"  ❌ index.html missing expected Landing Page marker: {marker}")
            all_passed = False
    print("  ✅ index.html verified as Product Landing Page (pricing, order form, LINE & Email CTA, preview link)")

    # Sitemap privacy check: private leagues and /pay/ must NOT appear in sitemap.xml
    with open(os.path.join(base_dir, 'sitemap.xml'), 'r', encoding='utf-8') as f:
        sitemap_xml = f.read()
    if '/pay/' in sitemap_xml:
        print("  ❌ Checkout page /pay/ leaked into sitemap.xml!")
        all_passed = False
    for lid, lmeta in cfg.items():
        if lmeta.get('visibility', 'showcase') == 'private' and f"/{lid}/" in sitemap_xml:
            print(f"  ❌ Private league {lid} leaked into sitemap.xml!")
            all_passed = False
    print("  ✅ sitemap.xml exposes showcase URLs only")

    seo_files = ['robots.txt', 'sitemap.xml']
    for sf in seo_files:
        fpath = os.path.join(base_dir, sf)
        if os.path.exists(fpath) and os.path.getsize(fpath) > 50:
            print(f"  ✅ SEO Asset {sf} exists ({os.path.getsize(fpath):,} bytes)")
        else:
            print(f"  ❌ SEO Asset {sf} missing or invalid!")
            all_passed = False

    # 5. Front-End Headless Browser Check (over local HTTP server to avoid file:// CORS noise)
    print("\nStep 5: Testing Front-End JavaScript Runtime (Headless Chrome)...")
    chrome_candidates = [
        os.environ.get('CHROME_BIN', ''),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        shutil.which('google-chrome') or '',
        shutil.which('chromium') or '',
        shutil.which('chromium-browser') or '',
    ]
    chrome_bin = next((c for c in chrome_candidates if c and os.path.exists(c)), None)
    if chrome_bin:
        class QuietHandler(SimpleHTTPRequestHandler):
            def log_message(self, format, *args):
                pass
        handler = functools.partial(QuietHandler, directory=base_dir)
        httpd = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        port = httpd.server_address[1]
        srv_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        srv_thread.start()
        pages_to_test = ['index.html', '404.html', 'pay/index.html', 'preview.html', *configured_league_pages]
        try:
            for p in pages_to_test:
                target_url = f"http://127.0.0.1:{port}/{p}"
                try:
                    out = subprocess.run([
                        chrome_bin, '--headless=new', '--disable-gpu', '--dump-dom',
                        '--virtual-time-budget=2000', '--enable-logging=stderr', '--v=1',
                        target_url
                    ], capture_output=True, text=True, timeout=15)
                except subprocess.TimeoutExpired:
                    print(f"    ❌ Chrome headless check timed out for {p}!")
                    all_passed = False
                    continue
                errs = [line for line in out.stderr.split('\n') if any(k in line for k in ['Uncaught', 'SyntaxError', 'ReferenceError', 'TypeError'])]
                if not errs:
                    print(f"  ✅ {p}: 0 JavaScript runtime errors")
                else:
                    print(f"  ❌ {p}: {len(errs)} JS errors found: {errs}")
                    all_passed = False
        finally:
            httpd.shutdown()
            httpd.server_close()
    else:
        print("  ℹ️ Chrome binary not found, skipping headless browser test.")

    # 6. Git Status Summary
    print("\nStep 6: Local Git Status Check...")
    git_stat = subprocess.run(['git', 'status', '-s'], capture_output=True, text=True)
    if git_stat.stdout.strip():
        print("  📌 Local files modified/uncommitted:")
        for line in git_stat.stdout.strip().split('\n'):
            print(f"     {line}")
    else:
        print("  ✅ Git working tree is completely clean.")

    # Final Verdict
    print("\n" + "=" * 60)
    if all_passed:
        print("🎉 ALL LOCAL VERIFICATION CHECKS PASSED (100% HEALTHY)!")
        print("   The local project is verified, stable, and ready.")
        print("   You can review locally or manually push whenever you wish.")
    else:
        print("⚠️ SOME CHECKS FAILED. Please review the errors above.")
    print("=" * 60 + "\n")
    sys.exit(0 if all_passed else 1)

if __name__ == '__main__':
    main()
