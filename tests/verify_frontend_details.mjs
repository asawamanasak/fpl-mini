// Small dashboard and landing details that are easy to lose: Excel in English, team counts in the rules, the skip link,
// full tie-break notes, the smaller landing images, a big league's first load, the self-hosted Excel library and the
// end of the seasonal theme. Chrome is offline, and the pages run in separate tabs at the same time.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CONFIG, MAX_GW, league, skip } from './fixtures/season_data.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };
const LEAGUES = Object.keys(CONFIG);
const BIG_LEAGUE = LEAGUES.find((lid) => CONFIG[lid].tier === 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const THAI = /[\u0e00-\u0e7f]/;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) return res.writeHead(404).end();
  let body = fs.readFileSync(file);
  // ?season=over serves the page as if the theme's last day had passed after the page was built
  if (url.searchParams.get('season') === 'over') body = body.toString().replace(/data-season-ends="[^"]+"/, 'data-season-ends="2020-01-06"');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }).end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fpl-details-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', ...OFFLINE_CHROME_ARGS, 'about:blank'], { stdio: 'ignore' });

async function debugPort() {
  for (let i = 0; i < 100; i++) {
    try { return fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { await sleep(100); }
  }
  throw new Error('Chrome did not start');
}

async function openTab(port, width, mobile = false) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const waiting = new Map(), requests = [], errors = [];
  let nextId = 0;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const [ok, fail] = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) fail(new Error(msg.error.message)); else ok(msg.result);
    } else if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    else if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
    else if (msg.method === 'Log.entryAdded' && msg.params.entry.source === 'security') errors.push(msg.params.entry.text);
  };
  const send = (method, params = {}) => new Promise((ok, fail) => { waiting.set(++nextId, [ok, fail]); ws.send(JSON.stringify({ id: nextId, method, params })); });
  for (const domain of ['Page', 'Runtime', 'Network', 'Log']) await send(`${domain}.enable`);
  const resize = (w, isMobile = false) => send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: isMobile });
  await resize(width, mobile);
  const run = async (fn, ...args) => {
    const res = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const go = async (route) => {
    requests.length = 0;
    await send('Page.navigate', { url: BASE + route });
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const ready = await run(() => document.readyState === 'complete' && location.href !== 'about:blank'
        && (!/^\/\d+\//.test(location.pathname) || Boolean(window.app?.data?.teams?.length && !app._isLoadingLeague))).catch(() => false);
      if (ready) { await sleep(250); return; }
    }
    throw new Error(`${route} did not load`);
  };
  return { run, go, resize, requests, errors };
}

/** Runs in the page: the real export with the self-hosted library, returning the three sheets as they are written. */
async function exportInPage(lang) {
  app.setLanguage(lang);
  await app.ensureXlsxLoaded();
  if (!window.__writeFile) window.__writeFile = XLSX.writeFile;
  const realNow = Date.now;
  let out;
  XLSX.writeFile = (wb, file) => {
    const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const read = XLSX.read(bytes, { type: 'array' });
    out = { file, sheets: read.SheetNames.map((n) => XLSX.utils.sheet_to_json(read.Sheets[n], { header: 1 })) };
  };
  Date.now = () => Date.UTC(2026, 11, 31, 20); // 3 a.m. on 1 January in Thailand
  try { await app.exportToExcel(); } finally { Date.now = realNow; }
  const names = new Set([app.data.name]);
  app.data.teams.forEach((t) => [t.entry_name, t.player_name, app.getMoneyRowName(t.entry_id, t.player_name)].forEach((n) => names.add(n)));
  Object.values(app.data.departed_teams || {}).forEach((t) => [t.entry_name, t.player_name].forEach((n) => names.add(n)));
  Object.values(app.data.gameweeks || {}).forEach((g) => (g.results || []).forEach((r) => [r.team_name, r.player_name].forEach((n) => names.add(n))));
  return { ...out, names: [...names].filter(Boolean) };
}

async function checkLeague(port, lid) {
  const tab = await openTab(port, 1440);
  await tab.go(`/${lid}/`);

  // Excel
  const th = await tab.run(exportInPage, 'th');
  const en = await tab.run(exportInPage, 'en');
  assert.match(th.file, /_2027-01-01\.xlsx$/, `${lid}: the file name must carry the date in Thailand`);
  const names = en.names.sort((a, b) => b.length - a.length);
  en.sheets.forEach((rows, s) => rows.forEach((row, r) => row.forEach((cell, c) => {
    const twin = th.sheets[s][r]?.[c];
    if (typeof cell === 'number' || typeof twin === 'number') assert.equal(cell, twin, `${lid}: numbers must not depend on the language (sheet ${s} row ${r})`);
    if (typeof cell !== 'string') return;
    if (THAI.test(cell)) assert.ok(!THAI.test(names.reduce((text, name) => text.split(name).join(''), cell)), `${lid}: Thai text in the English file: ${cell}`);
    assert.ok(!/^'?===/.test(cell), `${lid}: a heading looks like a formula: ${cell}`);
  })));
  assert.ok(tab.requests.some((u) => u.startsWith(`${BASE}/assets/xlsx.full.min.js`)), `${lid}: the Excel library must come from this site`);
  assert.ok(!tab.requests.some((u) => u.includes('jsdelivr')), `${lid}: nothing may come from a CDN`);

  // Standings table fits its card
  for (const width of [1280, 1440]) {
    await tab.resize(width);
    for (const lang of ['th', 'en']) {
      const box = await tab.run(async (l) => {
        app.setLanguage(l);
        await app.switchTab('gameweek');
        const el = document.getElementById('matchday-table-body').closest('.overflow-x-auto');
        return [el.scrollWidth, el.clientWidth];
      }, lang);
      assert.ok(box[1] > 0 && box[0] <= box[1], `${lid}: standings table is ${box[0]}px in a ${box[1]}px card (${width}px, ${lang})`);
    }
  }

  // Skip link and rules text in both languages
  const gone = Object.values(league(lid).departed_teams || {}).map((t) => t.entry_name).filter((n) => !league(lid).teams.some((t) => t.entry_name === n));
  const source = JSON.stringify([CONFIG[lid].rules_cards, CONFIG[lid].rules_cards_en]);
  for (const lang of ['th', 'en']) {
    const { link, rules } = await tab.run(async (l) => {
      app.setLanguage(l);
      await app.switchTab('rules');
      await new Promise((r) => setTimeout(r, 300));
      return { link: document.getElementById('skip-to-main').textContent, rules: document.getElementById('rules-view').innerText };
    }, lang);
    assert.equal(link, lang === 'en' ? 'Skip to main content' : 'ข้ามไปยังเนื้อหาหลัก');
    assert.ok(rules.length > 200 && !/\{\w+\}/.test(rules), `${lid}: rules still show a placeholder (${lang})`);
    if (source.includes('{teams}')) assert.ok(rules.includes(`${league(lid).teams.length.toLocaleString('en-US')} ${lang === 'en' ? 'team' : 'ทีม'}`) || rules.includes(`${league(lid).teams.length.toLocaleString('en-US')} Teams`), `${lid}: wrong team count in the rules (${lang})`);
    for (const name of gone) assert.ok(!rules.includes(name), `${lid}: the rules still count ${name}, who left the league (${lang})`);
  }

  // Coordinator and payment text of a league that has an English version
  if (CONFIG[lid].coordinator_en) {
    const card = await tab.run(async () => {
      app.setLanguage('en');
      await app.switchTab('prizes');
      await new Promise((r) => setTimeout(r, 300));
      return document.getElementById('prizes-view').innerText;
    });
    for (const text of [CONFIG[lid].coordinator_en, CONFIG[lid].payment_method_en]) assert.ok(card.includes(text), `${lid}: missing "${text}"`);
    assert.ok(!card.includes(CONFIG[lid].payment_method), `${lid}: Thai payment text on the English page`);
  }

  // Tie-break notes are readable in full, and money units are not faded
  await tab.resize(390, true);
  const notes = await tab.run(async () => {
    app.setLanguage('th');
    const view = async (name) => { await app.switchTab(name); await new Promise((r) => setTimeout(r, 250)); };
    const out = { total: 0, cut: [], faded: 0 };
    for (const tabName of ['gameweek', 'prizes']) {
      await view(tabName);
      if (app.activeTab !== `${tabName}-view`) continue;
      for (let gw = tabName === 'gameweek' ? 1 : app.selectedGW; gw <= Number(app.multiData.max_gw); gw++) {
        if (tabName === 'gameweek') { if (app.data.tier === 2) break; await app.selectGW(gw); }
        document.querySelectorAll('.tie-break-note').forEach((el) => {
          if (!el.offsetParent) return;
          out.total += 1;
          if (el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === 'ellipsis') out.cut.push(`GW ${gw}: ${el.textContent}`);
        });
      }
      out.faded += document.querySelectorAll(`#${tabName}-view .opacity-75`).length;
    }
    return out;
  });
  assert.deepEqual(notes.cut, [], `${lid}: cut tie-break notes`);
  assert.equal(notes.faded, 0, `${lid}: faded text`);
  assert.deepEqual(tab.errors, [], `${lid}: page errors`);
  console.log(`  [PASS] ${lid}: Excel TH/EN, table width, skip link, rules, ${notes.total} tie-break note(s)`);
  return notes.total;
}

async function checkBigLeague(port) {
  const tab = await openTab(port, 390, true);
  const picksRequests = () => tab.requests.filter((u) => u.includes('_picks.json')).length;
  const settled = (gw) => league(BIG_LEAGUE).gameweeks[gw]?.is_finished && league(BIG_LEAGUE).gameweeks[gw]?.data_checked;
  await tab.go(`/${BIG_LEAGUE}/`);
  await sleep(600);
  const team = await tab.run(() => app.data.teams[0]);
  for (const field of ['last_rank', 'event_total', 'total_hits', 'prev_total', 'rank', 'total_points']) assert.equal(typeof team[field], 'number', `team.${field} must be filled in again after loading`);
  if (!settled(MAX_GW)) return skip('the newest Gameweek is still live, so a settled first load cannot be checked');
  assert.equal(picksRequests(), 0, 'a settled Gameweek must not load the picks file up front');

  // Opening a team loads the picks with the points of that Gameweek
  const modal = await tab.run(async () => {
    const realFetch = window.fetch;
    window.fetch = (url, opts) => (String(url).includes('/live?event=')
      ? Promise.resolve(new Response(JSON.stringify({ elements: Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, stats: { total_points: 7, minutes: 90 } })), fixtures: [] })))
      : realFetch(url, opts));
    app.openTeamModal(app.data.teams[0].entry_id);
    await new Promise((r) => setTimeout(r, 1200));
    window.fetch = realFetch;
    const text = document.getElementById('team-modal').innerText;
    app.closeTeamModal();
    return text;
  });
  assert.equal(picksRequests(), 1, 'opening a team must load the picks file once');
  assert.ok((modal.match(/\b7 pts/g) || []).length >= 9, `the line-up must show player points: ${modal.slice(0, 200)}`);

  // While the Gameweek is live the picks are loaded in the background
  await tab.go(`/${BIG_LEAGUE}/`);
  const live = await tab.run(async (gw) => {
    Object.assign(app.data.gameweeks[gw], { is_finished: false, data_checked: false });
    app.loadLiveTier2Picks();
    await new Promise((r) => setTimeout(r, 1500));
    return app.hasTier2PicksForGw(app.data, gw);
  }, MAX_GW);
  assert.equal(live, true, 'a live Gameweek needs the picks');
  assert.deepEqual(tab.errors, []);
  console.log(`  [PASS] ${BIG_LEAGUE}: standings first, picks when a team is opened or the Gameweek is live`);
}

