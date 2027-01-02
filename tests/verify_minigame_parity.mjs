#!/usr/bin/env node
/**
 * Exact THB-level Parity Verification:
 * Compares workers/minigame-engine.js against Python-generated outputs:
 *   - data/bramann_prediction.json
 *   - data/bramann_challenge.json
 *   - data/shi62_special.json
 * Also verifies exportGwToEditableDraft() round-trip on every historical GW1-GW14.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildFixturesIndex,
  computeBramannChallengeData,
  computeBramannPredictionData,
  computeShi62SpecialData,
  exportGwToEditableDraft,
  LIVESCORE_TEAMS,
  parseBramannPredictionText,
  parseShi62PredictionText,
  stripInvisibleChars,
  validateMinigameGwPayload,
} from '../workers/minigame-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const readTxt = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const fixturesJson = readJson('data/fixtures_results.json');
const fixturesIndex = buildFixturesIndex(fixturesJson);

const pyBramannPred = readJson('data/bramann_prediction.json');
const pyBramannChal = readJson('data/bramann_challenge.json');
const pyShi62 = readJson('data/shi62_special.json');
const league5349Data = readJson('data/leagues/5349.json');

console.log('1. Testing Bramann Prediction text parser & compute parity...');
const rawBramannTxt = readTxt('config/bramann_prediction.txt');
const parsedBramann = parseBramannPredictionText(rawBramannTxt);
const bpredOverrides = parsedBramann.gameweeks.map((gw) => ({
  game_type: 'bramann_prediction',
  gw_key: gw.gw_key,
  gw_num: gw.gw_num,
  sort_order: gw.sort_order,
  is_deleted: 0,
  payload_json: JSON.stringify(gw),
}));
const jsBramannPred = computeBramannPredictionData({ league_id: 5349 }, bpredOverrides, fixturesIndex);

assert.equal(jsBramannPred.gameweeks.length, pyBramannPred.gameweeks.length, 'Bramann Pred GW count mismatch');
assert.equal(jsBramannPred.total_season_matches, pyBramannPred.total_season_matches, 'Bramann Pred total_season_matches mismatch');
assert.equal(jsBramannPred.total_season_turnover, pyBramannPred.total_season_turnover, 'Bramann Pred total_season_turnover mismatch');

for (let gi = 0; gi < pyBramannPred.gameweeks.length; gi++) {
  const pyGw = pyBramannPred.gameweeks[gi];
  const jsGw = jsBramannPred.gameweeks[gi];
  assert.equal(jsGw.name, pyGw.name, `Bramann Pred GW name mismatch at ${gi}`);
  assert.equal(jsGw.matches.length, pyGw.matches.length, `Bramann Pred match count mismatch in ${pyGw.name}`);
  for (let mi = 0; mi < pyGw.matches.length; mi++) {
    const pm = pyGw.matches[mi];
    const jm = jsGw.matches[mi];
    assert.equal(jm.pool, pm.pool, `${pyGw.name} M${mi + 1} pool mismatch`);
    assert.equal(jm.status, pm.status, `${pyGw.name} M${mi + 1} status mismatch`);
    assert.equal(jm.winning_side, pm.winning_side, `${pyGw.name} M${mi + 1} winning_side mismatch`);
    assert.equal(jm.settled_by, pm.settled_by, `${pyGw.name} M${mi + 1} settled_by mismatch`);
    assert.deepEqual(jm.payouts, pm.payouts, `${pyGw.name} M${mi + 1} payouts mismatch`);
  }
}

assert.equal(jsBramannPred.cumulative_standings.length, pyBramannPred.cumulative_standings.length, 'Bramann Pred cum length mismatch');
for (let i = 0; i < pyBramannPred.cumulative_standings.length; i++) {
  const pc = pyBramannPred.cumulative_standings[i];
  const jc = jsBramannPred.cumulative_standings[i];
  assert.equal(jc.player.display_name, pc.player.display_name, `Bramann Pred cum rank ${i + 1} player mismatch`);
  assert.equal(jc.net, pc.net, `Bramann Pred cum net mismatch for ${pc.player.display_name}`);
  assert.equal(jc.won, pc.won, `Bramann Pred cum won mismatch for ${pc.player.display_name}`);
  assert.equal(jc.lost, pc.lost, `Bramann Pred cum lost mismatch for ${pc.player.display_name}`);
  assert.equal(jc.push, pc.push, `Bramann Pred cum push mismatch for ${pc.player.display_name}`);
  assert.equal(jc.legs_total, pc.legs_total, `Bramann Pred cum legs mismatch for ${pc.player.display_name}`);
}

// Round-trip via exportGwToEditableDraft
const bpredRoundTripOverrides = pyBramannPred.gameweeks.map((gw) => {
  const draft = exportGwToEditableDraft('bramann_prediction', gw);
  return {
    game_type: 'bramann_prediction',
    gw_key: draft.gw_key,
    gw_num: draft.gw_num,
    sort_order: draft.sort_order,
    is_deleted: 0,
    payload_json: JSON.stringify(draft),
  };
});
const jsBramannPredRt = computeBramannPredictionData({ league_id: 5349 }, bpredRoundTripOverrides, fixturesIndex);
assert.equal(jsBramannPredRt.total_season_turnover, pyBramannPred.total_season_turnover, 'Bramann Pred round-trip turnover mismatch');
assert.deepEqual(
  jsBramannPredRt.cumulative_standings.map(c => [c.player.display_name, c.net]),
  pyBramannPred.cumulative_standings.map(c => [c.player.display_name, c.net]),
  'Bramann Pred round-trip standings mismatch'
);
console.log(`   ✅ Bramann Prediction OK (${pyBramannPred.gameweeks.length} GWs, ${pyBramannPred.total_season_matches} matches, turnover ${pyBramannPred.total_season_turnover} THB)`);

console.log('2. Testing Shi\'62 Special text parser & compute parity...');
const rawShi62Txt = readTxt('config/shi62_special.txt');
const parsedShi62 = parseShi62PredictionText(rawShi62Txt);
const shi62Overrides = parsedShi62.gameweeks.map((gw) => ({
  game_type: 'shi62_special',
  gw_key: gw.gw_key,
  gw_num: gw.gw_num,
  sort_order: gw.sort_order,
  is_deleted: 0,
  payload_json: JSON.stringify(gw),
}));
const jsShi62 = computeShi62SpecialData({ league_id: 187827 }, shi62Overrides, fixturesIndex);

assert.equal(jsShi62.gameweeks.length, pyShi62.gameweeks.length, 'Shi62 GW count mismatch');
assert.equal(jsShi62.total_season_matches, pyShi62.total_season_matches, 'Shi62 total_season_matches mismatch');
assert.equal(jsShi62.total_season_turnover, pyShi62.total_season_turnover, 'Shi62 total_season_turnover mismatch');

for (let gi = 0; gi < pyShi62.gameweeks.length; gi++) {
  const pyGw = pyShi62.gameweeks[gi];
  const jsGw = jsShi62.gameweeks[gi];
  assert.equal(jsGw.name, pyGw.name, `Shi62 GW name mismatch at ${gi}`);
  assert.equal(jsGw.total_pool, pyGw.total_pool, `Shi62 total_pool mismatch in ${pyGw.name}`);
  assert.equal(jsGw.matches.length, pyGw.matches.length, `Shi62 match count mismatch in ${pyGw.name}`);
  for (let mi = 0; mi < pyGw.matches.length; mi++) {
    const pm = pyGw.matches[mi];
    const jm = jsGw.matches[mi];
    assert.equal(jm.pool, pm.pool, `Shi62 ${pyGw.name} M${mi + 1} pool mismatch`);
    assert.equal(jm.status, pm.status, `Shi62 ${pyGw.name} M${mi + 1} status mismatch`);
    assert.equal(jm.winning_option, pm.winning_option, `Shi62 ${pyGw.name} M${mi + 1} winning_option mismatch`);
    assert.deepEqual(jm.payouts, pm.payouts, `Shi62 ${pyGw.name} M${mi + 1} payouts mismatch`);
  }
}

assert.equal(jsShi62.cumulative_standings.length, pyShi62.cumulative_standings.length, 'Shi62 cum length mismatch');
for (let i = 0; i < pyShi62.cumulative_standings.length; i++) {
  const pc = pyShi62.cumulative_standings[i];
  const jc = jsShi62.cumulative_standings[i];
  assert.equal(jc.player.display_name, pc.player.display_name, `Shi62 cum rank ${i + 1} player mismatch`);
  assert.equal(jc.net, pc.net, `Shi62 cum net mismatch for ${pc.player.display_name}`);
  assert.equal(jc.won, pc.won, `Shi62 cum won mismatch for ${pc.player.display_name}`);
  assert.equal(jc.lost, pc.lost, `Shi62 cum lost mismatch for ${pc.player.display_name}`);
  assert.equal(jc.push, pc.push, `Shi62 cum push mismatch for ${pc.player.display_name}`);
}

const shi62RoundTripOverrides = pyShi62.gameweeks.map((gw) => {
  const draft = exportGwToEditableDraft('shi62_special', gw);
  return {
    game_type: 'shi62_special',
    gw_key: draft.gw_key,
    gw_num: draft.gw_num,
    sort_order: draft.sort_order,
    is_deleted: 0,
    payload_json: JSON.stringify(draft),
  };
});
const jsShi62Rt = computeShi62SpecialData({ league_id: 187827 }, shi62RoundTripOverrides, fixturesIndex);
assert.equal(jsShi62Rt.total_season_turnover, pyShi62.total_season_turnover, 'Shi62 round-trip turnover mismatch');
assert.deepEqual(
  jsShi62Rt.cumulative_standings.map(c => [c.player.display_name, c.net]),
  pyShi62.cumulative_standings.map(c => [c.player.display_name, c.net]),
  'Shi62 round-trip standings mismatch'
);
console.log(`   ✅ Shi'62 Special OK (${pyShi62.gameweeks.length} GWs, ${pyShi62.total_season_matches} matches, turnover ${pyShi62.total_season_turnover} THB)`);

console.log('3. Testing Bramann Challenge compute & round-trip parity...');
const rawChalConfig = readJson('config/bramann_challenge.json');
const chalOverrides = (rawChalConfig.gameweeks || []).map((gw) => ({
  game_type: 'bramann_challenge',
  gw_key: gw.name || `GW${gw.gw}`,
  gw_num: gw.gw,
  sort_order: 1,
  is_deleted: 0,
  payload_json: JSON.stringify({ gw_key: gw.name || `GW${gw.gw}`, gw_num: gw.gw, sort_order: 1, matches: gw.matches }),
}));
const jsBramannChal = computeBramannChallengeData({ league_id: 5349 }, chalOverrides, league5349Data);

assert.equal(jsBramannChal.gameweeks.length, pyBramannChal.gameweeks.length, 'Challenge GW count mismatch');
assert.equal(jsBramannChal.total_season_matches, pyBramannChal.total_season_matches, 'Challenge matches count mismatch');
assert.equal(jsBramannChal.total_season_turnover, pyBramannChal.total_season_turnover, 'Challenge turnover mismatch');

for (let gi = 0; gi < pyBramannChal.gameweeks.length; gi++) {
  const pyGw = pyBramannChal.gameweeks[gi];
  const jsGw = jsBramannChal.gameweeks[gi];
  for (let mi = 0; mi < pyGw.matches.length; mi++) {
    const pm = pyGw.matches[mi];
    const jm = jsGw.matches[mi];
    assert.equal(jm.team1_pts, pm.team1_pts, `Challenge ${pyGw.name} M${mi + 1} team1_pts mismatch`);
    assert.equal(jm.team2_pts, pm.team2_pts, `Challenge ${pyGw.name} M${mi + 1} team2_pts mismatch`);
    assert.equal(jm.winning_side, pm.winning_side, `Challenge ${pyGw.name} M${mi + 1} winning_side mismatch`);
    assert.equal(jm.pool, pm.pool, `Challenge ${pyGw.name} M${mi + 1} pool mismatch`);
    assert.deepEqual(jm.payouts, pm.payouts, `Challenge ${pyGw.name} M${mi + 1} payouts mismatch`);
  }
}
assert.deepEqual(
  jsBramannChal.cumulative_standings.map(c => [c.player.display_name, c.net, c.won, c.lost]),
  pyBramannChal.cumulative_standings.map(c => [c.player.display_name, c.net, c.won, c.lost]),
  'Challenge cumulative standings mismatch'
);

const chalRoundTripOverrides = pyBramannChal.gameweeks.map((gw) => {
  const draft = exportGwToEditableDraft('bramann_challenge', gw);
  return {
    game_type: 'bramann_challenge',
    gw_key: draft.gw_key,
    gw_num: draft.gw_num,
    sort_order: draft.sort_order,
    is_deleted: 0,
    payload_json: JSON.stringify(draft),
  };
});
const jsBramannChalRt = computeBramannChallengeData({ league_id: 5349 }, chalRoundTripOverrides, league5349Data);
assert.equal(jsBramannChalRt.total_season_turnover, pyBramannChal.total_season_turnover, 'Challenge round-trip turnover mismatch');
console.log(`   ✅ Bramann Challenge OK (${pyBramannChal.gameweeks.length} GWs, ${pyBramannChal.total_season_matches} matches, turnover ${pyBramannChal.total_season_turnover} THB)`);

const sharedTeams = readJson('config/minigame_teams.json');
assert.deepEqual(LIVESCORE_TEAMS, sharedTeams, 'workers/minigame-engine.js LIVESCORE_TEAMS must stay in parity with config/minigame_teams.json');

console.log('4. Testing LINE invisible Unicode (\\u200b / \\u00a0) sanitization...');
const zwBramannTxt = '\u200bGW17\u200b\n\u200bEVE -0.5 vs SUN\n\u200bEVE\u00a0Bx5\n\u200bSUN\u00a0Oakx5\n\n\u200bFUL v BHA -0.5\n\u200bFUL jrj\n\u200bBHA Dotmanx5';
const zwBramannParsed = parseBramannPredictionText(zwBramannTxt);
assert.equal(zwBramannParsed.gameweeks.length, 1, 'Zero-width space Bramann GW parse failed');
assert.equal(zwBramannParsed.gameweeks[0].gw_key, 'GW17');
assert.equal(zwBramannParsed.gameweeks[0].matches.length, 2);
assert.equal(zwBramannParsed.warnings.length, 0, `Unexpected warnings with zero-width chars: ${JSON.stringify(zwBramannParsed.warnings)}`);
for (const m of zwBramannParsed.gameweeks[0].matches) {
  assert(!/[\u200B-\u200D\uFEFF\u2060\u00AD\u00A0]/.test(JSON.stringify(m)), `Invisible char leaked into Bramann match: ${JSON.stringify(m)}`);
}
const zwBramannValidated = validateMinigameGwPayload('bramann_prediction', {
  ...zwBramannParsed.gameweeks[0],
  matches: [{
    ...zwBramannParsed.gameweeks[0].matches[0],
    title: '\u200bEVE -0.5 vs SUN',
    side1_code: '\u200bEVE',
  }],
});
assert.equal(zwBramannValidated.ok, true, 'validateMinigameGwPayload rejected sanitized Bramann payload');
assert.equal(zwBramannValidated.normalized.matches[0].title, 'EVE -0.5 vs SUN');
assert.equal(zwBramannValidated.normalized.matches[0].side1_code, 'EVE');

const zwShi62Txt = '\u200bGW17\u200b\n\u200bEVE -0.5 v SUN\n\u200bEVE / \u200bOo Totti\n\u200bSUN / \u200bDow\n\n\u200bFUL v BHA -0.5\n\u200bFUL / Oo\n\u200bBHA / Boy';
const zwShi62Parsed = parseShi62PredictionText(zwShi62Txt);
assert.equal(zwShi62Parsed.gameweeks.length, 1, 'Zero-width space Shi62 GW parse failed');
assert.equal(zwShi62Parsed.gameweeks[0].gw_key, 'GW17');
assert.equal(zwShi62Parsed.gameweeks[0].matches.length, 2);
assert.equal(zwShi62Parsed.warnings.length, 0, `Unexpected Shi62 warnings with zero-width chars: ${JSON.stringify(zwShi62Parsed.warnings)}`);
for (const m of zwShi62Parsed.gameweeks[0].matches) {
  assert(!/[\u200B-\u200D\uFEFF\u2060\u00AD\u00A0]/.test(JSON.stringify(m)), `Invisible char leaked into Shi62 match: ${JSON.stringify(m)}`);
}
assert.equal(stripInvisibleChars('\u200b\u00a0Hello\uFEFF'), ' Hello');
console.log('   ✅ Invisible LINE Unicode sanitization OK (Bramann + Shi62 + validateMinigameGwPayload)');

console.log('5. Testing P1-9 split Asian handicap (-0.5/-1), structured Shi62 handicap sync & payload validation...');
const splitBramann = parseBramannPredictionText('GW17\nARS -0.5/-1 : CHE\n\nARS Oak\n\nCHE Oo');
assert.equal(splitBramann.gameweeks.length, 1);
assert.equal(splitBramann.gameweeks[0].matches[0].side1_handicap, '-0.5/-1', `Expected -0.5/-1, got ${splitBramann.gameweeks[0].matches[0].side1_handicap}`);
const splitFixtures = buildFixturesIndex({
  events: { '17': [{ id: 999, home: 'ARS', away: 'CHE', home_score: 2, away_score: 0, started: true, finished: true, finished_provisional: true, postponed: false }] },
});
const splitBramannComputed = computeBramannPredictionData({ league_id: 5349 }, [{
  game_type: 'bramann_prediction', gw_key: 'GW17', gw_num: 17, sort_order: 1, is_deleted: 0,
  payload_json: JSON.stringify(splitBramann.gameweeks[0]),
}], splitFixtures);
assert.equal(splitBramannComputed.gameweeks[0].matches[0].settled_by, 'pending', 'Split handicap -0.5/-1 must stay pending for manual settlement');
assert.equal(splitBramannComputed.gameweeks[0].matches[0].winning_side, null);

const splitShi62 = parseShi62PredictionText('GW17\nARS -0.5/-1 v CHE\nARS / Oo\nCHE / Dow');
assert.equal(splitShi62.gameweeks[0].matches[0].side1_handicap, '-0.5/-1');
const splitShi62Computed = computeShi62SpecialData({ league_id: 187827 }, [{
  game_type: 'shi62_special', gw_key: 'GW17', gw_num: 17, sort_order: 1, is_deleted: 0,
  payload_json: JSON.stringify(splitShi62.gameweeks[0]),
}], splitFixtures);
assert.equal(splitShi62Computed.gameweeks[0].matches[0].settled_by, 'pending', 'Shi62 split handicap -0.5/-1 must stay pending');

// Structured Shi62 handicap edit should win even if stale title still says -0.5
const editedShi62Computed = computeShi62SpecialData({ league_id: 187827 }, [{
  game_type: 'shi62_special', gw_key: 'GW17', gw_num: 17, sort_order: 1, is_deleted: 0,
  payload_json: JSON.stringify({
    gw_key: 'GW17', gw_num: 17, sort_order: 1,
    matches: [{
      title: 'ARS (-0.5) vs CHE',
      side1_code: 'ARS', side2_code: 'CHE',
      side1_handicap: '-2.5', side2_handicap: '',
      options: [{ label: 'ARS', names: ['Oo'] }, { label: 'CHE', names: ['Dow'] }],
      result_mode: 'auto',
    }],
  }),
}], splitFixtures);
assert.equal(editedShi62Computed.gameweeks[0].matches[0].options[1].is_win, true, 'Structured side1_handicap=-2.5 must settle CHE winner on 2-0 score');
assert.ok(editedShi62Computed.gameweeks[0].matches[0].title.includes('-2.5'), `Title should sync to -2.5, got ${editedShi62Computed.gameweeks[0].matches[0].title}`);

// Payload validation guards
const badGwKey = validateMinigameGwPayload('bramann_prediction', {
  gw_num: 15, gw_key: 'GW16',
  matches: [{ side1_code: 'ARS', side2_code: 'CHE', side1_bets: [{ name: 'Oak', legs: 1 }], side2_bets: [{ name: 'Oo', legs: 1 }] }],
});
assert.equal(badGwKey.ok, false, 'Mismatched gw_key/gw_num must be rejected');

const badOpt2 = validateMinigameGwPayload('shi62_special', {
  gw_num: 17, gw_key: 'GW17',
  matches: [{
    side1_code: 'ARS', side2_code: 'CHE', side1_handicap: '-0.5', side2_handicap: '',
    options: [{ label: 'ARS', names: ['Oo'] }, { label: 'CHE', names: ['Dow'] }],
    result_mode: 'opt_2',
  }],
});
assert.equal(badOpt2.ok, false, 'opt_2 on 2-option Shi62 match must be rejected');
console.log('   ✅ Split handicap (-0.5/-1), structured Shi62 sync & payload validation OK');

console.log('6. Testing malformed LINE text: JS and Python must settle the same money and report the same problems...');
const caseFixtures = {
  // GW16: FPL moved ARS v CHE to another week, only AVL v LIV is left
  events: Object.fromEntries(['14', '15', '16', '17'].map((gw) => [gw, [
    { id: Number(gw) * 10 + 1, home: 'AVL', away: 'LIV', home_score: 2, away_score: 5, started: true, finished: true, finished_provisional: true, postponed: false },
    { id: Number(gw) * 10 + 2, home: 'ARS', away: 'CHE', home_score: 2, away_score: 0, started: true, finished: true, finished_provisional: true, postponed: false },
  ].slice(0, gw === '16' ? 1 : 2)])),
};
const B = 'bramann';
const S = 'shi62';
// [name, game, text, expected problem codes, expected turnover in THB]
const textCases = [
  ['clean text', B, 'GW14\nARS vs CHE\nARS oakx5 B\nCHE Dotmanx5 jrj', [], 600],
  ['legs above 5', B, 'GW14\nARS vs CHE\nARS oakx10\nCHE B', ['legs_out_of_range'], 500],
  ['zero legs', B, 'GW14\nARS vs CHE\nARS oakx3\nCHE Bx0', ['legs_out_of_range'], 300],
  ['space before multiplier', B, 'GW14\nARS vs CHE\nARS oak x5 B\nCHE Dotman', [], 600],
  ['space inside multiplier', B, 'GW14\nARS vs CHE\nARS oak x 5 Bx 2\nCHE Dotman', [], 700],
  ['multiplication sign', B, 'GW14\nARS vs CHE\nARS oak×5 B × 3\nCHE Dotman', [], 800],
  ['player named 67 is not a multiplier', B, 'GW14\nARS vs CHE\nARS 67 oak\nCHE Dotman', [], 200],
  ['multiplier without a name', B, 'GW14\nARS vs CHE\nARS x5 oak 3\nCHE Dotman', ['orphan_multiplier', 'orphan_multiplier'], 100],
  ['space in GW header', B, 'GW 14\nARS vs CHE\nARS oak\nCHE B', [], 100],
  ['missing side before the next match', B, 'GW14\nARS vs CHE\nARS oak\n\nAVL vs LIV\nAVL B\nLIV jrj', ['missing_side'], 100],
  ['missing side before the next GW', B, 'GW14\nARS vs CHE\nARS oak\nGW15\nAVL vs LIV\nAVL B\nLIV jrj', ['missing_side'], 100],
  ['missing side at the end', B, 'GW14\nARS vs CHE\nARS oak', ['missing_side'], 0],
  ['side with no bettors is allowed', B, 'GW14\nARS vs CHE\nARS\nCHE oak', [], 0],
  ['wrapped bettor line', B, 'GW14\nARS vs CHE\nARS oak\nCHE B\njrjx5 Hong', ['ignored_line'], 100],
  ['both sides ticked', B, 'GW14\nARS vs CHE\nARS oak ✅\nCHE B ✅', ['multiple_winners'], 0],
  ['same player on both sides', B, 'GW14\nARS vs CHE\nARS oak B\nCHE oak', ['same_player_both_sides'], 200],
  ['repeated GW header', B, 'GW14\nARS vs CHE\nARS oak\nCHE B\nGW15\nARS vs CHE\nARS oak\nCHE B\nGW14\nAVL vs LIV\nAVL oak\nLIV B', ['duplicate_gw'], 300],
  ['no GW header', B, 'ARS vs CHE\nARS oak\nCHE B', ['missing_gw_header'], 100],
  ['unknown name', B, 'GW14\nARS vs CHE\nARS zzguest\nCHE B', ['unknown_name'], 100],
  ['match FPL moved to another GW', B, 'GW16\nARS vs CHE\nARS oak\nCHE B\n\nAVL vs LIV\nAVL oak\nLIV B', [], 100],
  ['clean text', S, 'GW14\nAVL v LIV\nAVL / Oo\nLIV / Dow', [], 100],
  ['UCL heading after an EPL match', S, 'GW14\nAVL v LIV\nAVL / Oo\nLIV / Dow\nUCL\nARS v BAY\nARS / Oo\nBAY / Dow', [], 100],
  ['UCL heading before the next GW', S, 'GW14\nAVL v LIV\nAVL / Oo\nLIV / Dow\nUCL\nGW15\nARS v CHE\nARS / Oo\nCHE / Dow', [], 200],
  ['EPL heading after a UCL match', S, 'GW14\nUCL\nARS v CHE\nARS / Oo\nCHE / Dow\nEPL\nAVL v LIV\nAVL / Oo\nLIV / Dow', [], 100],
  ['space in GW header', S, 'GW 14\nAVL v LIV\nAVL / Oo\nLIV / Dow', [], 100],
  ['two options ticked', S, 'GW14\nAVL v LIV\nAVL / Oo ✅\nd / Totti Sia\nLIV / Dow ✅', ['multiple_winners'], 0],
  ['only one option', S, 'GW14\nAVL v LIV\nAVL / Oo\nARS v CHE\nARS / Oo\nCHE / Dow', ['option_count'], 100],
  ['same player in two options', S, 'GW14\nAVL v LIV\nAVL / Oo Sia\nLIV / Dow Oo', ['same_player_both_sides'], 100],
  ['repeated GW header in a row', S, 'GW14\nAVL v LIV\nAVL / Oo\nLIV / Dow\nGW14\nARS v CHE\nARS / Oo\nCHE / Dow', ['duplicate_gw'], 200],
  ['repeated GW header later', S, 'GW14\nAVL v LIV\nAVL / Oo\nLIV / Dow\nGW15\nAVL v LIV\nAVL / Oo\nLIV / Dow\nGW14\nARS v CHE\nARS / Oo\nCHE / Dow', ['duplicate_gw'], 300],
  ['no GW header', S, 'AVL v LIV\nAVL / Oo\nLIV / Dow', ['missing_gw_header'], 100],
  ['match FPL moved to another GW', S, 'GW16\nARS v CHE\nARS / Oo\nCHE / Dow\nAVL v LIV\nAVL / Oo\nLIV / Dow', [], 100],
  ['club that plays someone else in that GW', S, 'GW16\nARS v LIV\nARS / Oo\nLIV / Dow', [], 0],
  ['multiplier is not used here', S, 'GW14\nAVL v LIV\nAVL / Oo x5\nLIV / Dow', ['unknown_name'], 200],
];

const pyRun = spawnSync('python3', ['-c', `
import json, os, sys, tempfile
from parse_bramann_games import parse_bramann_prediction_file
from parse_shi62_special import parse_shi62_file
src = json.load(sys.stdin)
out = []
with tempfile.TemporaryDirectory() as tmp:
    fx, txt = os.path.join(tmp, "fx.json"), os.path.join(tmp, "case.txt")
    with open(fx, "w", encoding="utf-8") as f:
        json.dump(src["fixtures"], f)
    for game, text in src["cases"]:
        with open(txt, "w", encoding="utf-8") as f:
            f.write(text)
        issues = []
        parse = parse_bramann_prediction_file if game == "bramann" else parse_shi62_file
        out.append({"data": parse(txt, fixtures_path=fx, issues=issues), "issues": issues})
print(json.dumps(out))
`], {
  cwd: ROOT,
  input: JSON.stringify({ fixtures: caseFixtures, cases: textCases.map(c => [c[1], c[2]]) }),
  encoding: 'utf8',
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
});
assert.equal(pyRun.status, 0, `Python parser failed on malformed text: ${pyRun.stderr}`);
const pyCases = JSON.parse(pyRun.stdout);
const caseIndex = buildFixturesIndex(caseFixtures);

const moneyView = (data) => ({
  turnover: data.total_season_turnover,
  matches: data.total_season_matches,
  nets: Object.fromEntries(data.cumulative_standings.map(c => [c.player.display_name, c.net]).sort()),
  gameweeks: [...data.gameweeks].sort((a, b) => a.name.localeCompare(b.name)).map(g => ({
    name: g.name,
    matches: g.matches.map(m => ({ title: m.title, pool: m.pool, status: m.status, settled_by: m.settled_by, payouts: m.payouts })),
  })),
});
const issueView = (list) => list.map(x => `${x.line}|${x.code}|${x.gw_key}|${x.token}`).sort();

textCases.forEach(([name, game, text, expectedCodes, expectedTurnover], idx) => {
  const label = `${game}: ${name}`;
  const isBramann = game === B;
  const gameType = isBramann ? 'bramann_prediction' : 'shi62_special';
  const parsed = (isBramann ? parseBramannPredictionText : parseShi62PredictionText)(text);
  const rows = parsed.gameweeks.map(gw => ({
    game_type: gameType, gw_key: gw.gw_key, gw_num: gw.gw_num, sort_order: gw.sort_order, is_deleted: 0, payload_json: JSON.stringify(gw),
  }));
  assert.equal(new Set(rows.map(r => r.gw_key)).size, rows.length, `${label}: each GW must appear once`);
  const js = (isBramann ? computeBramannPredictionData : computeShi62SpecialData)({ league_id: 1 }, rows, caseIndex);
  const jsIssues = [
    ...parsed.issues,
    ...parsed.warnings.map(w => ({ line: w.line, code: 'unknown_name', gw_key: w.gw_key, token: w.raw_name })),
  ];
  const py = pyCases[idx];
  assert.deepEqual(moneyView(js), moneyView(py.data), `${label}: JS and Python settle different money`);
  assert.deepEqual(issueView(jsIssues), issueView(py.issues), `${label}: JS and Python report different problems`);
  assert.deepEqual(jsIssues.map(x => x.code).sort(), [...expectedCodes].sort(), `${label}: unexpected problems`);
  assert.equal(js.total_season_turnover, expectedTurnover, `${label}: unexpected turnover`);
  const netSum = js.cumulative_standings.reduce((s, c) => s + c.net, 0);
  assert.equal(netSum, 0, `${label}: nets must sum to 0`);
});
for (const [game, parsed] of [[B, parsedBramann], [S, parsedShi62]]) {
  const errors = parsed.issues.filter(x => x.code !== 'same_player_both_sides');
  assert.deepEqual(errors, [], `${game}: live config text must stay free of errors`);
}
console.log(`   ✅ ${textCases.length} malformed-text cases OK (JS = Python, 0 THB delta)`);

console.log('7. Testing cup matches (UCL / FA Cup / Carabao) that wait for a result typed by hand...');
{
  const cupView = (data) => data.gameweeks.flatMap(g => g.matches.map(m => [g.name, m.status, m.settled_by]));
  const at = textCases.findIndex(([name]) => name === 'UCL heading after an EPL match');
  const parsed = parseShi62PredictionText(textCases[at][2]);
  assert.deepEqual(parsed.gameweeks[0].matches.map(m => m.result_mode), ['auto', 'pending']);
  const compute = (gws) => computeShi62SpecialData({ league_id: 1 }, gws.map(gw => ({ gw_key: gw.gw_key, gw_num: gw.gw_num, sort_order: 1, is_deleted: 0, payload_json: JSON.stringify(gw) })), caseIndex);
  const js = compute(parsed.gameweeks);
  assert.deepEqual(cupView(js), cupView(pyCases[at].data), 'JS and Python must agree on a cup match without a result');
  assert.equal(js.gameweeks[0].matches[1].settled_by, 'pending', 'a cup match without a result is waiting, not cancelled');
  const draft = exportGwToEditableDraft('shi62_special', js.gameweeks[0]);
  assert.equal(draft.matches[1].result_mode, 'pending', 'opening and saving it again must not change that');
  draft.matches[1].result_mode = 'auto';
  assert.equal(compute([draft]).gameweeks[0].matches[1].settled_by, 'pending', 'auto cannot settle a cup match');
  draft.matches[1].result_mode = 'void';
  assert.equal(compute([draft]).gameweeks[0].matches[1].settled_by, 'manual', 'an admin can still cancel it');
}
{
  const settledBy = (name, game) => pyCases[textCases.findIndex(c => c[0] === name && c[1] === game)].data.gameweeks[0].matches.map(m => m.settled_by);
  for (const game of [B, S]) assert.equal(settledBy('match FPL moved to another GW', game)[0], 'postponed', `${game}: both clubs are idle, so the match was moved`);
  assert.deepEqual(settledBy('club that plays someone else in that GW', S), ['pending'], 'LIV plays in GW16, so the text may be wrong: wait for the admin');
}
console.log('   ✅ Cup matches wait for a result in both languages');

console.log('\n🎉 ALL PARITY CHECKS PASSED (0 THB DELTA ACROSS ALL HISTORICAL DATA & DRAFT ROUND-TRIPS)');
