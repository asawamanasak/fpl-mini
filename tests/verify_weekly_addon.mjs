import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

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

const LEAGUES = [
  { id: '187827', teams: 11, tiers: [550, 330, 220], reduced: [500, 300, 200], third: [73.34, 73.33, 73.33], tbody: 'standard-prizes-tbody' },
  { id: '5349', teams: 13, tiers: [650, 390, 260], reduced: [600, 360, 240], third: [86.67, 86.67, 86.66], tbody: 'bramann-prizes-tbody' },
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

async function openLeague(cdp, baseUrl, lg, lang = 'th') {
  await waitForLeagueReady(cdp, `${baseUrl}/${lg.id}/`);
  await evalJS(cdp, `(async () => { await new Promise(r => setTimeout(r, 300)); app.setLanguage('${lang}'); app.prizesSearchQuery = ''; app.prizesFilterMode = 'all'; ${PAGE_HELPERS} })()`);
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
    await new Promise(res => setTimeout(res, 150));
    const num = (s) => Number(String(s).replace(/[^0-9.+-]/g, '').replace('+', '') || 0);
    const sideRows = [...document.querySelectorAll('#weekly-addon-tbody tr')].map(tr => [...tr.cells].map(c => c.innerText.trim()));
    const foot = [...document.querySelector('#weekly-addon-tbody').parentElement.tFoot.rows[0].cells].map(c => c.innerText.trim());
    const mainTable = document.getElementById('${lg.tbody}').parentElement;
    const waCol = [...mainTable.tHead.rows[0].cells].findIndex(c => /รายวีค/.test(c.innerText));
    const mainNet = {};
    [...document.querySelectorAll('#${lg.tbody} tr')].forEach(tr => {
      const m = /openTeamModal\\((\\d+)\\)/.exec(tr.innerHTML); if (m) mainNet[m[1]] = num(tr.cells[waCol].innerText);
    });
    const mainFootWa = num(mainTable.tFoot.rows[0].cells[waCol].innerText);
    const mainFootGrand = num(mainTable.tFoot.rows[0].cells[mainTable.tFoot.rows[0].cells.length - 1].innerText);
    const mainGrandSum = [...document.querySelectorAll('#${lg.tbody} tr')].reduce((s, tr) => s + num(tr.cells[tr.cells.length - 1].innerText), 0);
    const note = (document.getElementById('weekly-addon-departure-note') || {}).innerText || '';
    const sheet = await w.excel();
    const hdr = sheet.find(row => row.some(c => /^รายวีค GW20-38/.test(String(c))));
    const xCol = hdr.findIndex(c => /^รายวีค GW20-38/.test(String(c)));
    const excelNet = {};
    sheet.forEach(row => { if (Number.isInteger(row[3]) && typeof row[xCol] === 'number') excelNet[row[3]] = row[xCol]; });
    const excelHistory = sheet.filter(row => /^GW 2[0-9]$/.test(String(row[0]))).map(row => [Number(row[0].slice(3)), row[6]]);
    app.selectedGW = 20; await app.switchTab('gameweek-view'); app.renderGameweekView();
    const gw20Card = document.getElementById('gw-weekly-addon-spotlight').innerText;
    const gw20Leaver = [...document.querySelectorAll('#matchday-table-body tr')].find(tr => tr.dataset.entryId === String(leaver)).innerText;
    app.selectedGW = 22; app.renderGameweekView();
    const gw22Card = document.getElementById('gw-weekly-addon-spotlight').innerText;
    return { ids, leaver, joiner, before, afterLeave, week3, week4, sideRows, foot, mainNet, mainFootWa, mainFootGrand, mainGrandSum, note, excelNet, excelHistory, gw20Card, gw20Leaver, gw22Card };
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
      w.setGw(21, [[ids[1], 90], [ids[2], 80], [ids[3], 70], [ids[4], 70], [ids[5], 70], ...w.descending(ids.slice(6), 40)]);
      [3, 4, 5].forEach(i => w.setSquad(ids[i], 21, 8, 5, same));
      await app.switchTab('prizes-view'); await new Promise(r => setTimeout(r, 100));
    })()`);
    await assertNoOverflow(cdp, `${dev.name} ${lg.id} ${lang} prizes with departure`);
    await evalJS(cdp, `(async () => { app.selectedGW = 21; await app.switchTab('gameweek-view'); app.renderGameweekView(); await new Promise(r => setTimeout(r, 100)); })()`);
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
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', 'about:blank',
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

    await setDevice(cdp, DEVICES[0]);
    for (const lg of LEAGUES) {
      console.log(`Testing weekly side-pool money rules for league ${lg.id}...`);
      await verifyDepartureAndJoin(cdp, baseUrl, lg);
      await verifyTiesAndSplits(cdp, baseUrl, lg);
    }
    await verifyOtherLeagueRounding(cdp, baseUrl);
    for (const dev of DEVICES) {
      await setDevice(cdp, dev);
      for (const lg of LEAGUES) await verifyLayout(cdp, baseUrl, lg, dev);
    }

    assert.equal(errors.length, 0, `CDP Errors: ${errors.join(' | ')}`);
    console.log('✅ WEEKLY SIDE-POOL MONEY RULES PASSED (departures, joins, ties, satang splits, tables, Excel, 4 devices)!');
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