async function checkUnsafeNote(port) {
  const lid = LEAGUES.find((id) => CONFIG[id].features.has_bramann_challenge);
  if (!lid) return skip('no league plays the challenge this season');
  const tab = await openTab(port, 1055);
  await tab.go(`/${lid}/`);
  const res = await tab.run(async () => {
    const mark = '<img src=x onerror="window.__hacked=1">';
    await app.ensureSpecialFeatureData(app.activeLeagueId);
    Object.values(app.bramannChalData.gameweeks).forEach((g) => (g.matches || []).forEach((m) => { m.tie_break_note = mark; }));
    await app.switchTab('bramann-challenge');
    app.renderBramannChallenge();
    await new Promise((r) => setTimeout(r, 300));
    const view = document.getElementById('bramann-challenge-view');
    return { shown: view.textContent.includes(mark), hacked: Boolean(window.__hacked), img: view.querySelectorAll('img[src="x"]').length };
  });
  assert.deepEqual(res, { shown: true, hacked: false, img: 0 });
  console.log('  [PASS] Challenge tie-break note is shown as text');
}

async function checkLanding(port) {
  const tab = await openTab(port, 390, true);
  await tab.go('/');
  const files = fs.readdirSync(path.join(ROOT, 'images/screens'));
  const seen = await tab.run(async () => {
    const img = document.getElementById('hero-stage-img');
    const out = [img.currentSrc];
    for (const key of ['pitch', 'transfers', 'chips', 'prizes', 'radar']) {
      landingApp.setHeroScreen(key);
      await new Promise((r) => setTimeout(r, 250));
      out.push(img.currentSrc);
    }
    return { out, broken: img.naturalWidth === 0 };
  });
  assert.equal(new Set(seen.out).size, 6);
  for (const src of seen.out) assert.match(src, /-960\.webp$/, 'a phone must get the small image');
  assert.equal(seen.broken, false);
  for (const big of files.filter((f) => /^demo-[a-z]+-(th|en)\.webp$/.test(f))) {
    for (const width of [960, 1600]) assert.ok(files.includes(big.replace('.webp', `-${width}.webp`)), `${big}: run scripts/resize_demo_images.py`);
  }
  console.log('  [PASS] Landing page sends small demo images to phones');

  const themed = await tab.run(() => document.documentElement.dataset.season === 'christmas');
  if (!themed) return skip('the seasonal theme is off');
  const sizes = await tab.run(async () => {
    const button = document.getElementById('fpl-snow-toggle');
    const size = () => button.getBoundingClientRect().width;
    const on = size();
    button.click();
    await new Promise((r) => setTimeout(r, 400));
    const off = size();
    button.click();
    return [on, off];
  });
  assert.deepEqual(sizes, [44, 32]);
  for (const route of ['/', `/${LEAGUES[0]}/`, '/404.html']) {
    await tab.go(`${route}?season=over`);
    const left = await tab.run(() => [document.documentElement.dataset.season || '', document.querySelectorAll('#fpl-snow-canvas, #fpl-snow-toggle').length]);
    assert.deepEqual(left, ['', 0], `${route}: the theme must be gone after its last day`);
  }
  assert.deepEqual(tab.errors, []);
  console.log('  [PASS] Seasonal theme: smaller paused button, gone after its last day');
}

try {
  const port = await debugPort();
  const jobs = [() => checkBigLeague(port), () => checkUnsafeNote(port), () => checkLanding(port), ...LEAGUES.map((lid) => () => checkLeague(port, lid))];
  const results = [];
  // Four tabs at a time keep the timing of each page normal
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) results.push(await job());
  }));
  const notes = results.filter((n) => typeof n === 'number').reduce((a, b) => a + b, 0);
  if (!notes) skip('no tie-break note this season yet');
  console.log('\nFRONTEND DETAIL CHECKS PASSED');
} catch (err) {
  console.error('\nFRONTEND DETAIL CHECKS FAILED:', err);
  process.exitCode = 1;
} finally {
  chrome.kill();
  server.close();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit();
}
