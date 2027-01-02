import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CONFIG, MAX_GW, league, thb, weeklyBudget, sidePool } from './fixtures/season_data.mjs';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const DEVICES = [
  { name: 'Desktop 1440px', width: 1440, height: 900, mobile: false, touch: false },
  { name: 'Laptop 1055px', width: 1055, height: 800, mobile: false, touch: false },
  { name: 'Touch Tablet 820px', width: 820, height: 1180, mobile: true, touch: true },
  { name: 'Touch Mobile 390px', width: 390, height: 844, mobile: true, touch: true },
];

function startStaticServer(rootDir) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      let filePath = path.join(rootDir, urlPath === '/' ? 'index.html' : urlPath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', rej);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method) {
        for (const cb of this.listeners.get(msg.method) || []) cb(msg.params);
      }
    });
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function waitForPort(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) return await r.json();
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Chrome CDP port did not open');
}

async function setDevice(cdp, dev) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: dev.width, height: dev.height, deviceScaleFactor: dev.touch ? 2 : 1, mobile: dev.mobile,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: dev.touch, maxTouchPoints: dev.touch ? 5 : 1 });
  await cdp.send('Emulation.setEmulatedMedia', {
    features: dev.touch
      ? [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }]
      : [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }],
  });
}

async function evalJS(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
  return res.result?.value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HISTORY_CARDS = 4; // the weekly history shows this many cards until it is opened
const SHI62 = sidePool('187827');
const BRAMANN = sidePool('5349');

async function waitForLeagueReady(cdp, url) {
  await cdp.send('Page.navigate', { url });
  for (let i = 0; i < 40; i++) {
    const ready = await evalJS(cdp, `Boolean(window.app && app.data && Array.isArray(app.data.teams) && app.data.teams.length > 0)`);
    if (ready) return;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for app data at ${url}`);
}

async function assertNoOverflow(cdp, label) {
  const diff = await evalJS(cdp, `Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth)`);
  assert.ok(diff <= 1, `${label}: horizontal overflow ${diff}px`);
}

async function verifyWeeklyHistoryLeague(cdp, baseUrl, dev, leagueId, prefix, extraFilterMode) {
  await waitForLeagueReady(cdp, `${baseUrl}/${leagueId}/`);
  const gridId = `weekly-${prefix}-history-grid`;
  const countId = `weekly-${prefix}-history-count`;
  const toggleId = `weekly-${prefix}-history-toggle`;
  const labelId = `weekly-${prefix}-history-toggle-label`;
  const iconId = `weekly-${prefix}-history-toggle-icon`;

  const combos = [
    { lang: 'th', theme: 'dark', expandSubstr: 'แสดงประวัติทั้งหมด', collapseSubstr: 'ย่อประวัติเหลือสัปดาห์ล่าสุด' },
    { lang: 'en', theme: 'light', expandSubstr: 'Show Full History', collapseSubstr: 'Collapse to Recent Weeks' },
  ];

  for (const combo of combos) {
    const res = await evalJS(cdp, `(async () => {
      app.setLanguage('${combo.lang}');
      if (document.documentElement.classList.contains('dark') !== ${combo.theme === 'dark'}) {
        app.toggleTheme();
      }
      app.prizesHistoryExpanded = false;
      app.prizesSearchQuery = '';
      app.prizesFilterMode = 'all';
      await app.switchTab('prizes-view');

      const grid = document.getElementById('${gridId}');
      const countEl = document.getElementById('${countId}');
      const btn = document.getElementById('${toggleId}');
      const lbl = document.getElementById('${labelId}');
      const icon = document.getElementById('${iconId}');

      const finishedCount = Object.values(app.data.gameweeks || {}).filter(g => g && g.is_finished && Array.isArray(g.results) && g.results.length > 0).length;
      const getCardGws = () => Array.from(document.querySelectorAll('#${gridId} > div')).map(card => {
        const m = (card.innerText || '').match(/Gameweek\\s+(\\d+)/i);
        return m ? Number(m[1]) : 0;
      });

      const initialGws = getCardGws();
      const initialExpandedAttr = btn ? btn.getAttribute('aria-expanded') : null;
      const initialLabel = lbl ? lbl.textContent.trim() : '';
      const initialCountText = countEl ? countEl.textContent.trim() : '';

      // Scroll to Section 03 toggle and click it
      btn.scrollIntoView({ block: 'center' });
      const scrollBeforeExpand = window.scrollY;
      btn.click();

      const expandedGws = getCardGws();
      const scrollAfterExpand = window.scrollY;
      const expandedAttr = btn.getAttribute('aria-expanded');
      const expandedLabel = lbl.textContent.trim();
      const expandedCountText = countEl.textContent.trim();
      const iconRotatedAfterExpand = icon ? icon.classList.contains('rotate-180') : false;

      // Collapse again
      btn.click();
      const collapsedGws = getCardGws();
      const collapsedAttr = btn.getAttribute('aria-expanded');
      const collapsedLabel = lbl.textContent.trim();
      const iconRotatedAfterCollapse = icon ? icon.classList.contains('rotate-180') : true;

      // Filter pills + search + clear + expand while filtered
      const totalRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;
      const winBtn = document.getElementById('btn-weekly-filter-winners');
      winBtn.click();
      const winPressed = winBtn.getAttribute('aria-pressed');
      const allPressedAfterWin = document.getElementById('btn-weekly-filter-all').getAttribute('aria-pressed');
      const winRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;

      const extraBtn = document.getElementById('btn-weekly-filter-${extraFilterMode}');
      if (extraBtn) extraBtn.click();
      const extraPressed = extraBtn ? extraBtn.getAttribute('aria-pressed') : null;
      const extraRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;

      const allBtn = document.getElementById('btn-weekly-filter-all');
      allBtn.click();
      const allPressedRestored = allBtn.getAttribute('aria-pressed');
      const restoredRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;

      // Search + expand history while search is active
      const searchInput = document.getElementById('weekly-prizes-search-input');
      const firstTeamName = (app.data.teams && app.data.teams[0] && app.data.teams[0].entry_name) || '';
      const q = firstTeamName.slice(0, 4);
      searchInput.value = q;
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 250));
      const searchRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;
      const clearVisible = !document.getElementById('weekly-prizes-search-clear').classList.contains('hidden');

      btn.scrollIntoView({ block: 'center' });
      btn.click();
      const expandedWhileFilteredGws = getCardGws();
      const searchValPreserved = document.getElementById('weekly-prizes-search-input').value;

      document.getElementById('weekly-prizes-search-clear').click();
      const rowsAfterClear = document.querySelectorAll('#weekly-prizes-tbody tr').length;
      btn.click(); // collapse back

      return {
        hasElements: Boolean(grid && countEl && btn && lbl && icon),
        finishedCount,
        initialGws,
        initialExpandedAttr,
        initialLabel,
        initialCountText,
        scrollBeforeExpand,
        scrollAfterExpand,
        expandedGws,
        expandedAttr,
        expandedLabel,
        expandedCountText,
        iconRotatedAfterExpand,
        collapsedGws,
        collapsedAttr,
        collapsedLabel,
        iconRotatedAfterCollapse,
        totalRows,
        winPressed,
        allPressedAfterWin,
        winRows,
        extraPressed,
        extraRows,
        allPressedRestored,
        restoredRows,
        q,
        searchRows,
        clearVisible,
        expandedWhileFilteredCount: expandedWhileFilteredGws.length,
        searchValPreserved,
        rowsAfterClear,
      };
    })()`);

    const tag = `${dev.name} [${leagueId} ${combo.lang}/${combo.theme}]`;
    assert.equal(res.hasElements, true, `${tag}: missing Section 03 elements`);
    assert.equal(res.initialGws.length, HISTORY_CARDS, `${tag}: initial collapsed card count should be ${HISTORY_CARDS}`);
    assert.equal(res.initialExpandedAttr, 'false', `${tag}: initial aria-expanded should be false`);
    assert.ok(res.initialLabel.includes(combo.expandSubstr), `${tag}: unexpected initial label "${res.initialLabel}"`);

    assert.equal(res.expandedGws.length, res.finishedCount, `${tag}: expanded cards should equal finishedCount (${res.finishedCount})`);
    assert.equal(res.expandedGws[0], res.initialGws[0], `${tag}: newest GW should remain first after expand`);
    assert.equal(res.expandedGws[res.expandedGws.length - 1], 1, `${tag}: last expanded card should be GW 1 (newest -> oldest)`);
    for (let i = 1; i < res.expandedGws.length; i++) {
      assert.ok(res.expandedGws[i - 1] > res.expandedGws[i], `${tag}: GWs not strictly descending: ${res.expandedGws.join(',')}`);
    }
    assert.equal(res.expandedAttr, 'true', `${tag}: aria-expanded should be true after expand`);
    assert.ok(res.expandedLabel.includes(combo.collapseSubstr), `${tag}: unexpected expanded label "${res.expandedLabel}"`);
    assert.equal(res.iconRotatedAfterExpand, true, `${tag}: chevron should rotate-180 on expand`);
    assert.ok(res.scrollAfterExpand > 0, `${tag}: scrollY jumped to top (${res.scrollAfterExpand}) after expand`);

    assert.equal(res.collapsedGws.length, HISTORY_CARDS, `${tag}: collapsed card count should return to ${HISTORY_CARDS}`);
    assert.equal(res.collapsedAttr, 'false', `${tag}: aria-expanded should return to false`);
    assert.equal(res.iconRotatedAfterCollapse, false, `${tag}: chevron should remove rotate-180 on collapse`);

    assert.equal(res.winPressed, 'true', `${tag}: winners filter aria-pressed should be true`);
    assert.equal(res.allPressedAfterWin, 'false', `${tag}: all filter aria-pressed should be false`);
    assert.ok(res.winRows <= res.totalRows, `${tag}: winRows exceeded totalRows`);
    assert.equal(res.extraPressed, 'true', `${tag}: ${extraFilterMode} filter aria-pressed should be true`);
    assert.ok(res.extraRows <= res.totalRows, `${tag}: extraRows exceeded totalRows`);
    assert.equal(res.allPressedRestored, 'true', `${tag}: all filter aria-pressed should restore to true`);
    assert.equal(res.restoredRows, res.totalRows, `${tag}: all filter should restore row count`);
    assert.equal(res.clearVisible, true, `${tag}: clear search button should appear`);
    assert.ok(res.searchRows >= 1 && res.searchRows <= res.totalRows, `${tag}: searchRows out of range (${res.searchRows})`);
    assert.equal(res.expandedWhileFilteredCount, res.finishedCount, `${tag}: expand should still work while search is active`);
    assert.equal(res.searchValPreserved, res.q, `${tag}: search query should survive togglePrizesHistory`);
    assert.equal(res.rowsAfterClear, res.totalRows, `${tag}: clear search should restore all rows`);
    await assertNoOverflow(cdp, tag);
  }
}

async function verifyMonthlyLeague675290(cdp, baseUrl, dev) {
  await waitForLeagueReady(cdp, `${baseUrl}/675290/`);
  const res = await evalJS(cdp, `(async () => {
    app.setLanguage('th');
    app.prizesSearchQuery = '';
    app.prizesFilterMode = 'all';
    await app.switchTab('prizes-view');

    const totalRows = document.querySelectorAll('#monthly-prizes-tbody tr').length;
    const allBtn = document.getElementById('btn-monthly-filter-all');
    const winBtn = document.getElementById('btn-monthly-filter-winners');
    const guestBtn = document.getElementById('btn-monthly-filter-non_prize');

    winBtn.click();
    const winPressed = winBtn.getAttribute('aria-pressed');
    const winActiveClass = winBtn.className.includes('bg-slate-900');
    const allPressedAfterWin = allBtn.getAttribute('aria-pressed');
    const allStillActiveClass = allBtn.className.includes('bg-slate-900');
    const winRows = document.querySelectorAll('#monthly-prizes-tbody tr').length;

    let guestPressed = null;
    if (guestBtn) {
      guestBtn.click();
      guestPressed = guestBtn.getAttribute('aria-pressed');
    }

    allBtn.click();
    const allPressedRestored = allBtn.getAttribute('aria-pressed');
    const restoredRows = document.querySelectorAll('#monthly-prizes-tbody tr').length;

    // Month selector button
    const monthBtns = Array.from(document.querySelectorAll('button[onclick^="app.selectMonth"]'));
    const beforeMonthInput = document.getElementById('monthly-prizes-search-input')?.dataset.renderedMonth || '';
    const beforeMonthText = document.getElementById('prizes-main-content')?.innerText || '';
    const targetMonthBtn = monthBtns.find(b => !b.className.includes('bg-slate-900')) || monthBtns[1];
    if (targetMonthBtn) targetMonthBtn.click();
    const afterMonthInput = document.getElementById('monthly-prizes-search-input')?.dataset.renderedMonth || '';
    const afterMonthText = document.getElementById('prizes-main-content')?.innerText || '';

    // Monthly search + clear
    const sInput = document.getElementById('monthly-prizes-search-input');
    const q = ((app.data.teams && app.data.teams[0] && app.data.teams[0].entry_name) || '').slice(0, 4);
    sInput.value = q;
    sInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 250));
    const searchRows = document.querySelectorAll('#monthly-prizes-tbody tr').length;
    document.getElementById('monthly-prizes-search-clear').click();
    const rowsAfterClear = document.querySelectorAll('#monthly-prizes-tbody tr').length;

    return {
      hasButtons: Boolean(allBtn && winBtn),
      totalRows,
      winPressed,
      winActiveClass,
      allPressedAfterWin,
      allStillActiveClass,
      winRows,
      hasGuestBtn: Boolean(guestBtn),
      guestPressed,
      allPressedRestored,
      restoredRows,
      monthBtnsCount: monthBtns.length,
      monthChanged: beforeMonthText !== afterMonthText && beforeMonthInput !== afterMonthInput,
      searchRows,
      rowsAfterClear,
    };
  })()`);

  const tag = `${dev.name} [675290 Monthly]`;
  assert.equal(res.hasButtons, true, `${tag}: missing monthly filter buttons`);
  assert.equal(res.winPressed, 'true', `${tag}: winBtn aria-pressed should be true`);
  assert.equal(res.winActiveClass, true, `${tag}: winBtn should gain active bg-slate-900 class`);
  assert.equal(res.allPressedAfterWin, 'false', `${tag}: allBtn aria-pressed should be false`);
  assert.equal(res.allStillActiveClass, false, `${tag}: allBtn should lose active bg-slate-900 class`);
  assert.ok(res.winRows < res.totalRows, `${tag}: winners filter should narrow rows (${res.winRows}/${res.totalRows})`);
  if (res.hasGuestBtn) assert.equal(res.guestPressed, 'true', `${tag}: guestBtn aria-pressed should be true`);
  assert.equal(res.allPressedRestored, 'true', `${tag}: allBtn should restore aria-pressed`);
  assert.equal(res.restoredRows, res.totalRows, `${tag}: allBtn should restore rows`);
  assert.ok(res.monthBtnsCount >= 2 && res.monthChanged, `${tag}: month selector button failed to update view`);
  assert.ok(res.searchRows >= 1 && res.searchRows <= res.totalRows, `${tag}: monthly search failed`);
  assert.equal(res.rowsAfterClear, res.totalRows, `${tag}: monthly search clear failed`);
  await assertNoOverflow(cdp, tag);
}

async function verify40700TransfersCupPrizes(cdp, baseUrl, dev) {
  await waitForLeagueReady(cdp, `${baseUrl}/40700/`);

  // 1. Prizes (weekly + 6 phases)
  const prizesRes = await evalJS(cdp, `(async () => {
    app.setLanguage('th');
    app.prizesSearchQuery = '';
    app.prizesFilterMode = 'all';
    await app.switchTab('prizes-view');
    const totalRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;
    document.getElementById('btn-weekly-filter-winners').click();
    const winPressed = document.getElementById('btn-weekly-filter-winners').getAttribute('aria-pressed');
    const winRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;
    document.getElementById('btn-weekly-filter-non_prize').click();
    const guestRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;
    document.getElementById('btn-weekly-filter-all').click();
    const restoredRows = document.querySelectorAll('#weekly-prizes-tbody tr').length;
    return { totalRows, winPressed, winRows, guestRows, restoredRows };
  })()`);
  assert.equal(prizesRes.winPressed, 'true', `${dev.name} 40700 prizes winners aria-pressed`);
  assert.ok(prizesRes.winRows <= prizesRes.totalRows && prizesRes.guestRows > 0 && prizesRes.restoredRows === prizesRes.totalRows, `${dev.name} 40700 prizes filter mismatch`);

  // 2. Cup view (Overall FPL Cup + Mini-League Cup Dual-Tab)
  const cupRes = await evalJS(cdp, `(async () => {
    app.cupSearchQuery = '';
    app.cupFilterMode = 'all';
    app.cupOverallSearchQuery = '';
    app.cupOverallFilter = 'all';
    app.cupSubTabUserPicked = false;
    app.cupSubTab = null;
    await app.switchTab('cup-view');
    const overallActive = document.getElementById('cup-subtab-overall')?.getAttribute('aria-selected');
    document.getElementById('cup-overall-filter-alive')?.click();
    const ovAliveSel = document.getElementById('cup-overall-filter-alive')?.getAttribute('aria-selected');
    document.getElementById('cup-overall-filter-eliminated')?.click();
    const ovElimSel = document.getElementById('cup-overall-filter-eliminated')?.getAttribute('aria-selected');
    document.getElementById('cup-overall-filter-all')?.click();
    const ovInput = document.getElementById('cup-overall-search');
    if (ovInput) {
      ovInput.value = app.data.teams[0].entry_name.slice(0, 6);
      ovInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('cup-overall-search-clear')?.click();
    }
    const extOppBtn = document.querySelector('#cup-tournament-container button[data-external="1"]');
    let extModalOpened = false;
    if (extOppBtn) {
      extOppBtn.click();
      const modal = document.getElementById('team-modal');
      extModalOpened = Boolean(modal && !modal.classList.contains('hidden'));
      app.closeTeamModal();
    }
    document.getElementById('cup-subtab-mini')?.click();
    const miniActive = document.getElementById('cup-subtab-mini')?.getAttribute('aria-selected');
    const totalRows = document.querySelectorAll('#cup-seeding-tbody tr').length;
    document.getElementById('cup-filter-contenders').click();
    const contSelected = document.getElementById('cup-filter-contenders').getAttribute('aria-selected');
    const contRows = document.querySelectorAll('#cup-seeding-tbody tr').length;
    document.getElementById('cup-filter-seeds').click();
    const seedsSelected = document.getElementById('cup-filter-seeds').getAttribute('aria-selected');
    document.getElementById('cup-filter-guest').click();
    const guestRows = document.querySelectorAll('#cup-seeding-tbody tr').length;
    document.getElementById('cup-filter-all').click();
    const restoredRows = document.querySelectorAll('#cup-seeding-tbody tr').length;
    const cInput = document.getElementById('cup-search-input');
    const q = ((app.data.teams && app.data.teams[0] && app.data.teams[0].entry_name) || '').slice(0, 4);
    cInput.value = q;
    cInput.dispatchEvent(new Event('input', { bubbles: true }));
    const searchRows = document.querySelectorAll('#cup-seeding-tbody tr').length;
    document.getElementById('cup-search-clear').click();
    const clearRows = document.querySelectorAll('#cup-seeding-tbody tr').length;
    return { overallActive, ovAliveSel, ovElimSel, extModalOpened, miniActive, totalRows, contSelected, contRows, seedsSelected, guestRows, restoredRows, searchRows, clearRows };
  })()`);
  assert.equal(cupRes.overallActive, 'true', `${dev.name} 40700 cup overall subtab should auto-focus`);
  assert.equal(cupRes.ovAliveSel, 'true', `${dev.name} 40700 overall alive filter aria-selected`);
  assert.equal(cupRes.ovElimSel, 'true', `${dev.name} 40700 overall eliminated filter aria-selected`);
  assert.equal(cupRes.miniActive, 'true', `${dev.name} 40700 cup mini subtab aria-selected`);
  assert.equal(cupRes.contSelected, 'true', `${dev.name} 40700 cup contenders aria-selected`);
  assert.equal(cupRes.seedsSelected, 'true', `${dev.name} 40700 cup seeds aria-selected`);
  assert.ok(cupRes.contRows < cupRes.totalRows && cupRes.guestRows > 0 && cupRes.restoredRows === cupRes.totalRows, `${dev.name} 40700 cup filter mismatch`);
  assert.ok(cupRes.searchRows >= 1 && cupRes.clearRows === cupRes.totalRows, `${dev.name} 40700 cup search mismatch`);
  await assertNoOverflow(cdp, `${dev.name} 40700 cup`);

  // 3. Transfers view KPI filters + Reset button + Differentials
  const trRes = await evalJS(cdp, `(async () => {
    app.transfersFilter = 'all';
    app.transfersSearch = '';
    app.compDiffPosFilter = 'ALL';
    app.compDiffSearch = '';
    await app.switchTab('transfers-view');

    const resetBtn = document.getElementById('transfers-filter-reset');
    const initialResetHidden = resetBtn ? resetBtn.classList.contains('hidden') : null;

    const kpiResults = {};
    for (const k of ['transferred', 'hits', 'profit', 'best']) {
      const btn = document.getElementById('kpi-btn-transfers-' + k);
      const badge = document.getElementById('kpi-badge-transfers-' + k);
      btn.click();
      kpiResults[k] = {
        pressed: btn.getAttribute('aria-pressed'),
        badgeText: badge ? badge.textContent.trim() : '',
        badgeActiveClass: badge ? badge.className.includes('bg-slate-900') : false,
        resetVisible: !document.getElementById('transfers-filter-reset').classList.contains('hidden'),
        filterBadgeText: document.getElementById('transfers-filter-badge')?.textContent.trim() || '',
      };
    }

    document.getElementById('transfers-filter-reset').click();
    const resetHiddenAfterReset = document.getElementById('transfers-filter-reset').classList.contains('hidden');
    const transferredPressedAfterReset = document.getElementById('kpi-btn-transfers-transferred').getAttribute('aria-pressed');
    const transferredBadgeAfterReset = document.getElementById('kpi-badge-transfers-transferred').textContent.trim();

    // Differentials position pills + search
    const midBtn = document.getElementById('btn-comp-diff-pos-MID');
    const allPosBtn = document.getElementById('btn-comp-diff-pos-ALL');
    let diffChecked = false;
    let midActive = false;
    let allRestoredActive = false;
    let diffSearchWorked = false;
    if (midBtn && allPosBtn) {
      diffChecked = true;
      midBtn.click();
      midActive = midBtn.className.includes('bg-slate-900');
      allPosBtn.click();
      allRestoredActive = allPosBtn.className.includes('bg-slate-900');
      const dInput = document.getElementById('comp-diff-search-input');
      if (dInput) {
        const beforeHtml = document.getElementById('comp-diff-list-container')?.innerHTML || '';
        dInput.value = 'zzz_no_match_xyz';
        dInput.dispatchEvent(new Event('input', { bubbles: true }));
        const emptyHtml = document.getElementById('comp-diff-list-container')?.innerHTML || '';
        document.getElementById('comp-diff-search-clear').click();
        const clearedHtml = document.getElementById('comp-diff-list-container')?.innerHTML || '';
        diffSearchWorked = beforeHtml !== emptyHtml && clearedHtml === beforeHtml;
      }
    }

    return {
      initialResetHidden,
      kpiResults,
      resetHiddenAfterReset,
      transferredPressedAfterReset,
      transferredBadgeAfterReset,
      diffChecked,
      midActive,
      allRestoredActive,
      diffSearchWorked,
    };
  })()`);

  const tag = `${dev.name} [40700 Transfers]`;
  assert.equal(trRes.initialResetHidden, true, `${tag}: Reset button should start hidden`);
  for (const k of ['transferred', 'hits', 'profit', 'best']) {
    const r = trRes.kpiResults[k];
    assert.equal(r.pressed, 'true', `${tag}: KPI ${k} aria-pressed should be true`);
    assert.equal(r.badgeText, 'เลือกอยู่', `${tag}: KPI ${k} badge should read เลือกอยู่`);
    assert.equal(r.badgeActiveClass, true, `${tag}: KPI ${k} badge should have active class`);
    assert.equal(r.resetVisible, true, `${tag}: Reset button should become visible on KPI ${k}`);
  }
  assert.equal(trRes.resetHiddenAfterReset, true, `${tag}: clicking Reset should hide Reset button`);
  assert.equal(trRes.transferredPressedAfterReset, 'false', `${tag}: Reset should clear KPI aria-pressed`);
  assert.equal(trRes.transferredBadgeAfterReset, 'กรอง', `${tag}: Reset should restore KPI badge text`);
  if (trRes.diffChecked) {
    assert.equal(trRes.midActive, true, `${tag}: Differentials MID pill should become active`);
    assert.equal(trRes.allRestoredActive, true, `${tag}: Differentials ALL pill should restore active`);
    assert.equal(trRes.diffSearchWorked, true, `${tag}: Differentials search & clear should update DOM`);
  }
  await assertNoOverflow(cdp, tag);
}

async function verifyStandardAndBramannPrizes(cdp, baseUrl, dev) {
  // 187827 Zero-Sum
  await waitForLeagueReady(cdp, `${baseUrl}/187827/`);
  const res187 = await evalJS(cdp, `(async () => {
    app.setLanguage('th');
    app.prizesSearchQuery = '';
    app.prizesFilterMode = 'all';
    await app.switchTab('prizes-view');
    const totalRows = document.querySelectorAll('#standard-prizes-tbody tr').length;
    const winBtn = document.getElementById('btn-standard-filter-winners');
    const finedBtn = document.getElementById('btn-standard-filter-fined');
    const allBtn = document.getElementById('btn-standard-filter-all');
    winBtn.click();
    const winPressed = winBtn.getAttribute('aria-pressed');
    const winActive = winBtn.className.includes('bg-slate-900');
    const winRows = document.querySelectorAll('#standard-prizes-tbody tr').length;
    finedBtn.click();
    const finedPressed = finedBtn.getAttribute('aria-pressed');
    const finedRows = document.querySelectorAll('#standard-prizes-tbody tr').length;
    allBtn.click();
    const restoredRows = document.querySelectorAll('#standard-prizes-tbody tr').length;
    const sInput = document.getElementById('standard-prizes-search-input');
    const q = ((app.data.teams && app.data.teams[0] && app.data.teams[0].entry_name) || '').slice(0, 4);
    sInput.value = q;
    sInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 250));
    const searchRows = document.querySelectorAll('#standard-prizes-tbody tr').length;
    document.getElementById('standard-prizes-search-clear').click();
    const clearRows = document.querySelectorAll('#standard-prizes-tbody tr').length;
    const waRows = document.querySelectorAll('#weekly-addon-tbody tr').length;
    const waLedgerReal = app.computeWeeklyAddonLedger();
    const outsiderEligible = app.isWeeklyAddonEligible(${SHI62.outsider.entry_id});
    const guestsEligible = (app.config.non_prize_teams || []).filter(id => app.isWeeklyAddonEligible(id));

    // Synthetic GW 20 test: non-weekly exclusion + Captain/VC/BB tie-breaker + equal split + Zero-Sum
    const origMaxGw = app.multiData.max_gw;
    const origGw20 = app.data.gameweeks['20'];
    const origSqKeys = [];
    const setSq = (k, v) => { origSqKeys.push([k, app.data.squads[k]]); app.data.squads[k] = v; };
    const eligIds = waLedgerReal.participants.map(p => p.entry_id);
    const [e1, e2, e3, e4, ...restElig] = eligIds;
    app.data.gameweeks['20'] = {
      is_started: true,
      is_finished: true,
      data_checked: true,
      results: [
        { entry_id: ${SHI62.outsider.entry_id}, team_name: 'Outsider', player_name: 'MgrO', points: 99, hits: 0, net_points: 99, captain: 'Salah' },
        { entry_id: e1, team_name: 'TeamA', player_name: 'MgrA', points: 80, hits: 0, net_points: 80, captain: 'Salah' },
        { entry_id: e2, team_name: 'TeamB', player_name: 'MgrB', points: 84, hits: 4, net_points: 80, captain: 'Haaland' },
        { entry_id: e3, team_name: 'TeamC', player_name: 'MgrC', points: 70, hits: 0, net_points: 70, captain: 'Palmer' },
        { entry_id: e4, team_name: 'TeamD', player_name: 'MgrD', points: 70, hits: 0, net_points: 70, captain: 'Saka' },
        ...restElig.map((eid, i) => ({ entry_id: eid, team_name: 'T' + eid, player_name: 'M' + eid, points: 50 - i, hits: 0, net_points: 50 - i, captain: 'Watkins' }))
      ]
    };
    // e1 vs e2 tied at 80: e1 has 3xC (30 pts) vs e2 2xC (20 pts) -> e1 #1, e2 #2
    setSq(e1 + '_20', { chip: '3xc', starting: [{ id: 1, points: 30, raw_points: 10, multiplier: 3, is_captain: true }, { id: 2, points: 6, raw_points: 6, multiplier: 1, is_vice: true }, { id: 3, points: 5, raw_points: 5, multiplier: 1 }], bench: [] });
    setSq(e2 + '_20', { chip: null, starting: [{ id: 1, points: 20, raw_points: 10, multiplier: 2, is_captain: true }, { id: 2, points: 10, raw_points: 10, multiplier: 1, is_vice: true }, { id: 3, points: 8, raw_points: 8, multiplier: 1 }], bench: [] });
    // e3 vs e4 tied at 70, same Captain (16) and same VC (8), e3 has BB bench player 12 pts vs e4 top other 9 pts -> e3 #3
    setSq(e3 + '_20', { chip: 'bboost', starting: [{ id: 1, points: 16, raw_points: 8, multiplier: 2, is_captain: true }, { id: 2, points: 8, raw_points: 8, multiplier: 1, is_vice: true }, { id: 3, points: 7, raw_points: 7, multiplier: 1 }], bench: [{ id: 4, points: 12, raw_points: 12, multiplier: 1 }] });
    setSq(e4 + '_20', { chip: null, starting: [{ id: 1, points: 16, raw_points: 8, multiplier: 2, is_captain: true }, { id: 2, points: 8, raw_points: 8, multiplier: 1, is_vice: true }, { id: 3, points: 9, raw_points: 9, multiplier: 1 }], bench: [] });
    app.multiData.max_gw = 20;
    const synthLedger = app.computeWeeklyAddonLedger(20);
    const synthPayouts = (synthLedger.gwEntries[0] && synthLedger.gwEntries[0].payouts) || [];
    const synthSumNet = synthLedger.participants.reduce((s, p) => s + p.netBalance, 0);
    // Check GW 20 gameweek view spotlight + No Weekly badge
    const origSelGw = app.selectedGW;
    app.selectedGW = 20;
    await app.switchTab('gameweek-view');
    const gw20HasSpotlight = Boolean(document.getElementById('gw-weekly-addon-spotlight'));
    const gw20HasNoWeeklyBadge = (document.getElementById('matchday-table-body')?.innerText || '').includes('ไม่ลงรายวีค');
    // Restore original state & re-render a Gameweek before the side-pool starts, whatever the current GW is
    app.selectedGW = app.config.features.weekly_addon.start_gw - 3;
    app.multiData.max_gw = origMaxGw;
    if (origGw20 === undefined) delete app.data.gameweeks['20']; else app.data.gameweeks['20'] = origGw20;
    origSqKeys.forEach(([k, v]) => { if (v === undefined) delete app.data.squads[k]; else app.data.squads[k] = v; });
    app.renderGameweekView();
    const earlyGwNoSpotlight = !document.getElementById('gw-weekly-addon-spotlight');
    app.selectedGW = origSelGw;
    await app.switchTab('prizes-view');

    return {
      totalRows, winPressed, winActive, winRows, finedPressed, finedRows, restoredRows, searchRows, clearRows,
      waRows, waEligibleCount: waLedgerReal.eligibleCount, outsiderEligible, guestsEligible,
      synthFirstId: synthPayouts[0]?.entry_id, synthFirstPrize: synthPayouts[0]?.prize, synthFirstNote: synthPayouts[0]?.tieBreakNote,
      synthSecondId: synthPayouts[1]?.entry_id, synthSecondPrize: synthPayouts[1]?.prize,
      synthThirdId: synthPayouts[2]?.entry_id, synthThirdPrize: synthPayouts[2]?.prize, synthThirdNote: synthPayouts[2]?.tieBreakNote,
      synthHasOutsider: synthPayouts.some(p => Number(p.entry_id) === ${SHI62.outsider.entry_id}),
      synthSumNet, synthZeroSumCheck: synthLedger.netZeroSumCheck,
      e1, e2, e3, gw20HasSpotlight, gw20HasNoWeeklyBadge, earlyGwNoSpotlight
    };
  })()`);
  assert.equal(res187.winPressed, 'true', `${dev.name} 187827 winners aria-pressed`);
  assert.equal(res187.winActive, true, `${dev.name} 187827 winners active class`);
  assert.equal(res187.finedPressed, 'true', `${dev.name} 187827 fined aria-pressed`);
  assert.ok(res187.winRows < res187.totalRows && res187.finedRows < res187.totalRows && res187.restoredRows === res187.totalRows, `${dev.name} 187827 filter rows mismatch`);
  assert.ok(res187.searchRows >= 1 && res187.clearRows === res187.totalRows, `${dev.name} 187827 search mismatch`);
  assert.equal(res187.waRows, SHI62.teams, `${dev.name} 187827 weekly side-pool participants`);
  assert.equal(res187.waEligibleCount, SHI62.teams, `${dev.name} 187827 weekly eligibleCount`);
  assert.equal(res187.outsiderEligible, false, `${dev.name} 187827 ${SHI62.outsider.entry_name} must be excluded from weekly side-pool`);
  assert.deepEqual(res187.guestsEligible, [], `${dev.name} 187827 Non-Prize teams must be excluded from weekly side-pool`);
  assert.equal(res187.synthHasOutsider, false, `${dev.name} 187827 ${SHI62.outsider.entry_name} must not win weekly prize even with 99 pts`);
  assert.equal(res187.synthFirstId, res187.e1, `${dev.name} 187827 3xC captain tie-breaker should win #1`);
  assert.equal(res187.synthFirstPrize, SHI62.tiers[0], `${dev.name} 187827 #1 prize`);
  assert.ok(String(res187.synthFirstNote || '').includes('กัปตัน'), `${dev.name} 187827 #1 tie-break note should cite Captain`);
  assert.equal(res187.synthSecondId, res187.e2, `${dev.name} 187827 #2 should be e2`);
  assert.equal(res187.synthSecondPrize, SHI62.tiers[1], `${dev.name} 187827 #2 prize`);
  assert.equal(res187.synthThirdId, res187.e3, `${dev.name} 187827 BB squad player tie-breaker should win #3`);
  assert.equal(res187.synthThirdPrize, SHI62.tiers[2], `${dev.name} 187827 #3 prize`);
  assert.ok(String(res187.synthThirdNote || '').includes('ตัวอื่นในทีม'), `${dev.name} 187827 #3 tie-break note should cite squad player`);
  assert.equal(res187.synthSumNet, 0, `${dev.name} 187827 weekly net balances must be exact zero-sum`);
  assert.equal(res187.synthZeroSumCheck, 0, `${dev.name} 187827 weekly ledger zero-sum check`);
  assert.equal(res187.gw20HasSpotlight, true, `${dev.name} 187827 GW 20 should render weekly side-pool spotlight`);
  assert.equal(res187.gw20HasNoWeeklyBadge, true, `${dev.name} 187827 GW 20 should show No Weekly badge`);
  assert.equal(res187.earlyGwNoSpotlight, true, `${dev.name} 187827 pre-GW-20 must not render weekly spotlight`);
  await assertNoOverflow(cdp, `${dev.name} 187827 prizes`);

  // 5349 Bramann Dual-Prize
  await waitForLeagueReady(cdp, `${baseUrl}/5349/`);
  const res5349 = await evalJS(cdp, `(async () => {
    app.setLanguage('th');
    app.prizesSearchQuery = '';
    app.prizesFilterMode = 'all';
    await app.switchTab('prizes-view');
    const totalRows = document.querySelectorAll('#bramann-prizes-tbody tr').length;
    const winBtn = document.getElementById('btn-bramann-filter-winners');
    const finedBtn = document.getElementById('btn-bramann-filter-fined');
    const allBtn = document.getElementById('btn-bramann-filter-all');
    winBtn.click();
    const winPressed = winBtn.getAttribute('aria-pressed');
    const winRows = document.querySelectorAll('#bramann-prizes-tbody tr').length;
    finedBtn.click();
    const finedPressed = finedBtn.getAttribute('aria-pressed');
    const finedRows = document.querySelectorAll('#bramann-prizes-tbody tr').length;
    allBtn.click();
    const restoredRows = document.querySelectorAll('#bramann-prizes-tbody tr').length;
    const bInput = document.getElementById('bramann-prizes-search-input');
    const q = ((app.data.teams && app.data.teams[0] && app.data.teams[0].entry_name) || '').slice(0, 4);
    bInput.value = q;
    bInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 250));
    const searchRows = document.querySelectorAll('#bramann-prizes-tbody tr').length;
    document.getElementById('bramann-prizes-search-clear').click();
    const clearRows = document.querySelectorAll('#bramann-prizes-tbody tr').length;
    const waRows = document.querySelectorAll('#weekly-addon-tbody tr').length;
    const waLedgerReal = app.computeWeeklyAddonLedger();
    const notEnrolled = ${JSON.stringify(BRAMANN.ids)}.filter(id => !app.isWeeklyAddonEligible(id));
    const nonOptInTeam = (app.data.teams || []).find(t => app.isPrizeEligible(t.entry_id) && !app.isWeeklyAddonEligible(t.entry_id));

    // Synthetic GW 20 test for Bramann (VC tie-break + full tie equal split + Zero-Sum)
    const origMaxGw = app.multiData.max_gw;
    const origGw20 = app.data.gameweeks['20'];
    const origSqKeys = [];
    const setSq = (k, v) => { origSqKeys.push([k, app.data.squads[k]]); app.data.squads[k] = v; };
    const eligIds = waLedgerReal.participants.map(p => p.entry_id);
    const [b1, b2, b3, b4, ...restB] = eligIds;
    app.data.gameweeks['20'] = {
      is_started: true,
      is_finished: true,
      data_checked: true,
      results: [
        ...(nonOptInTeam ? [{ entry_id: nonOptInTeam.entry_id, team_name: nonOptInTeam.entry_name, player_name: nonOptInTeam.player_name, points: 105, hits: 0, net_points: 105, captain: 'Salah' }] : []),
        { entry_id: b1, team_name: 'B1', player_name: 'M1', points: 75, hits: 0, net_points: 75, captain: 'Salah' },
        { entry_id: b2, team_name: 'B2', player_name: 'M2', points: 75, hits: 0, net_points: 75, captain: 'Salah' },
        { entry_id: b3, team_name: 'B3', player_name: 'M3', points: 65, hits: 0, net_points: 65, captain: 'Palmer' },
        { entry_id: b4, team_name: 'B4', player_name: 'M4', points: 65, hits: 0, net_points: 65, captain: 'Palmer' },
        ...restB.map((eid, i) => ({ entry_id: eid, team_name: 'T' + eid, player_name: 'M' + eid, points: 50 - i, hits: 0, net_points: 50 - i, captain: 'Watkins' }))
      ]
    };
    // b1 vs b2 tied at 75, same Captain (20), b1 VC=14 vs b2 VC=6 -> b1 #1, b2 #2
    setSq(b1 + '_20', { chip: null, starting: [{ id: 1, points: 20, raw_points: 10, multiplier: 2, is_captain: true }, { id: 2, points: 14, raw_points: 14, multiplier: 1, is_vice: true }, { id: 3, points: 4, raw_points: 4, multiplier: 1 }], bench: [] });
    setSq(b2 + '_20', { chip: null, starting: [{ id: 1, points: 20, raw_points: 10, multiplier: 2, is_captain: true }, { id: 2, points: 6, raw_points: 6, multiplier: 1, is_vice: true }, { id: 3, points: 10, raw_points: 10, multiplier: 1 }], bench: [] });
    // b3 vs b4 completely identical -> split 3rd prize
    setSq(b3 + '_20', { chip: null, starting: [{ id: 1, points: 16, raw_points: 8, multiplier: 2, is_captain: true }, { id: 2, points: 8, raw_points: 8, multiplier: 1, is_vice: true }, { id: 3, points: 5, raw_points: 5, multiplier: 1 }], bench: [] });
    setSq(b4 + '_20', { chip: null, starting: [{ id: 1, points: 16, raw_points: 8, multiplier: 2, is_captain: true }, { id: 2, points: 8, raw_points: 8, multiplier: 1, is_vice: true }, { id: 3, points: 5, raw_points: 5, multiplier: 1 }], bench: [] });
    app.multiData.max_gw = 20;
    const synthLedger = app.computeWeeklyAddonLedger(20);
    const synthPayouts = (synthLedger.gwEntries[0] && synthLedger.gwEntries[0].payouts) || [];
    const synthSumNet = synthLedger.participants.reduce((s, p) => s + p.netBalance, 0);
    app.multiData.max_gw = origMaxGw;
    if (origGw20 === undefined) delete app.data.gameweeks['20']; else app.data.gameweeks['20'] = origGw20;
    origSqKeys.forEach(([k, v]) => { if (v === undefined) delete app.data.squads[k]; else app.data.squads[k] = v; });

    return {
      totalRows, winPressed, winRows, finedPressed, finedRows, restoredRows, searchRows, clearRows,
      waRows, waEligibleCount: waLedgerReal.eligibleCount, notEnrolled, hasNonOptIn: Boolean(nonOptInTeam),
      synthFirstId: synthPayouts[0]?.entry_id, synthFirstPrize: synthPayouts[0]?.prize, synthFirstNote: synthPayouts[0]?.tieBreakNote,
      synthSecondId: synthPayouts[1]?.entry_id, synthSecondPrize: synthPayouts[1]?.prize,
      synthThirdCount: synthPayouts.filter(p => p.rank === 3).length,
      synthThirdPrizes: synthPayouts.filter(p => p.rank === 3).map(p => p.prize),
      synthSumNet, synthZeroSumCheck: synthLedger.netZeroSumCheck, b1, b2
    };
  })()`);
  assert.equal(res5349.winPressed, 'true', `${dev.name} 5349 winners aria-pressed`);
  assert.equal(res5349.finedPressed, 'true', `${dev.name} 5349 fined aria-pressed`);
  assert.ok(res5349.winRows <= res5349.totalRows && res5349.finedRows <= res5349.totalRows && res5349.restoredRows === res5349.totalRows, `${dev.name} 5349 filter rows mismatch`);
  assert.ok(res5349.searchRows >= 1 && res5349.clearRows === res5349.totalRows, `${dev.name} 5349 search mismatch`);
  assert.equal(res5349.waRows, BRAMANN.teams, `${dev.name} 5349 weekly side-pool participants`);
  assert.equal(res5349.waEligibleCount, BRAMANN.teams, `${dev.name} 5349 weekly eligibleCount`);
  assert.deepEqual(res5349.notEnrolled, [], `${dev.name} 5349 every team in eligible_teams must be enrolled in weekly side-pool`);
  assert.equal(res5349.hasNonOptIn, Boolean(BRAMANN.outsider), `${dev.name} 5349 prize-eligible teams not in weekly side-pool`);
  assert.equal(res5349.synthFirstId, res5349.b1, `${dev.name} 5349 VC tie-breaker should win #1`);
  assert.equal(res5349.synthFirstPrize, BRAMANN.tiers[0], `${dev.name} 5349 #1 prize`);
  assert.ok(String(res5349.synthFirstNote || '').includes('รองกัปตัน'), `${dev.name} 5349 #1 tie-break note should cite Vice-Captain`);
  assert.equal(res5349.synthSecondId, res5349.b2, `${dev.name} 5349 #2 should be b2`);
  assert.equal(res5349.synthSecondPrize, BRAMANN.tiers[1], `${dev.name} 5349 #2 prize`);
  assert.equal(res5349.synthThirdCount, 2, `${dev.name} 5349 full tie at #3 should produce 2 joint winners`);
  assert.deepEqual(res5349.synthThirdPrizes, BRAMANN.thirdHalves, `${dev.name} 5349 full tie at #3 should split the third prize`);
  assert.equal(res5349.synthSumNet, 0, `${dev.name} 5349 weekly net balances must be exact zero-sum`);
  assert.equal(res5349.synthZeroSumCheck, 0, `${dev.name} 5349 weekly ledger zero-sum check`);
  await assertNoOverflow(cdp, `${dev.name} 5349 prizes`);
}

