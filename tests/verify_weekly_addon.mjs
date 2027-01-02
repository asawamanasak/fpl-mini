import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { OFFLINE_CHROME_ARGS } from './fixtures/mock_upstream.mjs';
import { CHROME, settle, watchPage } from './fixtures/browser.mjs';
import { sidePool, CONFIG, MAX_GW, skip } from './fixtures/season_data.mjs';

const WORKSPACE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

// firstPart: column of the season prize money; it and every column after it add up to the last one, the team's net total.
// Excel has two more columns before it (manager name and team ID).
const LEAGUES = [
  { id: '187827', ...sidePool('187827'), tbody: 'standard-prizes-tbody', firstPart: 3 },
  { id: '5349', ...sidePool('5349'), tbody: 'bramann-prizes-tbody', firstPart: 5 },
];

// Helpers installed in the page: build synthetic GW 20+ weeks on top of the real league data.
const PAGE_HELPERS = `
  window.__wa = (() => {
    const ids = app.computeWeeklyAddonLedger().participants.map(p => p.entry_id).sort((a, b) => a - b);
    const nonWeekly = app.data.teams.find(t => app.isPrizeEligible(t.entry_id) && !ids.includes(Number(t.entry_id)));
    const names = Object.fromEntries(app.data.teams.map(t => [t.entry_id, t.entry_name]));
    // scores: [[entryId, netPoints, hits]]
    const setGw = (gw, scores, finished = true) => {
      app.data.gameweeks[String(gw)] = {
        is_started: true, is_finished: finished, data_checked: finished,
        results: scores.map(([eid, net, hits = 0]) => ({
          entry_id: eid, team_name: names[eid] || 'New ' + eid, player_name: 'M' + eid,
          points: net + hits, hits, net_points: net, captain: 'Salah', chip: null,
        })),
      };
      app.multiData.max_gw = Math.max(app.multiData.max_gw, gw);
    };
    // squad from raw scores: captain (already doubled), vice, others; extra = extra bench players
    const setSquad = (eid, gw, cap, vice, others, extra = {}) => {
      app.data.squads[eid + '_' + gw] = {
        chip: extra.chip || null,
        starting: [
          { id: 1, points: cap * 2, raw_points: cap, multiplier: 2, is_captain: true },
          ...(extra.viceOnBench ? [] : [{ id: 2, points: vice, raw_points: vice, multiplier: 1, is_vice: true }]),
          ...others.map((p, i) => ({ id: 10 + i, points: p, raw_points: p, multiplier: 1 })),
        ],
        bench: [
          ...(extra.viceOnBench ? [{ id: 2, points: vice, raw_points: vice, multiplier: 0, is_vice: true }] : []),
          ...(extra.bench || []).map((p, i) => ({ id: 50 + i, points: p, raw_points: p, multiplier: extra.chip === 'bboost' ? 1 : 0 })),
        ],
      };
    };
    const descending = (list, top = 90) => list.map((eid, i) => [eid, top - i]);
    const leave = (eid, lastGw) => {
      const t = app.data.teams.find(x => Number(x.entry_id) === eid);
      app.data.teams = app.data.teams.filter(x => x !== t);
      app.data.departed_teams = { ...(app.data.departed_teams || {}), [eid]: { entry_id: eid, entry_name: t.entry_name, player_name: t.player_name, last_gw: lastGw, is_non_prize: false } };
    };
    const ledger = () => {
      const l = app.computeWeeklyAddonLedger();
      return {
        eligibleCount: l.eligibleCount, weeklyPool: l.weeklyPool, tiers: l.tierPrizes, seasonFullPool: l.seasonFullPool,
        rows: l.participants.length, collected: l.totalStakesCollected, paid: l.totalPrizeDistributed, check: l.netZeroSumCheck,
        netSum: Number(l.participants.reduce((s, p) => s + p.netBalance, 0).toFixed(2)),
        net: Object.fromEntries(l.participants.map(p => [p.entry_id, p.netBalance])),
        stakes: Object.fromEntries(l.participants.map(p => [p.entry_id, p.stakesPaid])),
        weeks: l.gwEntries.map(e => ({ gw: e.gw, teams: e.eligibleCount, pays: e.payouts.map(p => [p.entry_id, p.rank, p.prize, p.isJoint]) })),
      };
    };
    const excel = async () => {
      const sheets = {};
      app.ensureXlsxLoaded = async () => true;
      window.XLSX = { utils: { book_new: () => ({}), aoa_to_sheet: a => a, book_append_sheet: (w, s, n) => { sheets[n] = JSON.parse(JSON.stringify(s)); } }, writeFile() {} };
      await app.exportToExcel();
      delete window.XLSX;
      return sheets['Prize Summary'];
    };
    return { ids, nonWeekly: nonWeekly && nonWeekly.entry_id, names, setGw, setSquad, descending, leave, ledger, excel };
  })();
`;

// The suite plays GW 20 and later itself, so take out what the season has really played of them: results, squads and points.
const BEFORE_SIDE_POOL = `
  for (const [gw, { results = [] }] of Object.entries(app.data.gameweeks)) {
    if (Number(gw) < 20) continue;
    for (const r of results) { const t = app.data.teams.find(x => x.entry_id === r.entry_id); if (t) t.total_points -= r.net_points; }
    delete app.data.gameweeks[gw];
  }
  for (const key of Object.keys(app.data.squads)) if (Number(key.split('_')[1]) >= 20) delete app.data.squads[key];
  app.multiData.max_gw = Math.min(app.multiData.max_gw, 19);
`;

async function openLeague(cdp, baseUrl, lg, lang = 'th') {
  await waitForLeagueReady(cdp, `${baseUrl}/${lg.id}/`);
  await evalJS(cdp, `(async () => { await window.__settle(300); app.setLanguage('${lang}'); app.prizesSearchQuery = ''; app.prizesFilterMode = 'all'; ${BEFORE_SIDE_POOL} ${PAGE_HELPERS} })()`);
}

