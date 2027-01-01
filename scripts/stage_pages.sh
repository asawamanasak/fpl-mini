#!/usr/bin/env bash
# Shared GitHub Pages staging & security guard script (used by deploy_pages and fpl_auto_sync)
set -euo pipefail

rm -rf _site
mkdir -p _site

for f in .nojekyll CNAME favicon.ico robots.txt sitemap.xml site.webmanifest sw.js index.html preview.html 404.html; do
  if [ -f "$f" ]; then
    cp "$f" _site/
  fi
done

for d in assets data docs images pay; do
  if [ -d "$d" ]; then
    cp -R "$d" _site/
  fi
done

for d in [0-9]*/; do
  d_clean="${d%/}"
  if [ -d "$d_clean" ]; then
    cp -R "$d_clean" _site/
  fi
done

find _site -name '*.bak' -type f -delete
rm -f _site/data/admin_summary.json _site/data/sync_health.json

python3 - <<'PY'
import pathlib
for p in pathlib.Path('_site').rglob('*.html'):
    txt = p.read_text(encoding='utf-8')
    cleaned = txt.replace(' http://127.0.0.1:8787 http://localhost:8787', '')
    if cleaned != txt:
        p.write_text(cleaned, encoding='utf-8')
PY

if grep -R -i "Content-Security-Policy" _site --include='*.html' | grep -qE "127\.0\.0\.1:8787|localhost:8787"; then
  echo "Error: Localhost staging URL leaked into production _site CSP!" >&2
  exit 1
fi

test -f _site/index.html

if [ -e _site/workers ] || [ -e _site/config ] || [ -e _site/tests ] || [ -e _site/scripts ] || [ -e _site/data/admin_summary.json ]; then
  echo "Error: Private files leaked into _site!" >&2
  exit 1
fi

# Customer leagues are served by the Worker and must never be on GitHub Pages (audit A8)
python3 private_guard.py --site _site

echo "Staged public _site artifact cleanly (0 private/localhost leaks)."