async function verifySingleWeeklyLeague38491(cdp, baseUrl, dev) {
  await waitForLeagueReady(cdp, `${baseUrl}/38491/`);

  const combos = [
    { lang: 'th', theme: 'dark', expandSubstr: 'แสดงประวัติทั้งหมด', collapseSubstr: 'ย่อประวัติเหลือสัปดาห์ล่าสุด', pendingSubstr: 'รอ FPL ยืนยัน', cupSubstr: 'รางวัลแชมป์ฟุตบอลถ้วย' },
    { lang: 'en', theme: 'light', expandSubstr: 'Show Full History', collapseSubstr: 'Collapse to Recent Weeks', pendingSubstr: 'PENDING FPL CHECK', cupSubstr: 'Cup Tournament Champion' },
  ];

  for (const combo of combos) {
    const res = await evalJS(cdp, `(async () => {
      app.setLanguage('${combo.lang}');
      if (document.documentElement.classList.contains('dark') !== ${combo.theme === 'dark'}) {
        app.toggleTheme();
      }
      app.prizesHistoryExpanded = false;
      app.prizesSearchQuery = '';
      app.prizesFilterMode = 'all';
      await app.switchTab('prizes-view');

      const sec01Cards = document.querySelectorAll('#prizes-main-content > div:first-child .grid > div');
      const sec01Text = document.querySelector('#prizes-main-content > div:first-child')?.innerText || '';
      const tagText = document.getElementById('prizes-overview-tag')?.innerText || '';
      const latestGW = app.data.gameweeks ? app.data.gameweeks[String(app.multiData?.max_gw)] : null;
      const awaitingCheck = Boolean(latestGW && latestGW.is_finished && !latestGW.data_checked);

      const grid = document.getElementById('weekly-single-history-grid');
      const countEl = document.getElementById('weekly-single-history-count');
      const btn = document.getElementById('weekly-single-history-toggle');
      const lbl = document.getElementById('weekly-single-history-toggle-label');
      const icon = document.getElementById('weekly-single-history-toggle-icon');

      const finishedCount = Object.values(app.data.gameweeks || {}).filter(g => g && g.is_finished && Array.isArray(g.results) && g.results.length > 0).length;
      const getCardGws = () => Array.from(document.querySelectorAll('#weekly-single-history-grid > div')).map(card => {
        const m = (card.innerText || '').match(/Gameweek\\s+(\\d+)/i);
        return m ? Number(m[1]) : 0;
      });

      const initialGws = getCardGws();
      const initialExpandedAttr = btn ? btn.getAttribute('aria-expanded') : null;
      const initialLabel = lbl ? lbl.textContent.trim() : '';

      btn.scrollIntoView({ block: 'center' });
      const scrollBeforeExpand = window.scrollY;
      btn.click();

      const expandedGws = getCardGws();
      const scrollAfterExpand = window.scrollY;
      const expandedAttr = btn.getAttribute('aria-expanded');
      const expandedLabel = lbl.textContent.trim();
      const iconRotatedAfterExpand = icon ? icon.classList.contains('rotate-180') : false;

      btn.click();
      const collapsedGws = getCardGws();
      const collapsedAttr = btn.getAttribute('aria-expanded');
      const iconRotatedAfterCollapse = icon ? icon.classList.contains('rotate-180') : true;

      return {
        sec01CardCount: sec01Cards.length,
        sec01HasCup: sec01Text.toLowerCase().includes('${combo.cupSubstr}'.toLowerCase()) && sec01Text.includes('${CONFIG['38491'].features.cup_champion_prize}'),
        sec01HasCoord: sec01Text.includes(${JSON.stringify(CONFIG['38491'].coordinator.replace(/^.*\(|\)$/g, ''))}),
        tagText,
        awaitingCheck,
        hasElements: Boolean(grid && countEl && btn && lbl && icon),
        finishedCount,
        initialGws,
        initialExpandedAttr,
        initialLabel,
        scrollBeforeExpand,
        scrollAfterExpand,
        expandedGws,
        expandedAttr,
        expandedLabel,
        iconRotatedAfterExpand,
        collapsedGws,
        collapsedAttr,
        iconRotatedAfterCollapse,
      };
    })()`);

    const tag = `${dev.name} [38491 ${combo.lang}/${combo.theme}]`;
    assert.equal(res.sec01CardCount, 4, `${tag}: Section 01 should render 4 cards (weekly, season, cup, coordinator), got ${res.sec01CardCount}`);
    assert.equal(res.sec01HasCup, true, `${tag}: Section 01 missing Cup prize card`);
    assert.equal(res.sec01HasCoord, true, `${tag}: Section 01 missing Coordinator card`);
    if (res.awaitingCheck) {
      assert.ok(res.tagText.includes(combo.pendingSubstr), `${tag}: expected pending check badge, got "${res.tagText}"`);
      assert.equal(res.tagText.includes('(LIVE)'), false, `${tag}: status tag should not falsely show (LIVE): "${res.tagText}"`);
    }
    assert.equal(res.hasElements, true, `${tag}: missing Section 03 single-weekly history elements`);
    assert.equal(res.initialGws.length, HISTORY_CARDS, `${tag}: initial collapsed card count should be ${HISTORY_CARDS}`);
    assert.equal(res.initialExpandedAttr, 'false', `${tag}: initial aria-expanded should be false`);
    assert.ok(res.initialLabel.includes(combo.expandSubstr), `${tag}: unexpected initial label "${res.initialLabel}"`);
    assert.equal(res.expandedGws.length, res.finishedCount, `${tag}: expanded cards should equal finishedCount (${res.finishedCount})`);
    assert.equal(res.expandedGws[0], res.initialGws[0], `${tag}: newest GW should remain first after expand`);
    assert.equal(res.expandedGws[res.expandedGws.length - 1], 1, `${tag}: last expanded card should be GW 1`);
    for (let i = 1; i < res.expandedGws.length; i++) {
      assert.ok(res.expandedGws[i - 1] > res.expandedGws[i], `${tag}: GWs not strictly descending: ${res.expandedGws.join(',')}`);
    }
    assert.equal(res.expandedAttr, 'true', `${tag}: aria-expanded should be true after expand`);
    assert.ok(res.expandedLabel.includes(combo.collapseSubstr), `${tag}: unexpected expanded label "${res.expandedLabel}"`);
    assert.equal(res.iconRotatedAfterExpand, true, `${tag}: chevron should rotate-180 on expand`);
    assert.ok(res.scrollAfterExpand > 0, `${tag}: scrollY jumped to top after expand`);
    assert.equal(res.collapsedGws.length, HISTORY_CARDS, `${tag}: collapsed card count should return to ${HISTORY_CARDS}`);
    assert.equal(res.collapsedAttr, 'false', `${tag}: aria-expanded should return to false`);
    assert.equal(res.iconRotatedAfterCollapse, false, `${tag}: chevron should remove rotate-180 on collapse`);
    await assertNoOverflow(cdp, tag);
  }
}