const round2 = (n) => Number(n.toFixed(2));
const sum = (list) => round2(list.reduce((a, b) => a + b, 0));

async function verifyDepartureAndJoin(cdp, baseUrl, lg) {
  const tag = `${lg.id} departure`;
  await openLeague(cdp, baseUrl, lg);
  const r = await evalJS(cdp, `(async () => {
    const w = window.__wa; const ids = w.ids; const leaver = ids[0];
    w.setGw(20, w.descending(ids)); w.setGw(21, w.descending(ids.slice(1).concat(leaver)));
    const before = w.ledger();
    w.leave(leaver, 21);
    const afterLeave = w.ledger();
    w.setGw(22, w.descending(ids.slice(1)));
    const week3 = w.ledger();
    // A brand-new member joins and tops GW 23
    const joiner = 99999901;
    app.data.teams.push({ entry_id: joiner, entry_name: 'Joiner FC', player_name: 'New Manager', rank: 99, total_points: 0 });
    w.setGw(23, [[joiner, 150]].concat(w.descending(ids.slice(1))));
    const week4 = w.ledger();
    await app.switchTab('prizes-view'); app.prizesHistoryExpanded = true; app.renderPrizesView && app.renderPrizesView();
    await window.__settle(150);
    const num = (s) => Number(String(s).replace(/[^0-9.+-]/g, '').replace('+', '') || 0);
    const sideRows = [...document.querySelectorAll('#weekly-addon-tbody tr')].map(tr => [...tr.cells].map(c => c.innerText.trim()));
    const foot = [...document.querySelector('#weekly-addon-tbody').parentElement.tFoot.rows[0].cells].map(c => c.innerText.trim());
    const mainTable = document.getElementById('${lg.tbody}').parentElement;
    const waCol = [...mainTable.tHead.rows[0].cells].findIndex(c => /รายวีค/.test(c.innerText));
    const mainNet = {}; const pageParts = {}; const pageTotals = {};
    [...document.querySelectorAll('#${lg.tbody} tr')].forEach(tr => {
      const m = /openTeamModal\\((\\d+)\\)/.exec(tr.innerHTML); if (!m) return;
      const cells = [...tr.cells].map(c => num(c.innerText));
      mainNet[m[1]] = cells[waCol]; pageParts[m[1]] = cells.slice(${lg.firstPart}, -1); pageTotals[m[1]] = cells.at(-1);
    });
    const mainFootWa = num(mainTable.tFoot.rows[0].cells[waCol].innerText);
    const mainFootGrand = num(mainTable.tFoot.rows[0].cells[mainTable.tFoot.rows[0].cells.length - 1].innerText);
    const mainGrandSum = [...document.querySelectorAll('#${lg.tbody} tr')].reduce((s, tr) => s + num(tr.cells[tr.cells.length - 1].innerText), 0);
    const note = (document.getElementById('weekly-addon-departure-note') || {}).innerText || '';
    const sheet = await w.excel();
    const hdr = sheet.find(row => row.some(c => /^รายวีค GW20-38/.test(String(c))));
    const xCol = hdr.findIndex(c => /^รายวีค GW20-38/.test(String(c)));
    const excelNet = {}; const excelParts = {}; const excelTotals = {};
    sheet.forEach(row => {
      if (!(row[3] in pageTotals)) return;
      if (typeof row[xCol] === 'number') excelNet[row[3]] = row[xCol];
      excelParts[row[3]] = row.slice(${lg.firstPart + 2}, hdr.length - 1).map(v => Number(v) || 0); excelTotals[row[3]] = row[hdr.length - 1];
    });
    const excelHistory = sheet.filter(row => /^GW 2[0-9]$/.test(String(row[0]))).map(row => [Number(row[0].slice(3)), row[6]]);
    app.selectedGW = 20; await app.switchTab('gameweek-view'); app.renderGameweekView();
    const gw20Card = document.getElementById('gw-weekly-addon-spotlight').innerText;
    const gw20Leaver = [...document.querySelectorAll('#matchday-table-body tr')].find(tr => tr.dataset.entryId === String(leaver)).innerText;
    app.selectedGW = 22; app.renderGameweekView();
    const gw22Card = document.getElementById('gw-weekly-addon-spotlight').innerText;
    return { ids, leaver, joiner, before, afterLeave, week3, week4, sideRows, foot, mainNet, mainFootWa, mainFootGrand, mainGrandSum, pageParts, pageTotals, excelParts, excelTotals, teamCount: app.data.teams.length, note, excelNet, excelHistory, gw20Card, gw20Leaver, gw22Card };
  })()`);

  const full = lg.teams * 100;
  assert.equal(r.before.rows, lg.teams, `${tag}: full line-up`);
  for (const week of r.before.weeks) assert.deepEqual(week.pays.map((p) => p[2]), lg.tiers, `${tag}: GW ${week.gw} full prizes`);
  assert.equal(r.before.weeks[0].pays[0][0], r.leaver, `${tag}: the leaver won GW 20`);

  // Leaving must not change a single past result or balance
  assert.deepEqual(r.afterLeave.weeks, r.before.weeks, `${tag}: GW 20-21 results must not change after a team leaves`);
  assert.deepEqual(r.afterLeave.net, r.before.net, `${tag}: past balances must not change after a team leaves`);
  assert.equal(r.afterLeave.check, 0, `${tag}: still zero-sum after leaving`);

  // Later weeks shrink with the line-up
  const wk22 = r.week3.weeks[2];
  assert.equal(wk22.teams, lg.teams - 1, `${tag}: GW 22 team count`);
  assert.deepEqual(wk22.pays.map((p) => p[2]), lg.reduced, `${tag}: GW 22 reduced prizes`);
  assert.equal(r.week3.stakes[r.leaver], 200, `${tag}: leaver pays GW 20-21 only`);
  assert.equal(r.week3.stakes[r.ids[1]], 300, `${tag}: remaining team pays 3 GWs`);
  assert.equal(r.week3.collected, 2 * full + (full - 100), `${tag}: stakes collected`);
  assert.equal(r.week3.seasonFullPool, 2 * full + 17 * (full - 100), `${tag}: season pool`);
  assert.deepEqual([r.week3.check, r.week3.netSum], [0, 0], `${tag}: zero-sum across mixed line-ups`);

  // New member is never enrolled nor charged
  assert.equal(r.week4.rows, lg.teams, `${tag}: new member must not be enrolled`);
  assert.equal(r.week4.net[r.joiner], undefined, `${tag}: new member has no side-pool balance`);
  assert.ok(!r.week4.weeks[3].pays.some((p) => p[0] === r.joiner), `${tag}: new member wins no side-pool prize`);
  assert.deepEqual(r.week4.weeks[3].pays.map((p) => p[2]), lg.reduced, `${tag}: GW 23 prizes`);
  assert.deepEqual([r.week4.check, r.week4.netSum], [0, 0], `${tag}: zero-sum after a join`);

  // Tables and Excel show the same numbers as the ledger
  assert.equal(r.sideRows.length, lg.teams, `${tag}: side-pool table keeps the leaver's row`);
  assert.ok(r.foot.at(-1).startsWith('0'), `${tag}: side-pool footer must be 0, got ${r.foot.at(-1)}`);
  assert.deepEqual(Object.fromEntries(Object.keys(r.week4.net).map((k) => [k, r.mainNet[k]])), r.week4.net, `${tag}: main table weekly column`);
  assert.equal(r.mainFootWa, 0, `${tag}: main table weekly footer`);
  assert.ok(Math.abs(r.mainFootGrand - r.mainGrandSum) < 0.02, `${tag}: grand total footer ${r.mainFootGrand} != column sum ${r.mainGrandSum}`);
  assert.deepEqual(r.excelNet, r.week4.net, `${tag}: Excel weekly column`);
  // The footer check above passes when a column is left out of every row, so each team's net total is checked on its own
  const addUp = (parts) => Object.fromEntries(Object.entries(parts).map(([eid, list]) => [eid, sum(list)]));
  assert.ok(Object.keys(r.pageTotals).length >= r.teamCount, `${tag}: net totals read for ${Object.keys(r.pageTotals).length} of ${r.teamCount} teams`);
  assert.deepEqual(r.pageTotals, addUp(r.pageParts), `${tag}: page net total = season prize + mini-games + weekly side-pool, for every team`);
  assert.deepEqual(r.excelTotals, addUp(r.excelParts), `${tag}: Excel net total = season prize + mini-games + weekly side-pool, for every team`);
  assert.deepEqual(r.excelTotals, r.pageTotals, `${tag}: Excel and page show the same net totals`);
  assert.equal(sum(Object.values(r.excelNet)), 0, `${tag}: Excel weekly column sums to 0`);
  assert.deepEqual(r.excelHistory, r.week4.weeks.flatMap((wk) => wk.pays.map((p) => [wk.gw, p[2]])), `${tag}: Excel history prizes`);
  assert.ok(r.note.includes('GW 21'), `${tag}: departure note shows the last GW`);

  // Gameweek tab uses the line-up of the selected week
  assert.ok(r.gw20Card.includes(`${lg.teams} ทีม`) && r.gw20Card.includes(String(lg.tiers[0])), `${tag}: GW 20 card keeps the full pool`);
  assert.ok(!r.gw20Leaver.includes('ไม่ลงรายวีค') && r.gw20Leaver.includes(`+${lg.tiers[0]}`), `${tag}: leaver keeps its GW 20 prize badge`);
  assert.ok(r.gw22Card.includes(`${lg.teams - 1} ทีม`) && r.gw22Card.includes(String(lg.reduced[0])), `${tag}: GW 22 card uses the reduced pool`);
}

