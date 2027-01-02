// Order flow: amounts, slips, the 99-amount queue, retention, emails and onboarding, on the local staging Worker.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { jwks, playJob } from './fixtures/private_job.mjs';
import { adminKey, assertPortsFree } from './fixtures/local_worker.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = path.join(ROOT, 'workers');
const PORT = 8787;
const MOCK_PORT = 8791; // also in tests/fixtures/order_worker_entry.mjs
const BASE = `http://127.0.0.1:${PORT}`;
const SITE = 'http://127.0.0.1:8000';
const PASSKEY = adminKey();
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- mock of every outside service
const emails = [];
const mock = { fplDown: false, teams: 10, slip: { code: 1009 }, slipOk: false, dispatches: [], siteUp: true };

function startMock() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };
    if (req.url.startsWith('/fantasy.premierleague.com/')) {
      if (mock.fplDown) return json(503, {});
      const lid = (/leagues-classic\/(\d+)/.exec(req.url) || [])[1];
      if (lid === '999999999') return json(404, {});
      return json(200, {
        league: { id: Number(lid), name: `Mock League ${lid}` },
        standings: { has_next: false, results: Array.from({ length: mock.teams }, (_, i) => ({ entry: i + 1 })) },
        new_entries: { has_next: false, results: [] },
      });
    }
    if (req.url.startsWith('/api.resend.com/')) {
      emails.push(JSON.parse(body));
      return json(200, { id: 'mock' });
    }
    if (req.url.startsWith('/token.actions.githubusercontent.com/')) return json(200, jwks);
    if (req.url.startsWith('/slip.mock/')) return json(mock.slipOk ? 200 : 400, mock.slip);
    if (req.url.startsWith('/api.github.com/') && req.url.endsWith('/dispatches')) {
      mock.dispatches.push(JSON.parse(body));
      return json(204);
    }
    if (req.url.startsWith('/api.github.com/')) {
      return json(200, { path: '.github/workflows/private_leagues.yml', status: 'in_progress', conclusion: null, html_url: 'https://github.com/x/y/actions/runs/1' });
    }
    if (req.url.startsWith('/127.0.0.1:8000/config/')) return json(200, { 555001: { visibility: 'showcase', status: 'active' } });
    if (req.url.startsWith('/127.0.0.1:8000/')) return json(mock.siteUp ? 200 : 404, {});
    return json(404, {});
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server));
  });
}

// ---------------------------------------------------------------- helpers
let ipSeq = 0;
const nextIp = () => `203.0.113.${(ipSeq = (ipSeq % 250) + 1)}`;
let leagueSeq = 700000;
const nextLeague = () => String((leagueSeq += 1));
let adminCookie = '';