const hasMoney = (lid) => CONFIG[lid].features.prize_model !== 'standard';

async function verifyAllLeagueSwitching(cdp, baseUrl, dev) {
  // 1. Start on 1101958 -> prizes-view -> switch through ALL 9 leagues (uncached async fetch + fast-path guard!)
  await waitForLeagueReady(cdp, `${baseUrl}/1101958/`);
  await evalJS(cdp, `(async () => { app.setLanguage('th'); await app.switchTab('prizes-view'); return true; })()`);

  const sequence = ['40700', '675290', '38491', '1101958', '438691', '187827', '5349', '40700', '567387', '139836'];
  for (const lid of sequence) {
    const r = await evalJS(cdp, `(async () => {
      await app.switchLeague('${lid}');
      const gws = (app.data && app.data.gameweeks) || {};
      const finGws = Object.keys(gws).filter(k => gws[k] && gws[k].is_finished && Array.isArray(gws[k].results) && gws[k].results.length > 0).map(Number).sort((a,b) => a - b);
      const maxFin = finGws.length ? finGws[finGws.length - 1] : 0;
      const latestGW = gws[String(app.multiData?.max_gw)];
      const awaitingCheck = Boolean(latestGW && latestGW.is_finished && !latestGW.data_checked);
      const gwStarted = (g) => Boolean(g && (g.is_started !== undefined ? g.is_started : (g.is_finished || (g.results || []).some(x => x.points > 0))));
      const liveInPlay = Boolean(gwStarted(latestGW) && !latestGW.is_finished);
      // A settlement window that has kicked off but has no finished GW yet is expected to say so
      const expectMissingWindowMsg = ((app.config && app.config.settlement_phases) || []).some(p => {
        const [from, to] = String(p.gws || '').replace(/GW/gi, '').split('-').map(n => parseInt(n, 10));
        const inWindow = Object.keys(gws).filter(k => Number(k) >= from && Number(k) <= (to || from)).map(k => gws[k]);
        return inWindow.some(gwStarted) && !inWindow.some(g => g && g.is_finished);
      });
      const tagText = document.getElementById('prizes-overview-tag')?.innerText || '';
      const sec01Cards = document.querySelectorAll('#prizes-main-content > div:first-child .grid > div').length;
      const sec01Text = document.querySelector('#prizes-main-content > div:first-child')?.innerText || '';
      const sec02Header = document.querySelector('#prizes-main-content > div:nth-child(2) h3')?.innerText || '';
      const tfootText = document.querySelector('#prizes-main-content tfoot')?.innerText?.replace(/\\s+/g, ' ').trim() || '';
      const sec03El = document.querySelector('#prizes-main-content > div:nth-child(3)');
      const sec03Text = sec03El ? sec03El.innerText.replace(/\\s+/g, ' ').trim() : '';
      const bodyText = document.getElementById('prizes-main-content')?.innerText || '';
      return {
        activeLeagueId: String(app.activeLeagueId),
        activeTab: app.activeTab,
        finCount: finGws.length,
        maxFin,
        maxGw: Number(app.multiData?.max_gw),
        liveInPlay,
        expectMissingWindowMsg,
        awaitingCheck,
        tagText,
        sec01Cards,
        sec01Text,
        sec02Header,
        tfootText,
        sec03Text,
        hasWeeklySingleGrid: Boolean(document.getElementById('weekly-single-history-grid')),
        hasWeeklyMultiGrid: Boolean(document.getElementById('weekly-multitier-history-grid')),
        hasWeeklyPenaltyGrid: Boolean(document.getElementById('weekly-penalty-history-grid')),
        singleGridCards: document.querySelectorAll('#weekly-single-history-grid > div').length,
        multiGridCards: document.querySelectorAll('#weekly-multitier-history-grid > div').length,
        penaltyGridCards: document.querySelectorAll('#weekly-penalty-history-grid > div').length,
        hasMissingWindowMsg: bodyText.includes('ยังไม่มีสัปดาห์ที่จบการแข่งขันในรอบนี้'),
      };
    })()`);

    const tag = `${dev.name} [switch->${lid}]`;
    assert.equal(r.activeLeagueId, lid, `${tag}: activeLeagueId mismatch`);

    if (!hasMoney(lid)) {
      assert.equal(r.activeTab, 'gameweek-view', `${tag}: non-prize league should fall back to gameweek-view`);
      continue;
    }

    assert.equal(r.activeTab, 'prizes-view', `${tag}: expected prizes-view`);
    assert.ok(r.finCount > 0, `${tag}: expected finished GWs > 0`);
    const expectedRange = r.liveInPlay ? `GW 1 - ${r.maxGw} • กำลังแข่งสด)` : `GW 1 - ${r.maxFin})`;
    if (r.awaitingCheck) {
      assert.equal(r.tagText.includes('(LIVE)'), false, `${tag}: tag should not falsely show (LIVE): "${r.tagText}"`);
      assert.ok(r.tagText.includes('รอ FPL ยืนยัน'), `${tag}: tag should show รอ FPL ยืนยัน: "${r.tagText}"`);
    }

    if (lid === '40700') {
      const phase = CONFIG[lid].settlement_phases[0];
      const phaseEnd = Number(phase.gws.match(/(\d+)\s*$/)[1]);
      const expectedTotal = thb(r.finCount * weeklyBudget(lid));
      assert.equal(r.tfootText.includes('จบแล้ว 0 สัปดาห์'), false, `${tag}: frozen at 0 GWs!`);
      assert.ok(r.tfootText.includes(`จบแล้ว ${r.finCount} สัปดาห์`) && r.tfootText.includes(`${expectedTotal} THB`), `${tag}: unexpected tfoot "${r.tfootText}"`);
      assert.equal(r.hasMissingWindowMsg, r.expectMissingWindowMsg, `${tag}: Section 03 "no finished GWs" message should be ${r.expectMissingWindowMsg ? 'shown' : 'hidden'}!`);
      assert.ok(MAX_GW <= phaseEnd || (r.sec03Text.includes('จบรอบแล้ว') && r.sec03Text.includes(phase.budget)), `${tag}: Section 03 missing settled windows`);
    } else if (lid === '675290') {
      const month = CONFIG[lid].monthly_schedule[0];
      assert.ok(r.sec03Text.includes(month.month) && (MAX_GW <= Math.max(...month.gw_list) || r.sec03Text.includes('จบแล้ว')), `${tag}: monthly schedule missing completed months`);
    } else if (lid === '38491') {
      const expectedTotal = thb(r.finCount * weeklyBudget(lid));
      assert.ok(r.tfootText.includes(`จบแล้ว ${r.finCount} สัปดาห์`) && r.tfootText.includes(`${expectedTotal} THB`), `${tag}: unexpected tfoot "${r.tfootText}"`);
      assert.equal(r.sec01Cards, 4, `${tag}: expected 4 cards in Section 01`);
      assert.ok(r.sec01Text.includes(CONFIG[lid].features.cup_champion_prize), `${tag}: expected Cup prize card in Section 01`);
      assert.equal(r.hasWeeklySingleGrid, true, `${tag}: missing #weekly-single-history-grid`);
      assert.equal(r.singleGridCards, HISTORY_CARDS, `${tag}: expected ${HISTORY_CARDS} initial history cards`);
    } else if (lid === '1101958') {
      const expectedTotal = thb(r.finCount * weeklyBudget(lid));
      assert.ok(r.tfootText.includes(`จบแล้ว ${r.finCount} สัปดาห์`) && r.tfootText.includes(`${expectedTotal} THB`), `${tag}: unexpected tfoot "${r.tfootText}"`);
      assert.equal(r.hasWeeklyMultiGrid, true, `${tag}: missing #weekly-multitier-history-grid`);
      assert.equal(r.multiGridCards, HISTORY_CARDS, `${tag}: expected ${HISTORY_CARDS} initial history cards`);
    } else if (lid === '438691') {
      const expectedPot = thb(r.finCount * weeklyBudget(lid));
      assert.ok(r.tfootText.includes(`จบแล้ว ${r.finCount} สัปดาห์`) && r.tfootText.includes(`+${expectedPot} THB`), `${tag}: unexpected tfoot "${r.tfootText}"`);
      assert.equal(r.hasWeeklyPenaltyGrid, true, `${tag}: missing #weekly-penalty-history-grid`);
      assert.equal(r.penaltyGridCards, HISTORY_CARDS, `${tag}: expected ${HISTORY_CARDS} initial history cards`);
    } else if (lid === '187827') {
      assert.ok(r.sec02Header.includes(expectedRange), `${tag}: expected "${expectedRange}" in header, got "${r.sec02Header}"`);
      assert.equal(r.tfootText.includes(' 0 0 THB 0 THB 0 THB'), false, `${tag}: 187827 tfoot frozen at 0!`);
    } else if (lid === '5349') {
      assert.ok(r.sec02Header.includes(expectedRange), `${tag}: expected "${expectedRange}" in header, got "${r.sec02Header}"`);
      const { prize1_total: p1, prize2_total: p2 } = CONFIG[lid].features;
      assert.ok([thb(p1), thb(p2), `${thb(p1 + p2)} THB`].every((m) => r.tfootText.includes(m)), `${tag}: 5349 tfoot frozen: "${r.tfootText}"`);
    }
    await assertNoOverflow(cdp, tag);
  }

  // 2. Start fresh on 40700 -> test uncached switch INTO 1101958 on prizes, cup (40700 -> 675290), and transfers (40700 -> 1101958)
  await waitForLeagueReady(cdp, `${baseUrl}/40700/`);
  const crossCheck = await evalJS(cdp, `(async () => {
    app.setLanguage('th');
    await app.switchTab('prizes-view');
    await app.switchLeague('1101958');
    const fin110 = Object.values(app.data.gameweeks || {}).filter(g => g && g.is_finished).length;
    const tfoot110 = document.querySelector('#prizes-main-content tfoot')?.innerText?.replace(/\\s+/g, ' ').trim() || '';
    const hasGrid110 = Boolean(document.getElementById('weekly-multitier-history-grid'));

    await app.switchLeague('40700');
    await app.switchTab('cup-view');
    await app.switchLeague('675290');
    const cupOv675 = document.getElementById('cup-subtab-overall')?.innerText?.replace(/\\s+/g, ' ').trim() || '';
    document.getElementById('cup-subtab-mini')?.click();
    const cupAllText = document.getElementById('cup-filter-all')?.innerText?.trim() || '';
    const cupContText = document.getElementById('cup-filter-contenders')?.innerText?.trim() || '';
    const cupContainerText675 = document.getElementById('cup-tournament-container')?.innerText || '';

    await app.switchLeague('40700');
    await app.switchTab('transfers-view');
    await app.switchLeague('1101958');
    const trKpiText = document.getElementById('kpi-btn-transfers-transferred')?.innerText?.replace(/\\s+/g, ' ').trim() || '';

    return { fin110, tfoot110, hasGrid110, cupOv675, cupAllText, cupContText, cupContainerText675, trKpiText };
  })()`);

  assert.ok(crossCheck.tfoot110.includes(`${thb(crossCheck.fin110 * weeklyBudget('1101958'))} THB`), `${dev.name} 40700->1101958 prizes tfoot mismatch: ${crossCheck.tfoot110}`);
  assert.equal(crossCheck.hasGrid110, true, `${dev.name} 40700->1101958 missing Section 03 grid`);
  assert.ok(crossCheck.cupOv675.includes(`/${league('675290').teams.length}`), `${dev.name} 40700->675290 overall cup badge should show every team: ${crossCheck.cupOv675}`);
  const cup = CONFIG['675290'].features;
  assert.ok(crossCheck.cupContainerText675.includes(`GW ${cup.cup_start_gw}-`) && crossCheck.cupContainerText675.includes(String(cup.cup_bracket_size)), `${dev.name} 675290 mini cup should start in GW ${cup.cup_start_gw} with a ${cup.cup_bracket_size}-team bracket`);
  assert.equal(crossCheck.cupAllText.includes('(0)'), false, `${dev.name} 40700->675290 cup filter frozen at (0): ${crossCheck.cupAllText}`);
  assert.equal(crossCheck.cupContText.includes('(0)'), false, `${dev.name} 40700->675290 cup contenders frozen at (0): ${crossCheck.cupContText}`);
  assert.ok(crossCheck.trKpiText.includes(`${league('1101958').teams.length} ทีม`), `${dev.name} 40700->1101958 transfers KPI did not update to this league's teams: ${crossCheck.trKpiText}`);
}