async function verifyTiesAndSplits(cdp, baseUrl, lg) {
  const tag = `${lg.id} ties`;
  await openLeague(cdp, baseUrl, lg);
  const r = await evalJS(cdp, `(async () => {
    const w = window.__wa; const [a, b, c, d, e, ...rest] = w.ids;
    const same = [6, 6, 5, 4, 3, 2, 2, 1, 0];
    const tail = w.descending(rest, 40);
    // GW 20: full 3-way tie for 3rd
    w.setGw(20, [[a, 90], [b, 80], [c, 70], [d, 70], [e, 70], ...tail]);
    [c, d, e].forEach(x => w.setSquad(x, 20, 8, 5, same));
    // GW 21: full 3-way tie for 1st (shares all three prizes)
    w.setGw(21, [[a, 75], [b, 75], [c, 75], [d, 70], [e, 60], ...tail]);
    [a, b, c].forEach(x => w.setSquad(x, 21, 8, 5, same));
    // GW 22: identical teams, but b's Vice-Captain was subbed out (12 slots vs 11), with a negative score in both
    w.setGw(22, [[a, 66], [b, 66], [c, 50], [d, 49], [e, 48], ...tail]);
    w.setSquad(a, 22, 8, 0, [6, 6, 5, 4, 3, 2, 2, 1, -1]);
    w.setSquad(b, 22, 8, 0, [6, 6, 5, 4, 3, 2, 2, 1, 0, -1], { viceOnBench: true });
    const vecLens = [a, b].map(x => app.getTeamCaptainVcPlayersVector(x, 22).length);
    // GW 23: level on net points, b wins on captain although a has more raw points (hits)
    w.setGw(23, [[a, 66, 8], [b, 66, 0], [c, 50], [d, 49], [e, 48], ...tail]);
    w.setSquad(a, 23, 6, 9, same); w.setSquad(b, 23, 10, 1, same);
    // GW 24: promoted Vice-Captain counts as Captain and Bench Boost counts 15 players
    app.data.squads[a + '_24'] = { chip: null, starting: [{ id: 2, points: 18, raw_points: 9, multiplier: 2, is_vice: true }, ...same.concat(3).map((p, i) => ({ id: 10 + i, points: p, raw_points: p, multiplier: 1 }))], bench: [{ id: 1, points: 0, raw_points: 0, multiplier: 0, is_captain: true }] };
    w.setSquad(b, 24, 8, 5, same, { chip: 'bboost', bench: [12, 1, 0, 0] });
    const promoted = app.getTeamCaptainVcPlayersVector(a, 24); const boosted = app.getTeamCaptainVcPlayersVector(b, 24);

    const ledger = w.ledger();
    const table = async (gw) => {
      app.selectedGW = gw; await app.switchTab('gameweek-view'); app.renderGameweekView();
      return [...document.querySelectorAll('#matchday-table-body tr')].slice(0, 2).map(tr => ({ id: Number(tr.dataset.entryId), rank: tr.cells[0].innerText.trim(), text: tr.innerText.replace(/\\s+/g, ' ') }));
    };
    const notes = async (gw) => {
      await table(gw); const out = [];
      for (let i = 0; i < 24; i++) { app.regenerateLiveNote(); out.push(document.getElementById('current-gw-note-text').textContent); }
      return out;
    };
    const t22 = await table(22); const t23 = await table(23);
    const n22 = await notes(22); const n23 = await notes(23); const n21 = await notes(21);
    return { a, b, ledger, vecLens, promoted, boosted, t22, t23, n21, n22, n23 };
  })()`);

  const weeks = Object.fromEntries(r.ledger.weeks.map((wk) => [wk.gw, wk.pays]));
  const pool = sum(lg.tiers);
  assert.deepEqual(weeks[20].slice(2).map((p) => p[2]), lg.third, `${tag}: 3-way tie for 3rd splits to the satang`);
  assert.equal(sum(weeks[20].map((p) => p[2])), pool, `${tag}: GW 20 pays the exact pool`);
  const first3 = weeks[21].map((p) => p[2]);
  assert.equal(first3.length, 3, `${tag}: 3-way tie for 1st`);
  assert.ok(Math.max(...first3) - Math.min(...first3) < 0.011, `${tag}: 3-way split differs by at most 1 satang (${first3})`);
  assert.equal(sum(first3), pool, `${tag}: GW 21 pays the exact pool`);

  assert.deepEqual(r.vecLens, [11, 12], `${tag}: tie-break lists of different length`);
  const half = (lg.tiers[0] + lg.tiers[1]) / 2;
  assert.deepEqual(weeks[22].slice(0, 2).map((p) => [p[2], p[3]]), [[half, true], [half, true]], `${tag}: an extra 0 slot must not win the tie`);
  assert.deepEqual(r.t22.map((x) => x.rank), ['T1', 'T1'], `${tag}: true joint winners are both T1`);

  assert.deepEqual(weeks[23].slice(0, 2).map((p) => [p[0], p[2]]), [[r.b, lg.tiers[0]], [r.a, lg.tiers[1]]], `${tag}: captain decides GW 23`);
  assert.deepEqual(r.t23.map((x) => [x.id, x.rank]), [[r.b, '1'], [r.a, '2']], `${tag}: Gameweek table order follows the payout`);
  assert.ok(r.t23[0].text.includes(`+${lg.tiers[0]}`) && r.t23[1].text.includes(`+${lg.tiers[1]}`), `${tag}: Gameweek table prize badges`);
  assert.equal(r.ledger.check, 0, `${tag}: zero-sum over 4 tied weeks`);
  assert.equal(r.ledger.netSum, 0, `${tag}: balances sum to 0`);

  assert.deepEqual(r.promoted.slice(0, 2), [18, 0], `${tag}: promoted Vice-Captain counts as Captain, VC slot is 0`);
  assert.equal(r.boosted.length, 15, `${tag}: Bench Boost compares 15 players`);
  assert.equal(r.boosted[2], 12, `${tag}: Bench Boost bench player is ranked with the squad`);

  const money = /หาร|ตังค์/;
  assert.ok(r.n22.some((n) => n.includes('คนละครึ่ง')), `${tag}: commentary may say "half each" on a real 2-way split`);
  assert.ok(!r.n23.some((n) => money.test(n)), `${tag}: commentary must not mention splitting money when the tie-break decided it`);
  assert.ok(r.n21.some((n) => n.includes('หาร 3')) && !r.n21.some((n) => n.includes('คนละครึ่ง')), `${tag}: 3-way split is not "half each"`);
}

