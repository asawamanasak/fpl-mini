// Worker endpoints without another test, what happens when FPL is down, the scheduled jobs and the lifetime view counter
// (audit A15). Runs the real Worker locally; every outside service is tests/fixtures/mock_upstream.mjs.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startMockUpstream, MOCKED_WORKER_ARGS } from './fixtures/mock_upstream.mjs';
import { adminKey, assertPortsFree } from './fixtures/local_worker.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKERS_DIR = path.join(ROOT, 'workers');
const BASE = 'http://127.0.0.1:8787';
const SITE = 'http://127.0.0.1:8000';
const PASSKEY = adminKey();
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const LIFETIME = 123456;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mock;
let adminCookie = '';
let ipSeq = 0;
const nextIp = () => `203.0.113.${(ipSeq = (ipSeq % 250) + 1)}`;

/** Each call comes from a new visitor address, so the rate limits never mix with the check being made. */
async function call(pathname, { method = 'GET', body, headers = {}, ip = nextIp() } = {}) {
  const res = await fetch(BASE + pathname, {
    method, headers: { Origin: SITE, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, cache: res.headers.get('x-fpl-edge-cache'), headers: res.headers };
}
const admin = (pathname, opts = {}) => call(pathname, { ...opts, headers: { Cookie: adminCookie, Origin: BASE, ...opts.headers } });
async function sql(text, ...binds) {
  const out = await (await fetch(`${BASE}/__test/sql`, { method: 'POST', body: JSON.stringify({ sql: text, binds }) })).json();
  assert.ok(!out.error, `SQL: ${out.error}\n${text}`);
  return out.results;
}
const cron = async (expr) => assert.deepEqual(await (await fetch(`${BASE}/__test/cron`, { method: 'POST', body: expr })).json(), { done: true }, `cron ${expr}`);
const kvKeys = async (prefix) => (await fetch(`${BASE}/__test/kv?ns=ANALYTICS_KV`, { method: 'POST', body: prefix })).json();
async function until(check, label) {
  for (let i = 0; i < 40; i += 1) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out: ${label}`);
}
const iso = (days) => new Date(Date.now() + days * 86400000).toISOString();
const sqlTime = (days) => iso(days).replace('T', ' ').slice(0, 19);

let passed = 0;
/** What the Worker reads about the last data sync, so the suite does not depend on how old the real data is. */
const syncedHoursAgo = (hours) => ({ 'data/admin_summary.json': { max_gw: 18, season_finished: false, last_sync_iso: new Date(Date.now() - hours * 3600000).toISOString(), next_deadline: { id: 19, deadline_epoch: Math.floor(Date.now() / 1000) + 5 * 86400 } } });
async function test(name, fn) {
  Object.assign(mock.state, { down: 0, broken: {}, slowMs: 0, files: syncedHoursAgo(0.1) });
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

async function publicEndpoints() {
  console.log('\n=== Public endpoints ===');
  await test('/health says only that the Worker runs, nothing about how it is set up', async () => {
    const r = await call('/health');
    assert.deepEqual([r.status, r.json?.status], [200, 'ok']);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(r.json).sort(), ['status', 'timestamp', 'worker']);
  });
  await test('only our own pages may send orders and statistics, not every subdomain of fplsawadika.com', async () => {
    for (const p of ['/api/telemetry/event', '/api/public/orders']) {
      const status = async (origin) => (await call(p, { method: 'POST', body: {}, headers: { Origin: origin } })).status;
      for (const origin of ['https://www.fplsawadika.com', 'https://fplsawadika.com', 'https://admin.fplsawadika.com', SITE]) {
        assert.notEqual(await status(origin), 403, `${p} from ${origin}`);
      }
      for (const origin of ['https://old.fplsawadika.com', 'http://www.fplsawadika.com', 'https://www.fplsawadika.com.evil.example', 'https://evil.example']) {
        assert.equal(await status(origin), 403, `${p} from ${origin}`);
      }
    }
    const pre = async (origin) => (await call('/api/public/orders', { method: 'OPTIONS', headers: { Origin: origin } })).headers.get('access-control-allow-origin');
    assert.equal(await pre('https://admin.fplsawadika.com'), 'https://admin.fplsawadika.com');
    assert.equal(await pre('https://old.fplsawadika.com'), SITE, 'another origin gets ours back, so its browser blocks the reply');
  });
  await test('live scores without a Gameweek number never fall back to Gameweek 1 when FPL is down', async () => {
    mock.state.down = 503;
    for (const p of ['/live?slim=1', '/fixtures', '/api/picks?entry=777']) {
      const r = await call(p);
      assert.deepEqual([r.status, r.json?.code, r.headers.get('cache-control')], [503, 'gw_unavailable', 'no-store'], p);
    }
    mock.state.down = 0;
    assert.equal((await call('/live?slim=1')).json.gw, mock.state.currentGw);
  });
  await test('/api/standings joins every page and stops at the last one', async () => {
    mock.state.teams['800120'] = 120;
    mock.requests.length = 0;
    const r = await call('/api/standings?league=800120');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.results.length, r.json.last_fetched_page, r.json.has_next, r.cache], [120, 3, false, 'MISS']);
    assert.deepEqual(r.json.results[119], { entry: 120, entry_name: 'Team 120', player_name: 'Manager 120', rank: 120, last_rank: 120, event_total: 50, total: 4880 });
    const asked = mock.requests.length;
    await until(async () => (await call('/api/standings?league=800120')).cache === 'HIT', 'standings cached');
    assert.ok(mock.requests.length - asked <= 4, 'a cached answer must not ask FPL again');
    for (const q of ['', '?league=abc', '?league=800120&from=0', '?league=800120&from=5&to=2', '?league=800120&from=201&to=201']) {
      assert.equal((await call(`/api/standings${q}`)).status, 400, q);
    }
  });
  await test('/api/standings never asks FPL for more than 12 pages at once', async () => {
    mock.state.teams['800900'] = 900;
    mock.requests.length = 0;
    const r = await call('/api/standings?league=800900&from=1&to=200');
    assert.deepEqual([r.json.results.length, r.json.to_page, r.json.has_next], [600, 12, true]);
    assert.equal(mock.requests.length, 12);
  });
  await test('/api/picks returns the 15 picks with captain and overall rank', async () => {
    const r = await call('/api/picks?entry=777&gw=5');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.entry_id, r.json.gw, r.json.picks.length, r.json.summary_overall_rank], [777, 5, 15, 12345]);
    assert.deepEqual(r.json.picks.filter((p) => p.is_captain).map((p) => [p.element, p.multiplier]), [[1, 2]]);
    assert.equal(r.json.picks.filter((p) => p.multiplier === 0).length, 4, 'four players on the bench');
    for (const q of ['?gw=5', '?entry=abc&gw=5', '?entry=777&gw=39', '?entry=777&gw=0', '?entry=777&event=5&gw=6']) {
      assert.equal((await call(`/api/picks${q}`)).status, 400, q);
    }
  });
  await test('/fixtures lists the matches of the Gameweek', async () => {
    mock.state.phases[21] = 'live';
    const r = await call('/fixtures?event=21');
    assert.equal(r.status, 200);
    assert.equal(r.json.gw, 21);
    assert.deepEqual(r.json.fixtures.map((f) => [f.id, f.started, f.finished, f.team_h_score, f.team_a_score]), [[211, true, false, 1, 0], [212, true, false, 1, 0]]);
    assert.equal((await call('/fixtures?event=99')).status, 400);
  });
  await test('/live adds the provisional bonus while a match is played, and not after FPL has confirmed it', async () => {
    mock.state.phases[22] = 'live';
    const live = (await call('/live?event=22&slim=1')).json;
    assert.deepEqual([live.any_started, live.in_play_count, live.all_finished_official, live.data_checked], [true, 2, false, false]);
    const points = (data, id) => { const s = data.elements.find((e) => e.id === id).stats; return [s.base_points, s.provisional_bonus, s.total_points]; };
    assert.deepEqual([points(live, 1), points(live, 2), points(live, 5)], [[2, 3, 5], [2, 2, 4], [0, 0, 0]]);
    const done = (await call('/live?event=1&slim=1')).json;
    assert.deepEqual([done.all_finished_provisional, done.all_finished_official, done.data_checked], [true, true, true]);
    assert.deepEqual([points(done, 1), points(done, 2)], [[5, 0, 5], [4, 0, 4]]);
  });
  await test('/api/public/league-preview suggests the package, and says when the league does not exist', async () => {
    Object.assign(mock.state.teams, { 800010: 10, 800031: 31, 800200: 200 });
    const pick = async (id) => { const { json } = await call(`/api/public/league-preview?id=${id}`); return [json.name, json.team_count, json.has_more, json.tier_suggested]; };
    assert.deepEqual(await pick(800010), ['Mock League 800010', 10, false, 'tier1']);
    assert.deepEqual(await pick(800031), ['Mock League 800031', 31, false, 'tier2']);
    assert.deepEqual(await pick(800200), ['Mock League 800200', 50, true, 'tier2']);
    const missing = await call('/api/public/league-preview?id=999999999');
    assert.deepEqual([missing.status, missing.json.not_found], [404, true]);
    assert.equal((await call('/api/public/league-preview?id=abc')).status, 400);
    assert.equal((await call('/api/public/league-preview?id=800010', { method: 'POST' })).status, 405);
  });
  await test('one visitor cannot use the league lookup without limit', async () => {
    const codes = [];
    for (let i = 0; i < 21; i += 1) codes.push((await call('/api/public/league-preview?id=800010', { ip: '198.51.100.7' })).status);
    assert.deepEqual([codes.slice(0, 20).every((c) => c === 200), codes[20]], [true, 429]);
    assert.equal((await call('/api/public/league-preview?id=800010')).status, 200, 'other visitors are not affected');
  });
}

async function adminEndpoints() {
  console.log('\n=== Admin endpoints ===');
  await test('every admin endpoint refuses a visitor who is not logged in', async () => {
    for (const [p, method] of [['/api/admin/orders/slip?order=FPL-SLIP-1', 'GET'], ['/api/admin/telemetry', 'GET'], ['/api/admin/ping-upstream', 'POST'], ['/api/admin/league-note', 'POST']]) {
      assert.equal((await call(p, { method, headers: { Origin: BASE }, body: method === 'POST' ? {} : undefined })).status, 401, p);
    }
    for (const p of ['/api/admin/ping-upstream', '/api/admin/league-note']) {
      assert.equal((await admin(p, { method: 'POST', body: {}, headers: { Origin: 'https://evil.example' } })).status, 403, `${p} from another site`);
    }
  });
  await test('/api/admin/orders/slip returns the picture of that order only', async () => {
    await admin('/api/admin/orders');
    for (const [oid, slip] of [['FPL-SLIP-1', PNG], ['FPL-SLIP-2', null], ['FPL-SLIP-3', 'javascript:alert(1)']]) {
      await sql(`INSERT INTO league_orders (order_id, access_token_hash, league_id, customer_email, amount_satang, currency, status, slip_data_url, slip_uploaded_at, expires_at)
        VALUES (?, ?, '800010', 'a@example.com', 1900, 'USD', 'slip_submitted', ?, ?, ?)`, oid, oid, slip, slip ? sqlTime(0) : null, iso(1));
    }
    const get = (oid) => admin(`/api/admin/orders/slip?order=${oid}`);
    assert.deepEqual((({ status, json }) => [status, json.order_id, json.slip_data_url])(await get('FPL-SLIP-1')), [200, 'FPL-SLIP-1', PNG]);
    assert.equal((await get('FPL-SLIP-2')).json.slip_data_url, null);
    assert.equal((await get('FPL-SLIP-3')).json.slip_data_url, null, 'only a real picture may reach the admin page');
    assert.deepEqual([(await get('FPL-NONE-1')).status, (await get("x'%20OR%201=1")).status], [404, 400]);
    await sql("DELETE FROM league_orders WHERE order_id LIKE 'FPL-SLIP-%'");
  });
  await test('/api/admin/league-note saves, changes and clears a note', async () => {
    const save = (note, league_id = '800010') => admin('/api/admin/league-note', { method: 'POST', body: { league_id, note } });
    const stored = async () => (await sql("SELECT note FROM league_admin_notes WHERE league_id = '800010'")).map((r) => r.note);
    assert.equal((await save('  โทรหลัง 18:00  ')).json.note, 'โทรหลัง 18:00');
    assert.deepEqual(await stored(), ['โทรหลัง 18:00']);
    await save('second');
    assert.deepEqual(await stored(), ['second']);
    assert.deepEqual([(await save('x'.repeat(501))).status, (await save('x', 'abc')).status], [400, 400]);
    assert.deepEqual(await stored(), ['second'], 'a refused note must not change the saved one');
    await save('');
    assert.deepEqual(await stored(), []);
  });
  await test('/api/admin/telemetry is the same report as the admin page reads', async () => {
    const r = await admin('/api/admin/telemetry');
    assert.equal(r.status, 200);
    assert.ok(r.json.portfolio && r.json.edge_telemetry, Object.keys(r.json).join());
    assert.deepEqual(Object.keys(r.json).sort(), Object.keys((await admin('/api/admin/data')).json).sort());
    assert.equal((await admin('/api/admin/telemetry', { method: 'POST', body: {} })).status, 405);
  });
  await test('/api/admin/ping-upstream tells a working FPL from a broken one', async () => {
    const ping = () => admin('/api/admin/ping-upstream', { method: 'POST', body: {} });
    let r = await ping();
    assert.deepEqual([r.status, r.json.success, r.json.upstream_status], [200, true, 200]);
    mock.state.down = 503;
    r = await ping();
    assert.deepEqual([r.json.success, r.json.upstream_status], [false, 503]);
    assert.equal((await admin('/api/admin/ping-upstream')).status, 405);
  });
  await test('/api/league-admin/logout ends that login only', async () => {
    const account = { league_id: '5349', username: 'logouttest', password: 'LogoutTest2026!' };
    assert.equal((await admin('/api/admin/league-admins', { method: 'POST', body: { action: 'create_account', display_name: 'Logout', ...account } })).status, 200);
    const login = async () => (await call('/api/league-admin/login', { method: 'POST', body: account })).json.token;
    const session = async (token) => (await call('/api/league-admin/session?league=5349', { headers: { Authorization: `Bearer ${token}` } })).status;
    const [first, second] = [await login(), await login()];
    assert.deepEqual([await session(first), await session(second)], [200, 200]);
    assert.equal((await call('/api/league-admin/logout')).status, 405);
    const out = await call('/api/league-admin/logout', { method: 'POST', headers: { Authorization: `Bearer ${first}` } });
    assert.deepEqual([out.status, out.json.success], [200, true]);
    assert.deepEqual([await session(first), await session(second)], [401, 200]);
  });
}

async function fplDown() {
  console.log('\n=== FPL is down, slow or half broken ===');
  await test('live scores keep showing the last answer, marked as old', async () => {
    mock.state.phases[24] = 'live';
    const before = await call('/live?event=24&slim=1');
    assert.equal(before.cache, 'MISS');
    await until(async () => (await kvKeys('stale_cache:live:24:')).length === 1, 'live snapshot saved');
    mock.state.down = 503;
    // Another address of the same answer, so the edge cache cannot hide the fallback
    const after = await call('/?event=24&slim=1');
    assert.deepEqual([after.status, after.cache, after.json.stale_fallback], [200, 'STALE-KV', true]);
    assert.deepEqual(after.json.elements, before.json.elements);
    assert.equal(after.json.updated_at, before.json.updated_at, 'the time shown must be the time of the old answer');
  });
  await test('fixtures keep showing the last answer, marked as old', async () => {
    mock.state.phases[25] = 'live';
    const before = await call('/fixtures?event=25');
    await until(async () => (await kvKeys('stale_cache:fixtures:25')).length === 1, 'fixtures snapshot saved');
    mock.state.down = 500;
    const after = await call('/fixtures?event=25&force=1');
    assert.deepEqual([after.status, after.cache, after.json.stale_fallback], [200, 'STALE-KV', true]);
    assert.deepEqual(after.json.fixtures, before.json.fixtures);
  });
  await test('live scores still work when only the fixtures address is broken', async () => {
    mock.state.phases[26] = 'live';
    mock.state.broken['/api/fixtures/'] = 503;
    const r = await call('/live?event=26&slim=1');
    assert.deepEqual([r.status, r.cache, r.json.fixtures_degraded, r.json.elements.length], [200, 'DEGRADED', true, 300]);
    assert.equal(r.json.elements[0].stats.total_points, 5, 'the provisional bonus comes from the live data instead');
    assert.match(r.headers.get('cache-control'), /max-age=30\b/, 'a half answer may only be kept briefly');
    assert.deepEqual(await kvKeys('stale_cache:live:26:'), [], 'a half answer must not become the fallback');
  });
  await test('without an earlier answer every endpoint says so with an error, and works again after', async () => {
    mock.state.teams['800077'] = 7;
    const paths = ['/live?event=27&slim=1', '/fixtures?event=28', '/api/standings?league=800077', '/api/public/league-preview?id=800077', '/api/picks?entry=778&gw=5'];
    mock.state.down = 503;
    for (const p of paths) {
      const r = await call(p);
      assert.ok(r.status === 502 || r.status === 503, `${p}: ${r.status}`);
      assert.ok(r.json && (r.json.error || r.json.upstream_status === 503), `${p} must explain: ${JSON.stringify(r.json)}`);
      assert.ok(!('message' in r.json), `${p} must not show the internal error text`);
      assert.ok(!r.json.elements && !r.json.fixtures && !r.json.results && !r.json.picks, `${p} must not send empty data as if it were real`);
    }
    mock.state.down = 0;
    for (const p of paths.slice(2)) assert.equal((await call(p)).status, 200, `${p} after FPL is back`);
    for (const p of ['/live?event=27&slim=1&force=1', '/fixtures?event=28&force=1']) assert.equal((await call(p)).status, 200, `${p} after FPL is back`);
  });
  await test('FPL never answering ends in an error within 15 seconds instead of hanging', async () => {
    mock.state.slowMs = 30000;
    const startedAt = Date.now();
    const answers = await Promise.all(['/live?event=29&slim=1', '/fixtures?event=29', '/api/standings?league=800078', '/api/public/league-preview?id=800078'].map((p) => call(p)));
    assert.deepEqual(answers.map((r) => r.status), [502, 502, 502, 502]);
    assert.ok(Date.now() - startedAt < 15000, `took ${Date.now() - startedAt} ms`);
  });
  await test('an order for a small league waits until its size can be checked, a big one goes through', async () => {
    mock.state.down = 503;
    const order = (team_tier) => call('/api/public/orders', { method: 'POST', body: { league_id: '800079', email: 'fpldown@example.com', currency: 'THB', team_tier, lang: 'th' } });
    const small = await order('tier1');
    assert.deepEqual([small.status, small.json.code], [503, 'preview_unavailable']);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM league_orders WHERE league_id = '800079'"))[0].n, 0, 'a refused order must not be stored');
    const big = await order('tier2');
    assert.deepEqual([big.status < 300, big.json.success], [true, true], JSON.stringify(big.json));
    await sql("DELETE FROM league_orders WHERE league_id = '800079'");
  });
}

const counters = async () => Object.fromEntries((await sql('SELECT metric, val FROM telemetry_counters')).map((r) => [r.metric, Number(r.val)]));
const day = (days) => new Date(Date.now() + 7 * 3600000 + days * 86400000).toISOString().slice(0, 10); // Thai date, as the Worker stores it
async function seedCounters() {
  await sql('DELETE FROM telemetry_counters');
  for (const [metric, date, val] of [
    ['lifetime:total_views', '9999-12-31', LIFETIME], ['lifetime:orders_expired_unpaid', '9999-12-31', 7],
    ['lifetime:total_views_backup', day(-400), 5], ['test:day400', day(-400), 11], ['test:day31', day(-31), 12], ['test:day29', day(-29), 13], ['test:today', day(0), 14],
  ]) await sql('INSERT INTO telemetry_counters (metric, date, val) VALUES (?, ?, ?)', metric, date, val);
}
/** Statistics older than 30 days go; lifetime numbers never do, whatever date they carry. */
async function assertPruned(label) {
  await until(async () => !('test:day31' in await counters()), `${label} removes statistics older than 30 days`);
  const left = await counters();
  assert.deepEqual([left['lifetime:total_views'], left['lifetime:orders_expired_unpaid'], left['lifetime:total_views_backup']], [LIFETIME, 7, 5], `${label} must keep every lifetime counter`);
  assert.deepEqual(['test:day400' in left, left['test:day29'], left['test:today']], [false, 13, 14], label);
}

async function scheduledJobs(dailyCron, frequentCron) {
  console.log('\n=== Scheduled jobs and the lifetime view counter ===');
  await test('the daily job removes old statistics and never the lifetime counters', async () => {
    await seedCounters();
    await cron(dailyCron);
    await assertPruned('the daily job');
  });
  await test('the "prune" button of the admin page keeps the lifetime counters too', async () => {
    await seedCounters();
    const r = await admin('/api/admin/prune-telemetry', { method: 'POST', body: {} });
    assert.deepEqual([r.status, r.json.pruned_rows], [200, 2]);
    await assertPruned('the prune button');
  });
  await test('/api/visitors shows the lifetime counter, and counting a visit adds one', async () => {
    const r = await call('/api/visitors');
    assert.deepEqual([r.status, r.json.views, r.json.source], [200, LIFETIME, 'edge-d1']);
    const visit = await call('/api/telemetry/event', { method: 'POST', body: { type: 'page_view', league_id: '40700', path: '/40700/', session_id: 'test-session-1', visitor_id: 'test-visitor-1' } });
    assert.ok(visit.status < 300, `telemetry: ${visit.status} ${JSON.stringify(visit.json)}`);
    await until(async () => (await counters())['lifetime:total_views'] === LIFETIME + 1, 'the visit is counted');
    assert.equal((await call('/api/visitors', { method: 'POST', body: {} })).status, 405);
  });
  await test('the daily job ends old logins, clears slips after 30 or 90 days and drops old quotes, and nothing newer', async () => {
    await admin('/api/admin/orders');
    for (const [sid, expires, revoked] of [['old', iso(-1), null], ['revoked', iso(1), iso(0)], ['valid', iso(1), null]]) {
      await sql('INSERT INTO league_admin_sessions (session_id, league_id, username, password_version, expires_at, revoked_at) VALUES (?, ?, ?, 1, ?, ?)', `t-${sid}`, '5349', 'x', expires, revoked);
    }
    for (const [oid, status, age] of [['FPL-AGE-OLD', 'live', -31], ['FPL-AGE-NEW', 'live', -29], ['FPL-AGE-PAID', 'paid', -60], ['FPL-AGE-STUCK', 'paid', -91], ['FPL-AGE-WAIT', 'slip_submitted', -91], ['FPL-AGE-QUOTE', 'quote_requested', -91], ['FPL-AGE-QNEW', 'quote_requested', -89]]) {
      await sql(`INSERT INTO league_orders (order_id, access_token_hash, league_id, customer_email, amount_satang, currency, status, slip_data_url, slip_uploaded_at, expires_at, created_at, updated_at, verified_at)
        VALUES (?, ?, ?, 'a@example.com', 1900, 'USD', ?, ?, ?, ?, ?, ?, ?)`, oid, oid, `8001${Math.abs(age)}`, status, status === 'quote_requested' ? null : PNG, status === 'quote_requested' ? null : sqlTime(age), iso(age), sqlTime(age), sqlTime(age), status === 'quote_requested' ? null : sqlTime(age));
    }
    await cron(dailyCron);
    assert.deepEqual((await sql("SELECT session_id FROM league_admin_sessions WHERE session_id LIKE 't-%'")).map((r) => r.session_id), ['t-valid']);
    const slips = Object.fromEntries((await sql("SELECT order_id, slip_data_url FROM league_orders WHERE order_id LIKE 'FPL-AGE-%'")).map((r) => [r.order_id, Boolean(r.slip_data_url)]));
    assert.deepEqual(slips, { 'FPL-AGE-OLD': false, 'FPL-AGE-NEW': true, 'FPL-AGE-PAID': true, 'FPL-AGE-STUCK': false, 'FPL-AGE-WAIT': false, 'FPL-AGE-QNEW': false },
      'slips of unfinished orders go after 90 days, and so does a quote nobody followed up');
    assert.equal((await admin('/api/admin/orders')).status, 200, 'the admin who is working must stay logged in');
  });
  await test('the daily job emails the admin once when the data has stopped updating', async () => {
    mock.emails.length = 0;
    await cron(dailyCron);
    assert.equal(mock.emails.length, 0, 'fresh data needs no email');
    mock.state.files = syncedHoursAgo(72);
    await cron(dailyCron);
    await cron(dailyCron);
    assert.deepEqual(mock.emails.map((m) => [m.to[0], m.subject.startsWith('[SYNC ALERT]')]), [['admin@example.com', true]]);
  });
  await test('the 15-minute job starts a data sync when it is late, and not twice in a row', async () => {
    const syncs = () => mock.dispatches.filter((d) => d.includes('fpl_auto_sync.yml')).length;
    await cron(frequentCron);
    assert.equal(syncs(), 0, 'fresh data needs no sync');
    mock.state.files = syncedHoursAgo(9);
    await cron(frequentCron);
    await cron(frequentCron);
    assert.equal(syncs(), 1);
  });
}

async function signOutEverywhere() {
  await test('"sign out everywhere" ends every admin login, and only an admin can use it', async () => {
    const login = async () => {
      const res = await fetch(`${BASE}/login`, {
        method: 'POST', redirect: 'manual', headers: { Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': nextIp() },
        body: new URLSearchParams({ passkey: PASSKEY }).toString(),
      });
      return (res.headers.get('set-cookie') || '').split(';')[0];
    };
    const open = async (cookie) => (await call('/api/admin/orders', { headers: { Cookie: cookie, Origin: BASE } })).status;
    const leave = async (pathname, cookie, origin = BASE) => (await fetch(BASE + pathname, { method: 'POST', redirect: 'manual', headers: { Origin: origin, Cookie: cookie } })).status;
    const [a, b, c] = [await login(), await login(), await login()];
    assert.deepEqual([await open(a), await open(b), await open(c)], [200, 200, 200]);
    assert.equal(await leave('/logout', c), 302);
    assert.deepEqual([await open(a), await open(b), await open(c)], [200, 200, 401], 'a normal sign-out ends one login');
    await leave('/logout?all=1', 'fpl_admin_auth=made-up');
    await leave('/logout?all=1', a, 'https://evil.example');
    assert.deepEqual([await open(a), await open(b)], [200, 200], 'a stranger or another site must not sign admins out');
    assert.equal(await leave('/logout?all=1', a), 302);
    assert.deepEqual([await open(a), await open(b), await open(adminCookie)], [401, 401, 401]);
    assert.equal(await open(await login()), 200, 'signing in again works');
  });
}

const toml = fs.readFileSync(path.join(WORKERS_DIR, 'wrangler.toml'), 'utf8');
const crons = JSON.parse(/^crons\s*=\s*(\[.*\])/m.exec(toml)[1]);
const dailyCron = crons.find((c) => /^\d+ \d+ /.test(c));
const frequentCron = crons.find((c) => c.startsWith('*/'));
assert.ok(dailyCron && frequentCron, `wrangler.toml must keep a daily and a frequent cron: ${crons}`);

const persistDir = fs.mkdtempSync('/tmp/wrangler_api_');
let workerProc;
let logs = '';
try {
  await assertPortsFree(8787);
  mock = await startMockUpstream();
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'fpl-database-staging', '--local', '--env', 'staging', '--persist-to', persistDir, '--file=schema.sql'], { cwd: WORKERS_DIR, stdio: 'pipe' });
  const vars = { RESEND_API_KEY: 'test', GITHUB_DISPATCH_TOKEN: 'test', ADMIN_NOTIFY_EMAIL: 'admin@example.com' };
  workerProc = spawn('npx', ['wrangler', 'dev', ...MOCKED_WORKER_ARGS, '--local', '--env', 'staging', '--persist-to', persistDir, '--port', '8787',
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: WORKERS_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc.stdout.on('data', (d) => { logs += d; });
  workerProc.stderr.on('data', (d) => { logs += d; });
  for (let i = 0; ; i += 1) {
    try { if ((await fetch(`${BASE}/health`)).status > 0) break; } catch (_) {}
    if (i > 100) throw new Error('Worker did not start');
    await sleep(300);
  }
  const login = await fetch(`${BASE}/login`, {
    method: 'POST', redirect: 'manual', headers: { Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ passkey: PASSKEY }).toString(),
  });
  adminCookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(adminCookie.includes('='), 'admin login failed');
  // First of all: the Worker does this only on the first look at the admin page, then not again for 6 hours.
  await test('opening the admin page removes old statistics and never the lifetime counters', async () => {
    await seedCounters();
    assert.equal((await admin('/api/admin/data')).status, 200);
    await assertPruned('the automatic clean-up');
  });

  await publicEndpoints();
  await adminEndpoints();
  await fplDown();
  await scheduledJobs(dailyCron, frequentCron);
  await signOutEverywhere();
  console.log(`\nALL WORKER API, FPL OUTAGE & SCHEDULED JOB CHECKS PASSED (${passed})`);
} catch (err) {
  console.error('\nWORKER API VERIFICATION FAILED:', err);
  if (logs) console.error(`\n--- Recent Worker logs ---\n${logs.slice(-1500)}`);
  process.exitCode = 1;
} finally {
  if (workerProc) workerProc.kill('SIGTERM');
  if (mock) mock.close();
  await sleep(300);
  fs.rmSync(persistDir, { recursive: true, force: true });
}