async function verifyLiveDramaStripRegression(cdp, baseUrl, dev) {
  const showcaseLeagues = ['40700', '675290', '5349'];
  const combos = [
    { lang: 'th', theme: 'dark' },
    { lang: 'en', theme: 'light' },
  ];

  for (const lid of showcaseLeagues) {
    for (const combo of combos) {
      await waitForLeagueReady(cdp, `${baseUrl}/${lid}/`);
      const setup = await evalJS(cdp, `(async () => {
        app.setLanguage('${combo.lang}');
        if (document.documentElement.classList.contains('dark') !== ${combo.theme === 'dark'}) {
          app.toggleTheme();
        }
        app.switchTab('gameweek-view');
        const maxGw = Number(app.multiData?.max_gw || 1);
        let chosenGw = Number(app.selectedGW || maxGw);
        let count = document.querySelectorAll('#live-drama-cards-track [data-drama-card-id]').length;
        if (count < 3) {
          for (let g = maxGw; g >= 1; g--) {
            await app.selectGW(g);
            count = document.querySelectorAll('#live-drama-cards-track [data-drama-card-id]').length;
            if (count >= 3) { chosenGw = g; break; }
          }
        }
        const isCollapsible = window.innerWidth < 1280;
        const toggleBtn = document.getElementById('live-drama-toggle-btn');
        if (isCollapsible && toggleBtn && toggleBtn.getAttribute('aria-expanded') !== 'true') {
          toggleBtn.click();
        }
        const track = document.getElementById('live-drama-cards-track');
        const cards = track ? Array.from(track.querySelectorAll('[data-drama-card-id]')) : [];
        return {
          chosenGw,
          maxGw,
          isCollapsible,
          toggleExpanded: toggleBtn ? toggleBtn.getAttribute('aria-expanded') : null,
          chevronRotated: Boolean(document.getElementById('live-drama-toggle-chevron')?.classList.contains('rotate-180')),
          cardCount: cards.length,
          scrollWidth: track ? track.scrollWidth : 0,
          clientWidth: track ? track.clientWidth : 0,
        };
      })()`);

      const tag = `${dev.name} [${lid} ${combo.lang}/${combo.theme}]`;
      assert.ok(setup.cardCount >= 2, `${tag}: expected >= 2 drama cards, got ${setup.cardCount}`);
      if (setup.isCollapsible) {
        assert.equal(setup.toggleExpanded, 'true', `${tag}: mobile/tablet drama strip should expand`);
        assert.equal(setup.chevronRotated, true, `${tag}: chevron should rotate when expanded`);
      }

      if (dev.width <= 480 && setup.cardCount >= 3) {
        assert.ok(setup.scrollWidth > setup.clientWidth + 10, `${tag}: expected horizontal overflow on mobile drama rail (${setup.scrollWidth} <= ${setup.clientWidth})`);

        // Scroll horizontally so card #3 is partially clipped at the right edge (scrollLeft > 150)
        const tapRes = await evalJS(cdp, `(() => {
          const track = document.getElementById('live-drama-cards-track');
          const cards = Array.from(track.querySelectorAll('[data-drama-card-id]'));
          const targetIdx = Math.min(2, cards.length - 1);
          const targetCard = cards[targetIdx];
          const targetId = targetCard.dataset.dramaCardId;
          const desiredLeft = Math.max(160, targetCard.offsetLeft - Math.max(80, track.clientWidth - targetCard.offsetWidth + 50));
          const clamped = Math.min(Math.max(0, track.scrollWidth - track.clientWidth), desiredLeft);
          track.style.scrollSnapType = 'none';
          track.style.scrollBehavior = 'auto';
          try { track.scrollTo({ left: clamped, behavior: 'instant' }); } catch (_) { track.scrollLeft = clamped; }
          track.style.scrollBehavior = '';
          track.style.scrollSnapType = '';
          const scrollLeftBeforeTap = track.scrollLeft;
          const scrollYBeforeTap = window.scrollY;
          targetCard.click();
          return { targetId, targetIdx, scrollLeftBeforeTap, scrollYBeforeTap };
        })()`);

        assert.ok(tapRes.scrollLeftBeforeTap > 150, `${tag}: expected scrollLeftBeforeTap > 150, got ${tapRes.scrollLeftBeforeTap}`);
        await sleep(450);

        const afterTap = await evalJS(cdp, `(() => {
          const track = document.getElementById('live-drama-cards-track');
          const card = track.querySelector('[data-drama-card-id="' + CSS.escape('${tapRes.targetId}') + '"]');
          const panel = document.getElementById('live-drama-detail-panel');
          const trackRect = track.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          return {
            scrollLeftAfterTap: track.scrollLeft,
            scrollYAfterTap: window.scrollY,
            hasPanel: Boolean(panel),
            panelText: panel ? panel.innerText : '',
            cardAriaExpanded: card.getAttribute('aria-expanded'),
            cardLeftInBounds: cardRect.left >= trackRect.left - 2,
            cardRightInBounds: cardRect.right <= trackRect.right + 2,
          };
        })()`);

        assert.equal(afterTap.hasPanel, true, `${tag}: detail panel did not open on tap`);
        assert.equal(afterTap.cardAriaExpanded, 'true', `${tag}: tapped card aria-expanded not true`);
        assert.ok(afterTap.scrollLeftAfterTap > 150, `${tag}: horizontal scroll reset to ${afterTap.scrollLeftAfterTap} after tapping card #${tapRes.targetIdx + 1}`);
        assert.ok(afterTap.cardLeftInBounds && afterTap.cardRightInBounds, `${tag}: tapped card not fully visible inside track after edge reveal`);
        assert.ok(Math.abs(afterTap.scrollYAfterTap - tapRes.scrollYBeforeTap) <= 2, `${tag}: vertical scroll jumped (${tapRes.scrollYBeforeTap} -> ${afterTap.scrollYAfterTap})`);

        // Click Close button and confirm horizontal scroll stays preserved
        const afterClose = await evalJS(cdp, `(() => {
          const closeBtn = document.querySelector('#live-drama-detail-panel [data-drama-close-id]');
          const track = document.getElementById('live-drama-cards-track');
          closeBtn.click();
          return {
            hasPanel: Boolean(document.getElementById('live-drama-detail-panel')),
            scrollLeftAfterClose: track.scrollLeft,
          };
        })()`);
        assert.equal(afterClose.hasPanel, false, `${tag}: detail panel did not close`);
        assert.ok(afterClose.scrollLeftAfterClose > 150, `${tag}: scroll reset to ${afterClose.scrollLeftAfterClose} on close`);

        // Re-open card #3, then test same-data fast-path + mutated live refresh
        await evalJS(cdp, `(() => {
          const track = document.getElementById('live-drama-cards-track');
          const card = track.querySelector('[data-drama-card-id="' + CSS.escape('${tapRes.targetId}') + '"]');
          card.click();
        })()`);
        await sleep(250);

        const afterLiveUpdates = await evalJS(cdp, `(async () => {
          app.renderGameweekView();
          const trackAfterSame = document.getElementById('live-drama-cards-track');
          const scrollLeftSame = trackAfterSame.scrollLeft;
          const panelOpenSame = Boolean(document.getElementById('live-drama-detail-panel'));

          const origCompute = app.computeLeagueDramaEvents.bind(app);
          app.computeLeagueDramaEvents = function(...args) {
            const evs = origCompute(...args);
            return evs.map(e => Object.assign({}, e, { detail: (e.detail || '') + ' [LIVE +1]' }));
          };
          app.renderGameweekView();
          app.computeLeagueDramaEvents = origCompute;

          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const trackAfterMut = document.getElementById('live-drama-cards-track');
          return {
            scrollLeftSame,
            panelOpenSame,
            scrollLeftMut: trackAfterMut.scrollLeft,
            panelOpenMut: Boolean(document.getElementById('live-drama-detail-panel')),
            openIdMut: app._openDramaEventId,
            hasLiveText: (trackAfterMut.innerText || '').includes('[LIVE +1]'),
          };
        })()`);

        assert.equal(afterLiveUpdates.panelOpenSame, true, `${tag}: panel closed on same-data render`);
        assert.ok(afterLiveUpdates.scrollLeftSame > 150, `${tag}: scroll reset on same-data render (${afterLiveUpdates.scrollLeftSame})`);
        assert.equal(afterLiveUpdates.panelOpenMut, true, `${tag}: panel closed on live-data mutation`);
        assert.equal(afterLiveUpdates.openIdMut, tapRes.targetId, `${tag}: open card id changed on live-data mutation`);
        assert.equal(afterLiveUpdates.hasLiveText, true, `${tag}: mutated live drama detail did not render`);
        assert.ok(afterLiveUpdates.scrollLeftMut > 150, `${tag}: scroll reset on live-data mutation (${afterLiveUpdates.scrollLeftMut})`);

        // Switching GW should reset open event & horizontal scroll to 0
        const altGw = setup.chosenGw > 1 ? setup.chosenGw - 1 : (setup.maxGw > 1 ? 2 : 1);
        if (altGw !== setup.chosenGw) {
          const afterGwSwitch = await evalJS(cdp, `(async () => {
            await app.selectGW(${altGw});
            const track = document.getElementById('live-drama-cards-track');
            return {
              openId: app._openDramaEventId,
              scrollLeft: track ? track.scrollLeft : 0,
            };
          })()`);
          assert.equal(afterGwSwitch.openId, null, `${tag}: GW switch should reset _openDramaEventId`);
          assert.equal(afterGwSwitch.scrollLeft, 0, `${tag}: GW switch should reset horizontal scrollLeft to 0`);
        }
      } else {
        // Tablet / Laptop / Desktop: click multiple cards in-place and confirm no vertical jump or overflow
        const multiRes = await evalJS(cdp, `(() => {
          const track = document.getElementById('live-drama-cards-track');
          const cards = Array.from(track.querySelectorAll('[data-drama-card-id]'));
          const y0 = window.scrollY;
          const openedIds = [];
          for (let i = 0; i < Math.min(cards.length, 3); i++) {
            cards[i].click();
            if (document.getElementById('live-drama-detail-panel')) {
              openedIds.push(app._openDramaEventId);
            }
          }
          const closeBtn = document.querySelector('#live-drama-detail-panel [data-drama-close-id]');
          if (closeBtn) closeBtn.click();
          return {
            openedCount: openedIds.length,
            hasPanelAfterClose: Boolean(document.getElementById('live-drama-detail-panel')),
            yDiff: Math.abs(window.scrollY - y0),
          };
        })()`);
        assert.equal(multiRes.openedCount, Math.min(setup.cardCount, 3), `${tag}: expected all clicked cards to open detail panel`);
        assert.equal(multiRes.hasPanelAfterClose, false, `${tag}: detail panel did not close`);
        assert.ok(multiRes.yDiff <= 2, `${tag}: vertical scroll jumped (${multiRes.yDiff}px)`);
      }

      await assertNoOverflow(cdp, tag);
    }
  }
}