// ---------------------------------------------------------------- season prizes

// Gives teams the same season total by changing GW 1, and sets what FPL itself reports for them.
// fpl: { entryId: [rank, fplTotal] }, fplTotal defaults to the new level total.
const SEASON_HELPERS = `
  window.__season = (() => {
    const totals = () => Object.fromEntries(app.getLeaderboardTeams().map(t => [t.entry_id, t.total_points]));
    const prizeIds = () => app.getLeaderboardTeams().filter(t => app.isPrizeEligible(t.entry_id) && !app.isTeamDeparted(t.entry_id)).map(t => Number(t.entry_id));
    const level = (ids, fpl) => {
      const now = totals(); const target = now[ids[0]];
      ids.forEach(eid => {
        app.data.gameweeks['1'].results.find(r => Number(r.entry_id) === eid).net_points += target - now[eid];
        const t = app.data.teams.find(x => Number(x.entry_id) === eid);
        t.rank = fpl[eid][0]; t.total_points = fpl[eid][1] === undefined ? target : fpl[eid][1];
        delete t.fpl_total;
      });
      app.invalidateRenderCache();
    };
    const num = (s) => Number(String(s).replace(/[^0-9.-]/g, '')) || 0;
    const excel = async () => {
      const sheets = {};
      app.ensureXlsxLoaded = async () => true;
      window.XLSX = { utils: { book_new: () => ({}), aoa_to_sheet: a => a, book_append_sheet: (w, s, n) => { sheets[n] = JSON.parse(JSON.stringify(s)); } }, writeFile() {} };
      await app.exportToExcel();
      delete window.XLSX;
      return sheets;
    };
    const showPrizes = async () => { await app.switchTab('prizes-view'); app.prizesHistoryExpanded = true; app.renderPrizesView(); await window.__settle(120); };
    // [rank label, money columns...] per team from the prize table on the page
    const webRows = (tbody, cols) => Object.fromEntries([...document.querySelectorAll('#' + tbody + ' tr')].map(tr => {
      const m = /openTeamModal\\((\\d+)\\)/.exec(tr.innerHTML);
      return m && [m[1], [tr.cells[0].innerText.replace(/\\s+/g, ' ').trim(), ...cols.map(c => num(tr.cells[c].innerText))]];
    }).filter(Boolean));
    const footer = (tbody, col) => num(document.getElementById(tbody).parentElement.tFoot.rows[0].cells[col].innerText);
    return { totals, prizeIds, level, excel, showPrizes, webRows, footer };
  })();
`;