async function call(pathname, { method = 'POST', body, ip = nextIp(), headers = {} } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { Origin: SITE, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function sql(text, ...binds) {
  const res = await fetch(`${BASE}/__test/sql`, { method: 'POST', body: JSON.stringify({ sql: text, binds }) });
  const out = await res.json();
  if (out.error) throw new Error(`SQL: ${out.error}\n${text}`);
  return out.results;
}
const rowOf = async (oid) => (await sql('SELECT * FROM league_orders WHERE order_id = ?', oid))[0];
const order = (over = {}, ip) => call('/api/public/orders', {
  ip, body: { league_id: nextLeague(), email: `c${leagueSeq}@example.com`, currency: 'THB', team_tier: 'tier1', lang: 'th', ...over },
});
async function newOrder(over = {}) {
  const r = await order(over);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}
const slip = (o, data = PNG, ip) => call('/api/public/orders/slip', { ip, body: { order_id: o.order_id, token: o.token, slip_data_url: data } });
const status = (o) => call(`/api/public/orders/status?order=${o.order_id}`, { method: 'GET', headers: { 'X-Order-Token': o.token } });
const admin = (action, o, extra = {}) => call('/api/admin/orders/action', {
  headers: { Cookie: adminCookie, Origin: BASE }, body: { order_id: o.order_id, action, ...extra },
});
const onboard = (o, extra = {}) => call('/api/admin/auto-onboard', {
  headers: { Cookie: adminCookie, Origin: BASE }, body: { order_id: o.order_id, params: { league_id: o.league_id }, ...extra },
});
const adminList = async () => (await call('/api/admin/orders', { method: 'GET', headers: { Cookie: adminCookie, Origin: BASE } })).json;
const mailsTo = (to) => emails.filter((m) => m.to[0] === to);
const lifetime = async (metric) => Number((await sql('SELECT val FROM telemetry_counters WHERE metric = ?', `lifetime:${metric}`))[0]?.val || 0);
const hoursFromNow = (h) => new Date(Date.now() + h * 3600000).toISOString();
const setExpiry = (o, h) => sql('UPDATE league_orders SET expires_at = ? WHERE order_id = ?', hoursFromNow(h), o.order_id);
const wipe = async () => { await sql('DELETE FROM league_orders'); await sql('DELETE FROM private_leagues'); await sql('DELETE FROM private_league_jobs'); await sql('DELETE FROM rate_limit_buckets'); emails.length = 0; };

// Reads a PromptPay QR text the way a bank app does, including its checksum
function readPromptPay(payload) {
  let crc = 0xffff;
  for (const ch of payload.slice(0, -4)) {
    crc ^= ch.charCodeAt(0) << 8;
    for (let i = 0; i < 8; i += 1) crc = ((crc & 0x8000) ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  assert.equal(payload.slice(-4).toUpperCase(), crc.toString(16).toUpperCase().padStart(4, '0'), 'QR checksum');
  const tags = {};
  for (let i = 0; i < payload.length;) {
    const len = Number(payload.slice(i + 2, i + 4));
    tags[payload.slice(i, i + 2)] = payload.slice(i + 4, i + 4 + len);
    i += 4 + len;
  }
  return tags;
}

let passed = 0;
async function test(name, fn) {
  await wipe();
  Object.assign(mock, { fplDown: false, teams: 10, slip: { code: 1009 }, slipOk: false, dispatches: [], siteUp: true });
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

// The database as it was before this change: old slot index, no review_flags column
function writeOldDatabase(persistDir) {
  const oldIndex = `CREATE UNIQUE INDEX idx_league_orders_active_satang ON league_orders (amount_satang)
    WHERE currency = 'THB' AND amount_satang >= 50001 AND status IN ('awaiting_payment', 'slip_submitted', 'rejected', 'expired');`;
  const schema = fs.readFileSync(path.join(WORKERS_DIR, 'schema.sql'), 'utf8')
    .replace(/\n\s*review_flags[^\n]*/, '')
    .replace(/CREATE UNIQUE INDEX IF NOT EXISTS idx_league_orders_pending_satang[\s\S]*?DROP INDEX IF EXISTS idx_league_orders_active_satang;/, oldIndex);
  assert.ok(!schema.includes('review_flags') && !schema.includes('pending_satang') && schema.includes(oldIndex));
  const file = path.join(persistDir, 'old.sql');
  fs.writeFileSync(file, `${schema}
    INSERT INTO league_orders (order_id, access_token_hash, league_id, customer_email, amount_satang, currency, status, slip_data_url, slip_uploaded_at, expires_at) VALUES
      ('FPL-OLD-WAIT', 'h1', '800001', 'a@example.com', 50001, 'THB', 'awaiting_payment', NULL, NULL, '${hoursFromNow(5)}'),
      ('FPL-OLD-SLIP', 'h2', '800002', 'b@example.com', 50002, 'THB', 'slip_submitted', '${PNG}', '${hoursFromNow(-1)}', '${hoursFromNow(5)}'),
      ('FPL-OLD-REJ', 'h3', '800003', 'c@example.com', 50003, 'THB', 'rejected', '${PNG}', '${hoursFromNow(-90)}', '${hoursFromNow(-72)}'),
      ('FPL-OLD-PAID', 'h4', '800004', 'd@example.com', 50004, 'THB', 'paid', '${PNG}', '${hoursFromNow(-90)}', '${hoursFromNow(-72)}');
  `);
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'fpl-database-staging', '--local', '--env', 'staging', '--persist-to', persistDir, `--file=${file}`], { cwd: WORKERS_DIR, stdio: 'pipe' });
}

async function run() {
  console.log('\n=== Database upgrade ===');
  {
    const list = await adminList();
    assert.equal(list.success, true, JSON.stringify(list));
    const idx = (await sql("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%satang'")).map((r) => r.name);
    assert.deepEqual(idx, ['idx_league_orders_pending_satang']);
    const kept = (await sql('SELECT order_id, review_flags, slip_data_url FROM league_orders ORDER BY amount_satang'));
    assert.deepEqual(kept.map((r) => r.order_id), ['FPL-OLD-WAIT', 'FPL-OLD-SLIP', 'FPL-OLD-REJ', 'FPL-OLD-PAID'], 'the upgrade must not delete any order');
    assert.equal(kept[2].slip_data_url, PNG, 'a 3-day-old rejected slip is still there');
    const again = await adminList();
    assert.equal(again.success, true);
    console.log('  [PASS] old slot index replaced, every old order and slip kept');
  }

  console.log('\n=== Orders and amounts ===');
  await test('QR asks for exactly the amount of the order', async () => {
    const o = await newOrder();
    assert.ok(o.amount_satang > 50000 && o.amount_satang <= 50099);
    const tags = readPromptPay(o.promptpay_payload);
    assert.equal(tags['54'], (o.amount_satang / 100).toFixed(2));
    assert.equal(tags['53'], '764');
    const st = await status(o);
    assert.equal(readPromptPay(st.json.promptpay_payload)['54'], (o.amount_satang / 100).toFixed(2));
    assert.match(mailsTo(st.json.customer_email)[0].text, new RegExp((o.amount_satang / 100).toFixed(2).replace('.', '\\.')));
  });
  await test('USD and large leagues become quotes without a QR or a PromptPay amount', async () => {
    const usd = await newOrder({ currency: 'USD', lang: 'en' });
    assert.deepEqual([usd.status, usd.amount_satang, usd.promptpay_payload], ['quote_requested', 1900, '']);
    mock.teams = 31;
    const big = await newOrder();
    assert.deepEqual([big.status, big.plan, big.amount_satang, big.promptpay_payload], ['quote_requested', 'tier2_quote', 0, '']);
    assert.equal(emails.filter((m) => m.subject.startsWith('[NEW QUOTE]')).length, 2);
  });
  await test('demo leagues are refused, also those only known from the config', async () => {
    for (const lid of ['40700', '675290', '38491', '1101958', '438691', '187827', '5349', '567387', '139836', '555001']) {
      const r = await order({ league_id: lid, lang: 'en' });
      assert.deepEqual([r.status, r.json.code], [409, 'showcase_league'], lid);
    }
    assert.equal((await sql('SELECT COUNT(*) AS n FROM league_orders'))[0].n, 0);
  });
  await test('typos and FPL outages do not use up the daily orders', async () => {
    const ip = nextIp();
    mock.fplDown = true;
    assert.equal((await order({}, ip)).json.code, 'preview_unavailable');
    assert.equal((await order({ league_id: 'abc', lang: 'en' }, ip)).json.error, 'Please enter your numeric FPL League ID.');
    assert.equal((await order({ email: 'nope', lang: 'en' }, ip)).json.error, 'Please enter a valid email address.');
    assert.equal((await sql("SELECT COUNT(*) AS n FROM rate_limit_buckets WHERE bucket_key LIKE 'public_orders_%'"))[0].n, 0);
    mock.fplDown = false;
    assert.equal((await order({}, ip)).status, 201);
  });
  await test('the daily limit message follows the language', async () => {
    const ip = nextIp();
    await order({}, ip);
    await sql("UPDATE rate_limit_buckets SET count = 99 WHERE bucket_key LIKE 'public_orders_daily%'");
    const en = await order({ lang: 'en' }, ip);
    assert.deepEqual([en.status, /daily order limit/.test(en.json.error)], [429, true]);
    assert.match((await order({}, ip)).json.error, /โควตา/);
  });

  console.log('\n=== The 99 transfer amounts ===');
  await test('every address of one IPv6 /64 counts as the same visitor', async () => {
    const codes = [];
    for (let i = 1; i <= 6; i += 1) codes.push((await order({}, `2001:db8:1:2:${i}::${i}`)).status);
    assert.deepEqual(codes, [201, 201, 201, 201, 429, 429]);
    assert.equal((await order({}, '2001:db8:1:3::1')).status, 201);
  });
  const fill = async (n, state, expH, from = 1) => {
    const tuples = [];
    for (let i = from; i < from + n; i += 1) {
      tuples.push(`('FPL-FILL-${i}', 'x', '${900000 + i}', 'f${i}@example.com', ${50000 + i}, 'THB', '${state}', '${hoursFromNow(expH + i / 1000)}')`);
    }
    await sql(`INSERT INTO league_orders (order_id, access_token_hash, league_id, customer_email, amount_satang, currency, status, expires_at) VALUES ${tuples.join(',')}`);
  };
  await test('the admin is warned once when more than 70 amounts are in use', async () => {
    await fill(69, 'awaiting_payment', 5);
    await newOrder();
    await sleep(300);
    const alerts = () => emails.filter((m) => m.subject.startsWith('[ORDER ALERT]')).length;
    assert.equal(alerts(), 0, '70 in use: no warning yet');
    await newOrder();
    await newOrder();
    await sleep(500);
    assert.equal(alerts(), 1);
    const st = (await adminList()).stats;
    assert.deepEqual([st.satang_slots_held, st.satang_slots_total], [72, 99]);
  });
  await test('a full queue answers 503 without using the quota, and expired orders free their amount', async () => {
    await fill(99, 'awaiting_payment', 5);
    const ip = nextIp();
    assert.equal((await order({}, ip)).status, 503);
    assert.equal((await sql("SELECT COALESCE(SUM(count), 0) AS n FROM rate_limit_buckets WHERE bucket_key LIKE 'public_orders_%'"))[0].n, 0);
    await sql('UPDATE league_orders SET expires_at = ? WHERE amount_satang IN (50007, 50042)', hoursFromNow(-1));
    await sql('UPDATE league_orders SET expires_at = ? WHERE amount_satang = 50042', hoursFromNow(-9));
    const o = await newOrder();
    assert.equal(o.amount_satang, 50042, 'the amount that expired first is reused first');
  });
  await test('rejected orders kept as evidence do not fill the queue', async () => {
    await fill(99, 'rejected', -72);
    assert.equal((await adminList()).stats.satang_slots_held, 0);
    await newOrder();
    assert.equal((await sql("SELECT COUNT(*) AS n FROM league_orders WHERE status = 'rejected'"))[0].n, 99);
  });
  await test('a late slip for a reused amount is kept and flagged, and a rejection gives a new amount', async () => {
    const late = await newOrder();
    await setExpiry(late, -2);
    const email = (await rowOf(late.order_id)).customer_email;
    await sql("UPDATE league_orders SET status = 'expired' WHERE order_id = ?", late.order_id);
    await sql(`INSERT INTO league_orders (order_id, access_token_hash, league_id, customer_email, amount_satang, currency, status, expires_at)
      VALUES ('FPL-TWIN', 'x', '910000', 't@example.com', ?, 'THB', 'awaiting_payment', ?)`, late.amount_satang, hoursFromNow(5));
    assert.equal((await slip(late)).json.status, 'slip_submitted');
    assert.match((await rowOf(late.order_id)).review_flags, /amount_reused/);
    const rej = await admin('reject', late, { admin_note: 'no transfer found' });
    assert.equal(rej.json.amount_reissued, true, JSON.stringify(rej.json));
    const st = await status(late);
    assert.notEqual(st.json.amount_satang, late.amount_satang);
    assert.equal(readPromptPay(st.json.promptpay_payload)['54'], (st.json.amount_satang / 100).toFixed(2));
    assert.match(mailsTo(email).at(-1).text, /ไม่ต้องโอนซ้ำ/);
    // The customer had already paid the first amount: the provider calls that a wrong amount, the admin decides
    mock.slip = { code: 1013 };
    assert.equal((await slip(late)).json.status, 'slip_submitted');
  });

  console.log('\n=== Slips ===');
  await test('a wrong file type or an oversized file is refused and nothing is stored', async () => {
    const o = await newOrder();
    assert.equal((await slip(o, 'data:application/pdf;base64,AAAA')).status, 400);
    assert.equal((await slip(o, 'data:image/svg+xml;base64,AAAA')).status, 400);
    assert.equal((await slip(o, `data:image/png;base64,${'A'.repeat(390000)}`)).status, 400);
    assert.equal((await slip(o, `data:image/png;base64,${'A'.repeat(470000)}`)).status, 413);
    assert.equal((await slip({ ...o, token: 'f'.repeat(48) })).status, 404);
    const row = await rowOf(o.order_id);
    assert.deepEqual([row.status, row.slip_data_url || ''], ['awaiting_payment', '']);
  });
  await test('bank delays, repeat checks and other names wait for the admin with the slip kept', async () => {
    const receiver = (name) => ({ success: true, data: { amount: 0, transRef: 'REFN', receiver: { displayName: name } } });
    for (const [reply, ok, reason] of [[{ code: 1009 }, false, 'slipok_1009'], [{ code: 1010 }, false, 'slipok_1010'], [{ code: 1012 }, false, 'slipok_1012'], [receiver('MR SOMEONE E'), true, 'receiver_mismatch']]) {
      const o = await newOrder();
      if (reply.data) reply.data.amount = o.amount_satang / 100;
      Object.assign(mock, { slip: reply, slipOk: ok });
      emails.length = 0;
      const r = await slip(o);
      assert.deepEqual([r.status, r.json.status], [200, 'slip_submitted'], reason);
      const row = await rowOf(o.order_id);
      assert.deepEqual([row.slip_data_url, row.review_flags], [PNG, `verify:${reason}`]);
      assert.ok(emails.some((m) => m.subject.startsWith('[SLIP UPLOADED • CHECK]') && m.text.includes(reason)), `admin mail for ${reason}`);
    }
  });
  await test('a wrong amount or an unreadable QR is refused at once', async () => {
    const o = await newOrder();
    for (const code of [1007, 1013]) {
      mock.slip = { code };
      assert.deepEqual([(await slip(o)).status, (await rowOf(o.order_id)).status], [422, 'awaiting_payment'], String(code));
    }
  });
  const goodSlip = (o, ref) => Object.assign(mock, { slipOk: true, slip: { success: true, data: { amount: o.amount_satang / 100, transRef: ref, transTimestamp: new Date().toISOString(), receiver: { displayName: 'TEST RECEIVER' } } } });
  await test('a good slip is confirmed by itself, and cannot pay twice', async () => {
    const a = await newOrder();
    goodSlip(a, 'REF-A');
    assert.deepEqual([(await slip(a)).json.status, (await rowOf(a.order_id)).slip_verify_ref], ['paid', 'REF-A']);
    const b = await newOrder();
    goodSlip(b, 'REF-A');
    const r = await slip(b);
    assert.deepEqual([r.status, r.json.code], [409, 'slip_duplicate_ref']);
  });
  await test('two orders for one league: the second slip is kept, never confirmed without the admin', async () => {
    const league = nextLeague();
    const a = await newOrder({ league_id: league, email: 'one@example.com' });
    const b = await newOrder({ league_id: league, email: 'two@example.com' });
    goodSlip(a, 'REF-1');
    assert.equal((await slip(a)).json.status, 'paid');
    goodSlip(b, 'REF-2');
    assert.equal((await slip(b)).json.status, 'slip_submitted');
    const row = await rowOf(b.order_id);
    assert.deepEqual([row.review_flags, row.verified_at, row.slip_data_url], ['duplicate_league', null, PNG]);
    const listed = (await adminList()).orders.find((o) => o.order_id === b.order_id);
    assert.equal(listed.review_notes.en.length, 1);
    const stop = await admin('verify_payment', b);
    assert.deepEqual([stop.status, stop.json.code, stop.json.duplicate_order_id], [409, 'duplicate_league_order', a.order_id]);
    assert.equal((await rowOf(b.order_id)).status, 'slip_submitted');
    assert.equal((await admin('verify_payment', b, { confirm_duplicate: true })).json.status, 'paid');
  });
  await test('a slip without a bank reference waits for the admin, because a repeat could not be noticed', async () => {
    const a = await newOrder();
    goodSlip(a, '');
    assert.equal((await slip(a)).json.status, 'slip_submitted');
    const row = await rowOf(a.order_id);
    assert.deepEqual([row.review_flags, row.verified_at, row.slip_data_url], ['verify:missing_trans_ref', null, PNG]);
  });
  await test('a paid order from last season does not make this season look like a double payment', async () => {
    const league = nextLeague();
    const old = await newOrder({ league_id: league });
    goodSlip(old, 'REF-LAST');
    await slip(old);
    await sql("UPDATE league_orders SET season = '2025/26', created_at = '2025-08-10 10:00:00' WHERE order_id = ?", old.order_id);
    const now = await newOrder({ league_id: league });
    goodSlip(now, 'REF-NOW');
    assert.equal((await slip(now)).json.status, 'paid');
  });
  await test('a paid order is deleted only after its number is typed', async () => {
    const o = await newOrder();
    await slip(o);
    await admin('verify_payment', o);
    for (const extra of [{}, { confirm_order_id: 'FPL-WRONG-1' }]) {
      const r = await admin('delete_test', o, extra);
      assert.deepEqual([r.status, r.json.code], [409, 'paid_order_confirm_required']);
    }
    assert.equal((await rowOf(o.order_id)).status, 'paid');
    assert.equal((await admin('delete_test', o, { confirm_order_id: o.order_id })).status, 200);
    assert.equal(await rowOf(o.order_id), undefined);
    const unpaid = await newOrder();
    assert.equal((await admin('delete_test', unpaid)).status, 200, 'an unpaid test order needs no typing');
  });
  await test('the link made for chats shows the status only', async () => {
    const o = await newOrder({ email: 'private.person@example.com', line: 'my-line' });
    await slip(o);
    const mine = (await status(o)).json;
    assert.match(mine.share_token, /^[a-f0-9]{16,}$/);
    const shared = { ...o, token: mine.share_token };
    const view = (await status(shared)).json;
    assert.deepEqual([view.status, view.read_only, view.shared_view, view.customer_email, view.customer_line, view.slip_data_url, 'share_token' in view],
      ['slip_submitted', true, true, 'p***@example.com', '', null, false]);
    assert.equal((await slip(shared)).status, 404, 'it must not send a slip');
    await admin('verify_payment', o);
    await sql("UPDATE league_orders SET status = 'live', delivered_url = 'https://www.fplsawadika.com/p/k1/' WHERE order_id = ?", o.order_id);
    assert.deepEqual([(await status(o)).json.delivered_url, (await status(shared)).json.delivered_url], ['https://www.fplsawadika.com/p/k1/', '']);
  });
  await test('deleting a slip removes the picture, and is refused while it waits for a check', async () => {
    const o = await newOrder();
    await slip(o);
    assert.equal((await admin('delete_slip', o)).status, 409);
    await admin('verify_payment', o);
    assert.equal((await admin('delete_slip', o)).status, 200);
    assert.equal((await rowOf(o.order_id)).slip_data_url, null);
    assert.equal((await status(o)).json.has_slip, false);
  });

  console.log('\n=== Expiry and retention ===');
  await test('an unpaid order closes after the extra day and counts as unpaid', async () => {
    const o = await newOrder();
    await setExpiry(o, -1);
    const grace = await status(o);
    assert.deepEqual([grace.json.status, grace.json.grace_slip_allowed, grace.json.promptpay_payload], ['expired', true, '']);
    const before = await lifetime('orders_expired_unpaid');
    await setExpiry(o, -25);
    assert.equal((await slip(o)).status, 410);
    assert.equal((await status(o)).status, 404);
    assert.equal(await rowOf(o.order_id), undefined);
    assert.equal(await lifetime('orders_expired_unpaid'), before + 1);
  });
  await test('a rejected order and its slip stay 30 days and count as rejected, not unpaid', async () => {
    const o = await newOrder();
    await slip(o);
    await admin('reject', o, { admin_note: 'unclear' });
    const [unpaid, rejected] = [await lifetime('orders_expired_unpaid'), await lifetime('orders_rejected')];
    await setExpiry(o, -1);
    assert.deepEqual([(await status(o)).json.status, (await status(o)).json.promptpay_payload], ['expired', '']);
    await setExpiry(o, -28 * 24);
    let stats = (await adminList()).stats;
    assert.equal((await rowOf(o.order_id)).slip_data_url, PNG);
    assert.deepEqual([stats.rejected_total, stats.active_pending], [rejected + 1, 0]);
    await setExpiry(o, -29 * 24 - 1);
    stats = (await adminList()).stats;
    assert.equal(await rowOf(o.order_id), undefined);
    assert.deepEqual([await lifetime('orders_expired_unpaid'), await lifetime('orders_rejected')], [unpaid, rejected + 1]);
    assert.equal(stats.total_recorded, stats.paid_or_live + stats.active_pending + stats.expired_unpaid_total + stats.rejected_total);
  });

  console.log('\n=== Resending the link ===');
  await test('one inbox gets at most 3 links a day, 2 minutes apart, whoever asks', async () => {
    const league = nextLeague();
    await newOrder({ league_id: league, email: 'target@example.com' });
    emails.length = 0;
    const ask = () => call('/api/public/orders/resend', { body: { league_id: league, email: 'target@example.com', lang: 'en' } });
    const first = await ask();
    for (let i = 0; i < 4; i += 1) assert.deepEqual(await ask(), first, 'a skipped send must look the same');
    assert.equal(mailsTo('target@example.com').length, 1);
    for (let i = 0; i < 6; i += 1) {
      await sql("UPDATE rate_limit_buckets SET expires_at = ? WHERE bucket_key LIKE 'resend_gap:%'", hoursFromNow(-1));
      assert.deepEqual(await ask(), first);
    }
    assert.equal(mailsTo('target@example.com').length, 3);
  });

  console.log('\n=== Onboarding ===');
  const deploy = (over) => playJob(BASE, mock.dispatches.at(-1).inputs.job_id, over);
  const liveMails = (to) => mailsTo(to).filter((m) => /พร้อมใช้งานแล้ว|is Live/.test(m.subject)).length;
  await test('a paid order goes live only after its page opens, with one "ready" email', async () => {
    const o = await newOrder({ email: 'paid@example.com' });
    await slip(o);
    await admin('verify_payment', o);
    assert.equal((await onboard(o)).json.dispatched, true);
    assert.deepEqual(Object.keys(mock.dispatches[0].inputs), ['job_id'], 'GitHub must only get a random job ID');
    assert.equal((await onboard(o)).json.code, 'already_dispatched');
    assert.equal((await admin('mark_live_and_notify', o)).json.code, 'live_url_not_ready');
    await deploy({ reachable: false });
    assert.equal((await rowOf(o.order_id)).status, 'paid', 'a page that does not open must not go live');
    assert.equal(liveMails('paid@example.com'), 0);
    assert.equal((await onboard(o)).json.dispatched, true);
    const { finish } = await deploy({ runId: '1002' });
    assert.equal((await rowOf(o.order_id)).status, 'live');
    assert.equal(liveMails('paid@example.com'), 1);
    assert.match(finish.json.url, /\/p\/k[a-f0-9]{40}\/$/);
    assert.equal((await status(o)).json.delivered_url, finish.json.url);
  });
  await test('an order cannot be launched with the form of another league', async () => {
    const o = await newOrder();
    await slip(o);
    await admin('verify_payment', o);
    const r = await onboard(o, { params: { league_id: '799999' } });
    assert.deepEqual([r.status, r.json.code, mock.dispatches.length], [409, 'league_mismatch', 0]);
  });
  await test('an unconfirmed slip cannot be launched without the separate confirmation', async () => {
    const o = await newOrder({ email: 'unverified@example.com' });
    await slip(o);
    assert.equal((await onboard(o)).json.code, 'payment_not_verified');
    assert.equal((await admin('mark_live_and_notify', o)).json.code, 'payment_not_verified');
    assert.equal(mock.dispatches.length, 0);
    assert.equal((await onboard(o, { confirm_unverified: true })).json.dispatched, true);
    await deploy();
    const row = await rowOf(o.order_id);
    assert.deepEqual([row.status, row.verified_at, /deployed_unverified/.test(row.review_flags)], ['slip_submitted', null, true]);
    assert.equal(liveMails('unverified@example.com'), 0);
    assert.equal((await admin('verify_payment', o)).json.status, 'paid');
    assert.equal((await admin('mark_live_and_notify', o)).json.status, 'live');
    assert.equal(liveMails('unverified@example.com'), 1);
  });
  await test('a customer rejected during the deploy gets no "ready" email', async () => {
    const o = await newOrder({ email: 'rejected@example.com' });
    await slip(o);
    await onboard(o, { confirm_unverified: true });
    await admin('reject', o, { admin_note: 'no money' });
    await deploy();
    assert.equal((await rowOf(o.order_id)).status, 'rejected');
    assert.deepEqual([liveMails('rejected@example.com'), (await rowOf(o.order_id)).verified_at], [0, null]);
  });
  await test('a league handed over before the check can still be confirmed later', async () => {
    const o = await newOrder();
    await slip(o);
    await onboard(o, { confirm_unverified: true });
    await deploy();
    assert.equal((await admin('mark_live_and_notify', o, { confirm_unverified: true })).json.status, 'live');
    assert.equal((await rowOf(o.order_id)).verified_at, null);
    emails.length = 0;
    assert.equal((await admin('verify_payment', o)).json.status, 'live');
    const row = await rowOf(o.order_id);
    assert.deepEqual([Boolean(row.verified_at), row.review_flags, emails.length], [true, '', 0]);
  });

  console.log('\n=== League admin login ===');
  await test('made-up usernames leave no lockout rows', async () => {
    for (let i = 0; i < 6; i += 1) {
      const r = await call('/api/league-admin/login', { body: { league_id: '5349', username: 'nobody_here', password: 'wrong-password' } });
      assert.equal(r.status, 401, JSON.stringify(r.json));
    }
    assert.equal((await sql('SELECT COUNT(*) AS n FROM league_admin_login_lockouts'))[0].n, 0);
  });
}

const persistDir = fs.mkdtempSync('/tmp/wrangler_orders_');
let workerProc;
let mockServer;
let logs = '';
try {
  await assertPortsFree(PORT);
  mockServer = await startMock();
  writeOldDatabase(persistDir);
  const vars = {
    RESEND_API_KEY: 'test', GITHUB_DISPATCH_TOKEN: 'test', SLIP_VERIFY_PROVIDER: 'slipok', SLIP_VERIFY_API_KEY: 'test',
    SLIP_VERIFY_ENDPOINT: 'http://slip.mock/check', SLIP_EXPECT_RECEIVER: 'TEST RECEIVER', ADMIN_NOTIFY_EMAIL: 'admin@example.com',
  };
  workerProc = spawn('npx', ['wrangler', 'dev', '../tests/fixtures/order_worker_entry.mjs', '--config', 'wrangler.toml', '--local', '--env', 'staging', '--persist-to', persistDir,
    '--port', String(PORT), ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: WORKERS_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc.stdout.on('data', (d) => { logs += d; });
  workerProc.stderr.on('data', (d) => { logs += d; });
  const deadline = Date.now() + 30000;
  for (;;) {
    try { if ((await fetch(`${BASE}/health`)).status > 0) break; } catch (_) {}
    if (Date.now() > deadline) throw new Error('Worker did not start');
    await sleep(300);
  }
  const login = await fetch(`${BASE}/login`, {
    method: 'POST', redirect: 'manual', headers: { Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ passkey: PASSKEY }).toString(),
  });
  adminCookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(adminCookie.includes('='), `admin login failed: ${login.status} ${(await login.text()).replace(/<[^>]*>|\s+/g, ' ').slice(-400)}`);
  await run();
  console.log(`\nALL ORDER FLOW CHECKS PASSED (${passed + 1})`);
} catch (err) {
  console.error('\nORDER FLOW VERIFICATION FAILED:', err);
  if (logs) console.error('\n--- Recent Worker Logs ---\n' + logs.slice(-2500));
  process.exitCode = 1;
} finally {
  if (workerProc) workerProc.kill('SIGTERM');
  if (mockServer) { mockServer.closeAllConnections(); mockServer.close(); }
  fs.rmSync(persistDir, { recursive: true, force: true });
}