async function verifyPhaseBRegressions(cdp, baseUrl, dev) {
  const tag = `${dev.name} PhaseB`;
  // 1. C1 Tier-2 Pagination + Lazy Team Modal + C7 Non-Destructive Tab Fallback
  await waitForLeagueReady(cdp, `${baseUrl}/139836/`);
  const t2Res = await evalJS(cdp, `(async () => {
    app.switchTab('gameweek-view');
    const p1Ids = Array.from(document.querySelectorAll('#matchday-table-body tr[data-entry-id]')).map(r => r.getAttribute('data-entry-id'));
    const mdText = document.getElementById('matchday-table-body')?.innerText || '';
    const hasShowAll = mdText.includes('Show All') || mdText.includes('แสดงทั้งหมด');
    const nextBtn = document.querySelector('#matchday-table-body [data-page-action="next"]');
    if (nextBtn) nextBtn.click();
    const p2Indicator = document.querySelector('#matchday-table-body [data-page-indicator]')?.innerText || '';
    const p2Ids = Array.from(document.querySelectorAll('#matchday-table-body tr[data-entry-id]')).map(r => r.getAttribute('data-entry-id'));
    const prevBtn = document.querySelector('#matchday-table-body [data-page-action="prev"]');
    if (prevBtn) prevBtn.click();
    const p1BackIndicator = document.querySelector('#matchday-table-body [data-page-indicator]')?.innerText || '';

    // C7 guard while in Tier-2
    app.switchTab('competition-view');
    const tabAfterBlockedComp = app.activeTab;

    // Historical GW lazy modal expansion
    await app.selectGW(1);
    const firstRowGw1 = document.querySelector('#matchday-table-body tr[data-entry-id]');
    if (firstRowGw1) firstRowGw1.click();
    const modalVisibleGw1 = !document.getElementById('team-modal')?.classList.contains('hidden');
    app.closeTeamModal();

    // Switch back to Tier-1 and confirm #competition-cards-section DOM intact
    await app.switchLeague('40700');
    await app.switchTab('competition-view');
    const compSecEl = document.getElementById('competition-cards-section');
    const compCardsLen = compSecEl ? compSecEl.children.length : 0;

    return {
      p1Count: p1Ids.length,
      p2Count: p2Ids.length,
      p1First: p1Ids[0],
      p2First: p2Ids[0],
      hasShowAll,
      p2Indicator,
      p1BackIndicator,
      tabAfterBlockedComp,
      modalVisibleGw1,
      hasCompSec: Boolean(compSecEl),
      compCardsLen,
    };
  })()`);

  assert.equal(t2Res.p1Count, 50, `${tag}: Tier-2 page 1 should show 50 rows, got ${t2Res.p1Count}`);
  assert.equal(t2Res.p2Count, 50, `${tag}: Tier-2 page 2 should show 50 rows, got ${t2Res.p2Count}`);
  assert.notEqual(t2Res.p1First, t2Res.p2First, `${tag}: Page 2 should advance to different teams`);
  assert.equal(t2Res.hasShowAll, false, `${tag}: "Show All" button must be removed`);
  assert.ok(t2Res.p2Indicator.includes('2 /'), `${tag}: expected page 2 indicator, got "${t2Res.p2Indicator}"`);
  assert.ok(t2Res.p1BackIndicator.includes('1 /'), `${tag}: expected page 1 indicator after Prev, got "${t2Res.p1BackIndicator}"`);
  assert.equal(t2Res.tabAfterBlockedComp, 'gameweek-view', `${tag}: Tier-2 must redirect competition-view to gameweek-view`);
  assert.equal(t2Res.modalVisibleGw1, true, `${tag}: Historical GW1 Tier-2 team modal should open`);
  assert.ok(t2Res.hasCompSec && t2Res.compCardsLen > 0, `${tag}: Tier-1 #competition-cards-section must stay intact`);
  await assertNoOverflow(cdp, `${tag} Tier2+Tier1`);

  // 2. M6 Landing /entry/ URL order slip guard
  await cdp.send('Page.navigate', { url: `${baseUrl}/` });
  await new Promise((r) => setTimeout(r, 800));
  const m6Res = await evalJS(cdp, `(() => {
    const lid = document.getElementById('order-league-id');
    const err = document.getElementById('order-league-id-error');
    const box = document.getElementById('order-summary-preview');
    if (!lid || !box) return { missing: true };
    lid.value = 'https://fantasy.premierleague.com/entry/123456/event/15';
    lid.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      missing: false,
      summaryText: box.textContent || '',
      errHidden: err ? err.classList.contains('hidden') : true,
      errText: err ? err.textContent : '',
    };
  })()`);
  assert.equal(m6Res.missing, false, `${tag}: Landing order form elements missing`);
  assert.equal(m6Res.summaryText.includes('12345615'), false, `${tag}: /entry/ URL must NOT concatenate digits into slip`);
  assert.equal(m6Res.errHidden, false, `${tag}: /entry/ URL must show #order-league-id-error`);
}