async function openSeason(cdp, baseUrl, id, lang = 'th') {
  await openLeague(cdp, baseUrl, { id }, lang);
  await evalJS(cdp, SEASON_HELPERS);
}

// Shi62: level on points -> FPL's league rank decides; only a true FPL tie (or one FPL has not ranked yet) shares the money.
async function verifyAnnualTies(cdp, baseUrl) {
  const run = async (positions, fplOf) => {
    await openSeason(cdp, baseUrl, '187827');
    return evalJS(cdp, `(async () => {
      const s = window.__season; const ids = ${JSON.stringify(positions)}.map(p => s.prizeIds()[p - 1]);
      const fpl = (${fplOf})(ids); s.level(ids, fpl);
      await s.showPrizes();
      const web = s.webRows('standard-prizes-tbody', [3]);
      const sheet = (await s.excel())['Prize Summary'];
      const xl = Object.fromEntries(sheet.filter(r => Number.isInteger(r[3])).map(r => [r[3], r[5]]));
      const all = s.prizeIds();
      const board = Object.fromEntries(app.getLeaderboardTeams().map(t => [t.entry_id, t.leaderboard_rank]));
      return { ids, web: ids.map(i => web[i]), xl: ids.map(i => xl[i]), webFoot: s.footer('standard-prizes-tbody', 3),
        webAll: all.map(i => web[i][1]), xlAll: all.map(i => xl[i]), board: ids.map(i => board[i]) };
    })()`);
  };
  const money = (r) => r.web.map((w) => w[1]);
  const check = (r, tag, expected) => {
    assert.deepEqual(money(r), expected, `Shi62 ${tag}: page`);
    assert.deepEqual(r.xl, expected, `Shi62 ${tag}: Excel`);
    assert.deepEqual([sum(r.webAll), sum(r.xlAll), r.webFoot], [0, 0, 0], `Shi62 ${tag}: whole league must be exactly 0`);
  };

  let r = await run([1, 2], 'ids => ({ [ids[0]]: [2], [ids[1]]: [1] })');
  check(r, 'FPL splits 1st/2nd', [800, 1000]);
  assert.deepEqual([r.web.map((w) => w[0]), r.board], [['2', '1'], [2, 1]], 'Shi62 ranks follow FPL');

  r = await run([1, 2], 'ids => ({ [ids[0]]: [1], [ids[1]]: [1] })');
  check(r, 'FPL ranks both 1st', [900, 900]);
  assert.ok(r.web.every((w) => /^1 ร่วม/.test(w[0])), 'Shi62 true tie is shown as joint');

  r = await run([5, 6, 7], 'ids => Object.fromEntries(ids.map(i => [i, [5]]))');
  check({ ...r, web: [...r.web].sort((a, b) => b[1] - a[1]), xl: [...r.xl].sort((a, b) => b - a) }, '3-way tie 5th-7th', [66.67, 66.67, 66.66]);
  r = await run([7, 8, 9], 'ids => Object.fromEntries(ids.map(i => [i, [7]]))');
  check({ ...r, web: [...r.web].sort((a, b) => b[1] - a[1]), xl: [...r.xl].sort((a, b) => b - a) }, '3-way tie in the fines', [-233.33, -233.33, -233.34]);

  // Two level with FPL, the third placed below them by FPL
  r = await run([1, 2, 3], 'ids => ({ [ids[0]]: [3], [ids[1]]: [1], [ids[2]]: [1] })');
  check(r, 'partly split by FPL', [600, 900, 900]);

  // Level only on live points: FPL's rank still comes from the old totals, and teams without a rank are not decided either
  r = await run([1, 2], 'ids => ({ [ids[0]]: [1, 1200], [ids[1]]: [2, 1150] })');
  check(r, 'FPL has not ranked the new totals', [900, 900]);
  r = await run([1, 2], 'ids => ({ [ids[0]]: [1], [ids[1]]: [999] })');
  check(r, 'no FPL rank', [900, 900]);

  // Live scoring overwrites total_points but must remember the total FPL ranked
  // (on the season as it really is: the page only holds the squads of the latest Gameweeks)
  await waitForLeagueReady(cdp, `${baseUrl}/187827/`);
  const live = await evalJS(cdp, `(async () => {
    await window.__settle(300);
    const gw = app.multiData.max_gw; const gd = app.data.gameweeks[String(gw)]; gd.data_checked = false;
    const t = app.data.teams.find(x => app.data.squads[x.entry_id + '_' + gw]); const before = t.total_points;
    const players = [...app.data.squads[t.entry_id + '_' + gw].starting, ...app.data.squads[t.entry_id + '_' + gw].bench];
    const elements = players.map(p => ({ id: p.id, stats: { total_points: 1, minutes: 90 } }));
    app.applyLiveElements({ gw, elements, fixtures: [] }, gw);
    return { before, after: t.total_points, kept: t.fpl_total };
  })()`);
  assert.notEqual(live.after, live.before, 'live scoring changed the total');
  assert.equal(live.kept, live.before, 'the total FPL ranked is kept during live scoring');
}

// Overall standings follow FPL for level teams only in the leagues whose rules say so.
async function verifyStandingsFollowFpl(cdp, baseUrl) {
  for (const [id, expected] of [['40700', [2, 1]], ['38491', [2, 1]], ['1101958', [2, 1]], ['5349', [2, 1]], ['675290', [1, 1]]]) {
    await openSeason(cdp, baseUrl, id);
    const r = await evalJS(cdp, `(async () => {
      const s = window.__season; const ids = s.prizeIds().slice(0, 2);
      s.level(ids, { [ids[0]]: [2], [ids[1]]: [1] });
      const board = Object.fromEntries(app.getLeaderboardTeams().map(t => [t.entry_id, t.leaderboard_rank]));
      const overall = (gw) => Object.fromEntries(app.computeGameweekOverallStandings(gw).overallSorted.map(t => [t.entry_id, t.overall_rank]));
      const now = overall(app.multiData.max_gw);
      const xl = Object.fromEntries((await s.excel())['Total Leaderboard'].map(row => [row[3], row[0]]));
      return [board, now, xl].map(m => ids.map(i => m[i]));
    })()`);
    r.forEach((ranks, i) => assert.deepEqual(ranks, expected, `${id}: ${['leaderboard', 'gameweek overall table', 'Excel leaderboard'][i]}`));
  }
}

// Bramann Prize 2: level on points -> FPL's league rank decides, as in Shi62. Prize 1 (settled after GW 18) keeps its own split.
async function verifyBramannTies(cdp, baseUrl) {
  const run = async (positions, fplOf, lang = 'th') => {
    await openSeason(cdp, baseUrl, '5349', lang);
    return evalJS(cdp, `(async () => {
      const s = window.__season; const all = s.prizeIds(); const ids = ${JSON.stringify(positions)}.map(p => all[p - 1]);
      s.level(ids, (${fplOf})(ids));
      await s.showPrizes();
      const web = s.webRows('bramann-prizes-tbody', [3, 4]);
      const sheet = (await s.excel())['Prize Summary'];
      const xl = Object.fromEntries(sheet.filter(row => Number.isInteger(row[3])).map(row => [row[3], [row[0], row[5], row[6]]]));
      return { web: ids.map(i => web[i]), xl: ids.map(i => xl[i]), webAll: all.map(i => web[i]), xlAll: all.map(i => xl[i]),
        foot: [3, 4].map(c => s.footer('bramann-prizes-tbody', c)) };
    })()`);
  };
  const check = (r, tag, money, labels, xlLabels) => {
    assert.deepEqual(r.web.map((w) => w[2]), money, `Bramann Prize 2 ${tag}: page`);
    assert.deepEqual(r.xl.map((x) => x[2]), money, `Bramann Prize 2 ${tag}: Excel`);
    assert.deepEqual(r.web.map((w) => w[0]), labels, `Bramann Prize 2 ${tag}: rank labels on the page`);
    assert.deepEqual(r.xl.map((x) => x[0]), xlLabels, `Bramann Prize 2 ${tag}: rank labels in Excel`);
    assert.deepEqual(r.webAll.map((w) => w.slice(1)), r.xlAll.map((x) => x.slice(1)), `Bramann Prize 2 ${tag}: page equals Excel`);
    assert.deepEqual([...[1, 2].map((c) => sum(r.webAll.map((w) => w[c]))), ...r.foot], [4500, 5000, 4500, 5000], `Bramann Prize 2 ${tag}: totals`);
  };
  const swapped = 'ids => ({ [ids[0]]: [2], [ids[1]]: [1] })';

  let r = await run([1, 2], swapped);
  check(r, 'FPL splits 1st/2nd', [800, 1000], ['2', '1'], ['อันดับ 2', 'อันดับ 1']);
  r = await run([1, 2], swapped, 'en');
  check(r, 'FPL splits 1st/2nd (EN)', [800, 1000], ['2', '1'], ['Rank 2', 'Rank 1']);
  r = await run([3, 4], 'ids => ({ [ids[0]]: [4], [ids[1]]: [3] })');
  check(r, 'paid and unpaid place', [0, 700], ['4', '3'], ['อันดับ 4', 'อันดับ 3']);
  r = await run([1, 2], 'ids => ({ [ids[0]]: [1], [ids[1]]: [1] })');
  check(r, 'FPL ranks both 1st', [900, 900], ['T1', 'T1'], ['อันดับ 1 (ร่วม)', 'อันดับ 1 (ร่วม)']);
  r = await run([1, 2, 3], 'ids => ({ [ids[0]]: [3], [ids[1]]: [1], [ids[2]]: [1] })');
  check(r, 'partly split by FPL', [700, 900, 900], ['3', 'T1', 'T1'], ['อันดับ 3', 'อันดับ 1 (ร่วม)', 'อันดับ 1 (ร่วม)']);
  r = await run([1, 2], 'ids => ({ [ids[0]]: [1, 1200], [ids[1]]: [2, 1150] })');
  check(r, 'FPL has not ranked the new totals', [900, 900], ['T1', 'T1'], ['อันดับ 1 (ร่วม)', 'อันดับ 1 (ร่วม)']);

  // Before the season starts nobody is paid and nobody is joint
  await openSeason(cdp, baseUrl, '5349');
  const empty = await evalJS(cdp, `(() => {
    const teams = [3, 1, 2].map(i => ({ entry_id: i, fpl_rank: i, p2_points: 0 }));
    app.assignBramannPrize2(teams, { 1: 1000, 2: 800 });
    return teams.map(t => [t.p2_amt, t.p2_rank, t.p2_joint]);
  })()`);
  assert.deepEqual(empty, [[0, 3, false], [0, 1, false], [0, 2, false]], 'Bramann Prize 2: no scores yet');
}