async function main() {
  assert.ok(MAX_GW > HISTORY_CARDS, `The history and filter checks need more than ${HISTORY_CARDS} Gameweeks of data, the season has ${MAX_GW}`);
  const { srv, port } = await startStaticServer(WORKSPACE);
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdpPort = 9450 + Math.floor(Math.random() * 400);
  const tmpProfile = fs.mkdtempSync('/tmp/cdp-interactive-');
  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${tmpProfile}`,
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', ...OFFLINE_CHROME_ARGS, 'about:blank',
  ], { stdio: 'ignore' });

  const errors = [];
  try {
    const targets = await waitForPort(cdpPort);
    const cdp = new CDPClient((targets.find((t) => t.type === 'page') || targets[0]).webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['https://api.fplsawadika.com/*'] });
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!msg.includes('favicon.ico')) errors.push(`CONSOLE: ${msg}`);
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      errors.push(`EXCEPTION: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`);
    });

    for (const dev of DEVICES) {
      console.log(`Testing interactive buttons & 9-league switching on ${dev.name}...`);
      await setDevice(cdp, dev);
      await verifyWeeklyHistoryLeague(cdp, baseUrl, dev, '1101958', 'multitier', 'non_prize');
      await verifyWeeklyHistoryLeague(cdp, baseUrl, dev, '438691', 'penalty', 'fined');
      await verifySingleWeeklyLeague38491(cdp, baseUrl, dev);
      await verifyMonthlyLeague675290(cdp, baseUrl, dev);
      await verify40700TransfersCupPrizes(cdp, baseUrl, dev);
      await verifyStandardAndBramannPrizes(cdp, baseUrl, dev);
      await verifyAllLeagueSwitching(cdp, baseUrl, dev);
      await verifyLiveDramaStripRegression(cdp, baseUrl, dev);
      await verifyPhaseBRegressions(cdp, baseUrl, dev);
    }

    assert.equal(errors.length, 0, `CDP Errors: ${errors.join(' | ')}`);
    console.log('✅ ALL 4-DEVICE INTERACTIVE BUTTON, 38491 HISTORY/CUP & 9-LEAGUE SWITCHING CHECKS PASSED (0 errors, 0 overflow)!');
    cdp.close();
  } finally {
    chrome.kill('SIGKILL');
    srv.close();
    await new Promise((r) => setTimeout(r, 200));
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