// Bramann: leaving before the end of GW 38 costs Prize 2 (teams below move up), never Prize 1.
async function verifyBramannDeparture(cdp, baseUrl) {
  for (const lang of ['th', 'en']) {
    await openSeason(cdp, baseUrl, '5349', lang);
    const r = await evalJS(cdp, `(async () => {
      const w = window.__wa; const s = window.__season; const ids = s.prizeIds(); const leaver = ids[2];
      const last = app.multiData.max_gw;
      const snap = async () => {
        await s.showPrizes();
        const sheet = (await s.excel())['Prize Summary'];
        return { web: s.webRows('bramann-prizes-tbody', [3, 4]), foot: [3, 4].map(c => s.footer('bramann-prizes-tbody', c)),
          order: [...document.querySelectorAll('#bramann-prizes-tbody tr')].map(tr => (/openTeamModal\\((\\d+)\\)/.exec(tr.innerHTML) || [])[1]).filter(Boolean).map(Number),
          leaverText: [...document.querySelectorAll('#bramann-prizes-tbody tr')].find(tr => tr.innerHTML.includes('openTeamModal(' + leaver + ')')).innerText,
          xl: Object.fromEntries(sheet.filter(row => Number.isInteger(row[3])).map(row => [row[3], [row[0], row[5], row[6]]])) };
      };
      const before = await snap();
      w.leave(leaver, last);
      const left = await snap();
      w.setGw(last + 1, ids.filter(i => i !== leaver).map(i => [i, 50]));
      const nextGw = await snap();
      app.data.departed_teams[leaver].last_gw = 38;
      const afterSeason = await snap();
      return { ids, leaver, last, before, left, nextGw, afterSeason };
    })()`);
    const tag = `Bramann ${lang}`;
    const tiers = { 1: 1000, 2: 800, 3: 700, 7: 700, 8: 500, 9: 400, 13: 400, 14: 300, 15: 200 };
    assert.deepEqual(r.before.web[r.leaver].slice(1), [500, 700], `${tag}: 3rd place holds Prize 1 and Prize 2 before leaving`);
    for (const [name, snap] of [[`left after GW ${r.last}`, r.left], [`GW ${r.last + 1} played`, r.nextGw]]) {
      const rest = r.ids.filter((i) => i !== r.leaver);
      assert.deepEqual(snap.web[r.leaver].slice(1), [500, 0], `${tag} ${name}: leaver keeps Prize 1, loses Prize 2`);
      rest.forEach((eid, i) => {
        assert.equal(snap.web[eid][2], tiers[i + 1] || 0, `${tag} ${name}: Prize 2 of new rank ${i + 1}`);
        assert.equal(snap.web[eid][0], String(i + 1), `${tag} ${name}: rank label ${i + 1}`);
      });
      r.ids.forEach((eid) => {
        assert.equal(snap.web[eid][1], r.before.web[eid][1], `${tag} ${name}: Prize 1 must not change`);
        assert.deepEqual(snap.xl[eid].slice(1), snap.web[eid].slice(1), `${tag} ${name}: Excel equals the page`);
      });
      assert.deepEqual(snap.foot, [4500, 5000], `${tag} ${name}: totals stay 4,500 and 5,000`);
      assert.equal(snap.order.indexOf(r.leaver), rest.length, `${tag} ${name}: leaver is listed below the ranked teams`);
      assert.ok(snap.leaverText.includes(lang === 'en' ? `Left (GW ${r.last})` : `ออกจากลีก (GW ${r.last})`), `${tag} ${name}: departed badge`);
      assert.equal(snap.xl[r.leaver][0], lang === 'en' ? 'Left League' : 'ออกจากลีกแล้ว', `${tag} ${name}: Excel label`);
    }
    assert.equal(sum(Object.values(r.afterSeason.web).map((w) => w[2])), 5000, `${tag}: total after the season`);
    assert.notEqual(r.afterSeason.xl[r.leaver][0], lang === 'en' ? 'Left League' : 'ออกจากลีกแล้ว', `${tag}: leaving after GW 38 keeps the place`);
  }
}

// A finished Gameweek that FPL has not confirmed yet must not be labelled final next to prize money.
async function verifyUnconfirmedLabels(cdp, baseUrl) {
  for (const lang of ['th', 'en']) {
    const pending = lang === 'en' ? 'Pending Check' : 'รอ FPL ยืนยัน';
    const final = lang === 'en' ? 'Final' : 'จบการแข่งขัน';
    for (const id of ['187827', '5349']) {
      await openSeason(cdp, baseUrl, id, lang);
      const r = await evalJS(cdp, `(async () => {
        const w = window.__wa; const s = window.__season;
        w.setGw(20, w.descending(w.ids)); w.setGw(21, w.descending(w.ids)); app.data.gameweeks['21'].data_checked = false;
        const cards = async () => { await s.showPrizes(); return [...document.querySelectorAll('#weekly-addon-history-grid > div')].map(c => c.innerText.split('\\n').slice(0, 2).join('|')); };
        const sheets = await s.excel();
        const out = { cards: await cards(), history: sheets['Prize Summary'].filter(row => /^GW 2[01]$/.test(String(row[0]))).map(row => [row[0], row[8]]),
          gw: Object.fromEntries(Object.values(sheets).flat().filter(row => /^(GW )?(20|21)$/.test(String(row[0])) && row.length > 12).map(row => [String(row[0]).replace('GW ', ''), row[1]])) };
        app.data.gameweeks['21'].data_checked = true;
        out.confirmed = await cards();
        return out;
      })()`);
      assert.ok(r.cards[0].includes('21') && r.cards[0].includes(pending), `${id} ${lang}: GW 21 card is pending, got ${r.cards[0]}`);
      assert.ok(r.cards[1].includes(final) && !r.cards[1].includes(pending), `${id} ${lang}: GW 20 card is final`);
      assert.ok(r.confirmed.every((c) => c.includes(final) && !c.includes(pending)), `${id} ${lang}: final once FPL confirms`);
      const mark = lang === 'en' ? 'pending FPL check' : 'รอ FPL ยืนยัน';
      r.history.forEach(([gw, status]) => assert.equal(String(status).includes(mark), gw === 'GW 21', `${id} ${lang}: Excel history status ${gw} ${status}`));
      assert.equal(r.history.length, 6, `${id} ${lang}: Excel history rows`);
      assert.ok(r.gw['21'].includes(mark) && !r.gw['20'].includes(mark), `${id} ${lang}: Excel gameweek sheet status`);
    }
    for (const id of ['40700', '38491', '1101958', '438691']) {
      // A league that pays by rounds marks a round, and only when its last Gameweek is over
      const latest = Math.min(MAX_GW, 19);
      const last = CONFIG[id].features.has_settlement_phases
        ? Math.max(0, ...CONFIG[id].settlement_phases.map((p) => Number(p.gws.match(/(\d+)$/)[1])).filter((gw) => gw <= latest)) : latest;
      if (!last) { skip(`${id}: no round has ended yet, so its pending label was not checked`); continue; }
      await openSeason(cdp, baseUrl, id, lang);
      const counts = await evalJS(cdp, `(async () => {
        const s = window.__season; const main = () => document.getElementById('prizes-main-content').innerText.split('${pending}').length - 1;
        const last = '${last}'; app.data.gameweeks[last].is_finished = true;
        for (let g = app.multiData.max_gw; g > ${last}; g--) delete app.data.gameweeks[String(g)];
        app.multiData.max_gw = ${last};
        app.data.gameweeks[last].data_checked = true; await s.showPrizes(); const before = main();
        app.data.gameweeks[last].data_checked = false; await s.showPrizes();
        return [before, main()];
      })()`);
      assert.deepEqual(counts, [0, 1], `${id} ${lang}: only the unconfirmed week is marked pending`);
    }
  }
}

// Leagues without the side-pool keep their whole-baht rounding.
async function verifyOtherLeagueRounding(cdp, baseUrl) {
  await waitForLeagueReady(cdp, `${baseUrl}/1101958/`);
  const prizes = await evalJS(cdp, `app.calculateWeeklyTierPrizes([1, 2, 3].map(id => ({ entry_id: id, team_name: 'T' + id, net_points: 50, points: 50 })), [220], 1, { tieBreakerMode: null }).map(p => p.prize)`);
  assert.deepEqual(prizes, [74, 73, 73], 'Other leagues must keep whole-baht splits');
}

async function verifyLayout(cdp, baseUrl, lg, dev) {
  for (const lang of ['th', 'en']) {
    await openLeague(cdp, baseUrl, lg, lang);
    await evalJS(cdp, `(async () => {
      if (document.documentElement.classList.contains('dark') !== ${lang === 'th'}) app.toggleTheme();
      const w = window.__wa; const ids = w.ids; const same = [6, 6, 5, 4, 3, 2, 2, 1, 0];
      w.setGw(20, w.descending(ids)); w.leave(ids[0], 20);
      app.data.gameweeks['20'].data_checked = false;
      w.setGw(21, [[ids[1], 90], [ids[2], 80], [ids[3], 70], [ids[4], 70], [ids[5], 70], ...w.descending(ids.slice(6), 40)]);
      [3, 4, 5].forEach(i => w.setSquad(ids[i], 21, 8, 5, same));
      await app.switchTab('prizes-view'); await window.__settle(100);
    })()`);
    await assertNoOverflow(cdp, `${dev.name} ${lg.id} ${lang} prizes with departure`);
    await evalJS(cdp, `(async () => { app.selectedGW = 21; await app.switchTab('gameweek-view'); app.renderGameweekView(); await window.__settle(100); })()`);
    await assertNoOverflow(cdp, `${dev.name} ${lg.id} ${lang} gameweek with satang split`);
  }
}

async function main() {
  const { srv, port } = await startStaticServer(WORKSPACE);
  const baseUrl = `http://127.0.0.1:${port}`;
  const cdpPort = 10300 + Math.floor(Math.random() * 400);
  const tmpProfile = fs.mkdtempSync('/tmp/cdp-weekly-addon-');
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
    await watchPage(cdp);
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

    await setDevice(cdp, DEVICES[0]);
    for (const lg of LEAGUES) {
      console.log(`Testing weekly side-pool money rules for league ${lg.id}...`);
      await verifyDepartureAndJoin(cdp, baseUrl, lg);
      await verifyTiesAndSplits(cdp, baseUrl, lg);
    }
    await verifyOtherLeagueRounding(cdp, baseUrl);
    console.log('Testing season prizes (FPL tie-break, satang splits, Bramann departures, unconfirmed weeks)...');
    await verifyAnnualTies(cdp, baseUrl);
    await verifyStandingsFollowFpl(cdp, baseUrl);
    await verifyBramannTies(cdp, baseUrl);
    await verifyBramannDeparture(cdp, baseUrl);
    await verifyUnconfirmedLabels(cdp, baseUrl);
    for (const dev of DEVICES) {
      await setDevice(cdp, dev);
      for (const lg of LEAGUES) await verifyLayout(cdp, baseUrl, lg, dev);
    }

    assert.equal(errors.length, 0, `CDP Errors: ${errors.join(' | ')}`);
    console.log('✅ WEEKLY SIDE-POOL & SEASON PRIZE RULES PASSED (departures, joins, ties, satang splits, tables, Excel, 4 devices)!');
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
