/**
 * Shared Pure-JS Mini-Game Engine for FPLSaWaDiKa (Prediction & Challenge)
 * Zero DOM / Zero Node dependencies — runs identically on:
 *   1. Cloudflare Workers (minigame-api.js)
 *   2. Browser Runtime & Admin Studio (bundled via esbuild)
 *   3. Automated Parity & E2E Tests (Node.js ESM)
 *
 * Parity targets:
 *   - fpl_prediction_settlement.py
 *   - parse_bramann_games.py
 *   - parse_shi62_special.py
 */

export const AUTO_SETTLE_MIN_GW = 13;

export const ALLOWED_GAME_TYPES = ['bramann_prediction', 'bramann_challenge', 'shi62_special'];

export const TEAM_CODE_ALIASES = {
  BRI: 'BHA',
  CPL: 'CRY',
  FLU: 'FUL',
  SPU: 'TOT',
  WHA: 'WHU',
};

export const LIVESCORE_LOCAL_ASSET_DIR = 'images/teams';

export const LIVESCORE_TEAMS = {
  ARS: { name: 'Arsenal', code: 'ars', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/ars.png` },
  AVL: { name: 'Aston Villa', code: 'avl', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/avl.png` },
  BOU: { name: 'AFC Bournemouth', code: 'bou', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/bou.png` },
  BRE: { name: 'Brentford', code: 'bre', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/bre.png` },
  BHA: { name: 'Brighton', code: 'bha', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/bha.png` },
  BRI: { name: 'Brighton', code: 'bha', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/bha.png` },
  CHE: { name: 'Chelsea', code: 'che', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/che.png` },
  CRY: { name: 'Crystal Palace', code: 'cry', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/cry.png` },
  CPL: { name: 'Crystal Palace', code: 'cry', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/cry.png` },
  EVE: { name: 'Everton', code: 'eve', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/eve.png` },
  FUL: { name: 'Fulham', code: 'ful', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/ful.png` },
  FLU: { name: 'Fulham', code: 'ful', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/ful.png` },
  IPS: { name: 'Ipswich Town', code: 'ips', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/ips.png` },
  LEE: { name: 'Leeds United', code: 'lee', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/lee.png` },
  LIV: { name: 'Liverpool', code: 'liv', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/liv.png` },
  MCI: { name: 'Manchester City', code: 'mci', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/mci.png` },
  MUN: { name: 'Manchester United', code: 'mun', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/mun.png` },
  NEW: { name: 'Newcastle United', code: 'new', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/new.png` },
  NFO: { name: 'Nottingham Forest', code: 'nfo', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/nfo.png` },
  SPU: { name: 'Tottenham Hotspur', code: 'tot', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/tot.png` },
  TOT: { name: 'Tottenham Hotspur', code: 'tot', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/tot.png` },
  SUN: { name: 'Sunderland', code: 'sun', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/sun.png` },
  HUL: { name: 'Hull City', code: 'hul', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/hul.png` },
  COV: { name: 'Coventry City', code: 'cov', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/cov.png` },
  WOL: { name: 'Wolves', code: 'wol', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/wol.png` },
  WHU: { name: 'West Ham United', code: 'whu', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/whu.png` },
  WHA: { name: 'West Ham United', code: 'whu', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/whu.png` },
  LEI: { name: 'Leicester City', code: 'lei', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/lei.png` },
  SOU: { name: 'Southampton', code: 'sou', logo: `${LIVESCORE_LOCAL_ASSET_DIR}/sou.png` },
  BAY: { name: 'Bayern Munich', code: 'bay', logo: '' },
  COM: { name: 'Como', code: 'com', logo: '' },
};

// Nicknames and team names only. These maps ship in public JS next to money won/lost,
// so never add members' real names here (audit Med #29).
export const BRAMANN_PLAYER_MAPPING = {
  jrj: { entry_id: 1154605, display_name: 'jrj', team_name: '67' },
  jrjl: { entry_id: 1154605, display_name: 'jrj', team_name: '67' },
  '67': { entry_id: 1154605, display_name: 'jrj', team_name: '67' },
  anuth: { entry_id: 226, display_name: 'Anuth', team_name: 'van Xke' },
  van: { entry_id: 226, display_name: 'Anuth', team_name: 'van Xke' },
  oak: { entry_id: 7501, display_name: 'Oak', team_name: 'BMFC™' },
  bmfc: { entry_id: 7501, display_name: 'Oak', team_name: 'BMFC™' },
  oo: { entry_id: 837763, display_name: 'Oo', team_name: 'Oöraora Grandé' },
  ooraola: { entry_id: 837763, display_name: 'Oo', team_name: 'Oöraora Grandé' },
  auau: { entry_id: 2160906, display_name: 'HereAu', team_name: 'HereAu' },
  hereau: { entry_id: 2160906, display_name: 'HereAu', team_name: 'HereAu' },
  hong: { entry_id: 1151793, display_name: 'Hong', team_name: 'Univerpool' },
  univerpool: { entry_id: 1151793, display_name: 'Hong', team_name: 'Univerpool' },
  b: { entry_id: 268461, display_name: 'B', team_name: 'Pongacku' },
  pongacku: { entry_id: 268461, display_name: 'B', team_name: 'Pongacku' },
  dotman: { entry_id: 1163206, display_name: 'Dotman', team_name: 'Dotman 2026' },
  '4our': { entry_id: 171774, display_name: '4OUR', team_name: '4OUR' },
  '4': { entry_id: 171774, display_name: '4OUR', team_name: '4OUR' },
  kwang: { entry_id: 8169868, display_name: 'kwang', team_name: 'KwangSettha' },
  fee: { entry_id: null, display_name: 'Fee', team_name: 'ผู้ร่วมทายผล', is_guest: true },
  f: { entry_id: null, display_name: 'Fee', team_name: 'ผู้ร่วมทายผล', is_guest: true },
  natee: { entry_id: 2477350, display_name: 'Natee', team_name: '-Nk_KOP' },
  vares: { entry_id: 693142, display_name: 'Vares', team_name: 'Putun KNVB' },
  tanong: { entry_id: 132673, display_name: 'Tanong', team_name: 'NUKE-UTD®' },
  ravi: { entry_id: 1645622, display_name: 'Ravi', team_name: 'Micchester United' },
  vej: { entry_id: 1742533, display_name: 'Vej', team_name: 'CasanoVej' },
  falco: { entry_id: 1243502, display_name: 'Falco', team_name: 'Falco.245' },
  jatsada: { entry_id: 2316037, display_name: 'Jatsada', team_name: 'Talidtidty' },
  sema: { entry_id: 3781407, display_name: 'Sema', team_name: 'golden club' },
  supalerk: { entry_id: 9151303, display_name: 'Supalerk', team_name: "Supalerk's Team" },
  micky: { entry_id: 306983, display_name: 'Micky', team_name: 'GEMINI UNITED', is_guest: true },
};

export const SHI62_PLAYER_MAPPING = {
  tong: { entry_id: 1309919, display_name: 'Tong', team_name: 'amornTong' },
  oo: { entry_id: 837763, display_name: 'Oo', team_name: 'Oöraora Grandé' },
  riin: { entry_id: 2342390, display_name: 'Riin', team_name: 'Riin FC' },
  totti: { entry_id: 720631, display_name: 'Totti', team_name: 'Totti Toon Army' },
  poang: { entry_id: 1153245, display_name: 'Poang', team_name: 'The Cannon' },
  oan: { entry_id: 7601484, display_name: 'Oan', team_name: 'Benjamin Seskooan' },
  sia: { entry_id: 3508212, display_name: 'Sia', team_name: 'SiaLeela' },
  mai: { entry_id: 1312974, display_name: 'Mai', team_name: "Emery's Revenge" },
  boy: { entry_id: 2804957, display_name: 'Boy', team_name: 'Carrickysseus' },
  bert: { entry_id: 4549514, display_name: 'Bert', team_name: "Bluebert's Team" },
  'pong+': { entry_id: 5340913, display_name: 'Pong+', team_name: 'Winwinwin' },
  dow: { entry_id: 5463640, display_name: 'Dow', team_name: 'Bruno Carrick' },
  nod: { entry_id: null, display_name: 'Nod', team_name: 'เล่นเฉพาะมินิเกม', is_guest: true },
};

const SHI62_ALIASES = {
  poang: 'poang', 'ป๋อง': 'poang', 'เป๋ง': 'poang',
  'pong+': 'pong+', pong: 'pong+', 'โป้ง': 'pong+', win: 'pong+', winwinwin: 'pong+',
  boy: 'boy', 'ดี้': 'boy',
  sia: 'sia', 'เสี่ย': 'sia',
  dow: 'dow', 'ดาว': 'dow', bruno: 'dow',
  oo: 'oo', 'อู๋': 'oo',
  nod: 'nod', 'น็อด': 'nod',
  riin: 'riin', rin: 'riin', 'ริน': 'riin', warin: 'riin',
  totti: 'totti', 'ต็อต': 'totti',
  tong: 'tong', 'ต๋อง': 'tong', amorn: 'tong',
  oan: 'oan', 'อ้วน': 'oan', seskooan: 'oan',
  mai: 'mai', 'ใหม่': 'mai', rati: 'mai',
  bert: 'bert', 'เบิร์ท': 'bert', bluebert: 'bert',
};

function pythonCapitalize(str) {
  const s = String(str || '');
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function stripInvisibleChars(val) {
  return String(val === null || val === undefined ? '' : val)
    .replace(/[\u200B-\u200D\uFEFF\u2060\u00AD]/g, '')
    .replace(/\u00A0/g, ' ');
}

export function normalizeTeamCode(code) {
  const clean = String(code || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  return TEAM_CODE_ALIASES[clean] || clean;
}

export function resolveLivescoreTeam(label, matchTitle = '', sideIndex = 1) {
  const raw = String(label || '').trim();
  const clean = raw.toUpperCase().replace(/[.\/]+$/, '');
  if (clean && (clean.length <= 2 || clean === 'I' || clean === 'S' || clean === 'B') && matchTitle) {
    const parts = String(matchTitle).split(/\s+vs\s+/i);
    if (parts.length === 2) {
      const targetPart = sideIndex === 1 ? parts[0] : parts[1];
      const words = targetPart.match(/[A-Za-z]+/g);
      if (words && words.length > 0) {
        const cand = words[0].toUpperCase();
        if (cand.startsWith(clean) && LIVESCORE_TEAMS[cand]) return LIVESCORE_TEAMS[cand];
        if (LIVESCORE_TEAMS[clean]) return LIVESCORE_TEAMS[clean];
        if (LIVESCORE_TEAMS[cand]) return LIVESCORE_TEAMS[cand];
      }
    }
  }
  if (LIVESCORE_TEAMS[clean]) return LIVESCORE_TEAMS[clean];
  return { name: raw, code: clean.toLowerCase(), logo: '' };
}

export function buildPlayerResolver(gameType, extraTeams = []) {
  const isShi62 = gameType === 'shi62_special';
  const baseMap = isShi62 ? SHI62_PLAYER_MAPPING : BRAMANN_PLAYER_MAPPING;
  const extraByKey = new Map();
  if (Array.isArray(extraTeams)) {
    for (const t of extraTeams) {
      if (!t || typeof t !== 'object') continue;
      const tn = String(t.entry_name || t.team_name || '').trim();
      const pn = String(t.player_name || '').trim();
      const eid = Number(t.entry_id) || null;
      if (!tn && !pn) continue;
      const obj = {
        entry_id: eid,
        display_name: tn || pn,
        team_name: tn || pn,
        is_guest: false,
      };
      if (tn) extraByKey.set(tn.toLowerCase(), obj);
      if (pn) extraByKey.set(pn.toLowerCase(), obj);
    }
  }

  return function resolvePlayer(rawName) {
    let clean = String(rawName || '').toLowerCase().trim();
    if (isShi62 && SHI62_ALIASES[clean]) {
      clean = SHI62_ALIASES[clean];
    }
    if (baseMap[clean]) {
      return { ...baseMap[clean] };
    }
    if (extraByKey.has(clean)) {
      return { ...extraByKey.get(clean) };
    }
    const cap = pythonCapitalize(String(rawName || '').trim());
    if (isShi62) {
      return {
        entry_id: null,
        display_name: cap,
        team_name: cap,
      };
    }
    return {
      entry_id: null,
      display_name: cap,
      team_name: cap,
      is_guest: true,
    };
  };
}

export function getRosterForGame(gameType, extraTeams = []) {
  const isShi62 = gameType === 'shi62_special';
  const baseMap = isShi62 ? SHI62_PLAYER_MAPPING : BRAMANN_PLAYER_MAPPING;
  const seen = new Map();
  for (const info of Object.values(baseMap)) {
    if (!seen.has(info.display_name)) {
      seen.set(info.display_name, { ...info });
    }
  }
  if (Array.isArray(extraTeams)) {
    for (const t of extraTeams) {
      if (!t || typeof t !== 'object') continue;
      const eid = Number(t.entry_id) || null;
      const alreadyById = eid && Array.from(seen.values()).some(v => v.entry_id === eid);
      if (alreadyById) continue;
      const disp = String(t.entry_name || t.team_name || t.player_name || '').trim();
      if (disp && !seen.has(disp)) {
        seen.set(disp, {
          entry_id: eid,
          display_name: disp,
          team_name: String(t.entry_name || t.team_name || disp),
          is_guest: false,
        });
      }
    }
  }
  return Array.from(seen.values());
}

function levenshtein(a, b) {
  const s = String(a || '').toLowerCase();
  const t = String(b || '').toLowerCase();
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const dp = Array.from({ length: s.length + 1 }, () => new Array(t.length + 1).fill(0));
  for (let i = 0; i <= s.length; i++) dp[i][0] = i;
  for (let j = 0; j <= t.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s.length][t.length];
}

export function isKnownPlayerToken(rawName, gameType, extraTeams = []) {
  let clean = String(rawName || '').toLowerCase().trim();
  if (!clean) return false;
  if (gameType === 'shi62_special') {
    if (SHI62_ALIASES[clean] || SHI62_PLAYER_MAPPING[clean]) return true;
  } else {
    if (BRAMANN_PLAYER_MAPPING[clean]) return true;
  }
  if (Array.isArray(extraTeams)) {
    for (const t of extraTeams) {
      if (!t) continue;
      if (String(t.entry_name || t.team_name || '').toLowerCase().trim() === clean) return true;
      if (String(t.player_name || '').toLowerCase().trim() === clean) return true;
    }
  }
  return false;
}

export function suggestClosestPlayerAlias(rawName, gameType, extraTeams = []) {
  const clean = String(rawName || '').toLowerCase().trim();
  if (!clean || clean.length < 2) return null;
  const roster = getRosterForGame(gameType, extraTeams);
  const candidates = new Map();
  for (const r of roster) {
    candidates.set(r.display_name.toLowerCase(), r.display_name);
  }
  if (gameType === 'shi62_special') {
    for (const [k, v] of Object.entries(SHI62_ALIASES)) {
      if (SHI62_PLAYER_MAPPING[v]) candidates.set(k, SHI62_PLAYER_MAPPING[v].display_name);
    }
  } else {
    for (const [k, v] of Object.entries(BRAMANN_PLAYER_MAPPING)) {
      candidates.set(k, v.display_name);
    }
  }
  let bestDisp = null;
  let bestDist = Infinity;
  for (const [alias, disp] of candidates.entries()) {
    const d = levenshtein(clean, alias);
    if (d < bestDist) {
      bestDist = d;
      bestDisp = disp;
    }
  }
  const maxAllowed = clean.length <= 3 ? 1 : 2;
  return bestDist <= maxAllowed ? bestDisp : null;
}

export function parseBettorToken(token) {
  const t = String(token || '').trim().replace(/^[\/.]+/, '');
  const m = t.match(/[xX*×✕✖]([0-9]+)$/);
  if (m) {
    const legs = Math.max(1, Math.min(5, parseInt(m[1], 10)));
    const name = t.slice(0, m.index).trim();
    return { name, legs };
  }
  return { name: t, legs: 1 };
}

/**
 * Problems in pasted text that change who pays whom. parse_bramann_games.py and
 * parse_shi62_special.py must report the same codes on the same lines
 * (checked by tests/verify_minigame_parity.mjs).
 */
const PASTE_ISSUE_TEXT = {
  legs_out_of_range: [
    (t) => `"${t}" ใส่จำนวนขาเกินช่วง 1–5 ระบบจะปรับให้อยู่ในช่วงนี้`,
    (t) => `"${t}" is outside 1–5 legs and will be clamped to that range`,
  ],
  orphan_multiplier: [
    (t) => `"${t}" ไม่รู้ว่าเป็นของใคร ระบบจะข้ามไป`,
    (t) => `"${t}" does not belong to any name and will be skipped`,
  ],
  missing_side: [
    (t) => `คู่ "${t}" มีบรรทัดผู้ทายไม่ครบ 2 ฝั่ง`,
    (t) => `"${t}" does not have a line for both sides`,
  ],
  option_count: [
    (t) => `คู่ "${t}" ต้องมี 2 หรือ 3 ตัวเลือก`,
    (t) => `"${t}" must have 2 or 3 options`,
  ],
  multiple_winners: [
    (t) => `คู่ "${t}" ติ๊ก ✅ มากกว่าหนึ่งฝั่ง ระบบจะนับเป็นไม่มีใครได้เสีย`,
    (t) => `"${t}" has more than one ✅ and will be settled with no money won or lost`,
  ],
  same_player_both_sides: [
    (t) => `"${t}" อยู่มากกว่าหนึ่งฝั่งในคู่เดียวกัน`,
    (t) => `"${t}" appears on more than one side of the same match`,
  ],
  duplicate_gw: [
    (t) => `มีหัวข้อ ${t} ซ้ำ ระบบจะรวมทุกคู่ไว้ในสัปดาห์เดียวกัน`,
    (t) => `${t} appears more than once; all its matches are merged into one Gameweek`,
  ],
  ignored_line: [
    (t) => `อ่านบรรทัด "${t}" ไม่ได้ และจะไม่ถูกคิดเงิน`,
    (t) => `The line "${t}" could not be read and will not be counted`,
  ],
  missing_gw_header: [
    (t) => `คู่ "${t}" ไม่มีหัวข้อ GW นำหน้า`,
    (t) => `"${t}" has no GW header before it`,
  ],
};

function makePasteIssue(code, line, gwKey, token) {
  const [th, en] = PASTE_ISSUE_TEXT[code];
  return { code, line, gw_key: gwKey || '', token, message_th: th(token), message_en: en(token) };
}

const MATCH_LINE_RE = /\s+[vV:]\s+|\s+[vV][sS]\s+/;

function matchGwHeaderLine(line) {
  if (MATCH_LINE_RE.test(line)) return null;
  return line.match(/^(?:GW|W)\s*([0-9]+)(?![A-Za-z0-9])/i);
}

/** True when a line can only start the next match or Gameweek, never list bettors ("W 67" can). */
function startsNextBramannBlock(line) {
  return MATCH_LINE_RE.test(line) || /^(?:GW\s*[0-9]+|W[0-9]+)(?![A-Za-z0-9])/i.test(line);
}

/**
 * Join multipliers typed apart from the name: "oak x5", "oak x 5", "oakx 5", "oak×5" -> "oakx5".
 * Numbers that belong to nobody are returned in orphans instead of becoming a player.
 */
function joinBettorTokens(tokens, isKnownName) {
  const out = [];
  const orphans = [];
  const hasLegs = (t) => /[xX*][0-9]+$/.test(t);
  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i].replace(/[×✕✖](?=[0-9]*$)/, 'x');
    const next = tokens[i + 1] || '';
    if (/^[xX*]$/.test(tok) && /^[0-9]+$/.test(next)) {
      tok += next;
      i += 1;
    } else if (/.[xX*]$/.test(tok) && /^[0-9]$/.test(next) && !isKnownName(tok)) {
      tok += next;
      i += 1;
    }
    const mult = tok.match(/^[xX*]([0-9]+)$/);
    if (mult) {
      if (out.length > 0 && !hasLegs(out[out.length - 1])) out[out.length - 1] += `x${mult[1]}`;
      else orphans.push(tok);
    } else if (/^[0-9]+$/.test(tok) && !isKnownName(tok)) {
      orphans.push(tok);
    } else {
      out.push(tok);
    }
  }
  return { tokens: out, orphans };
}

export function parseNumericHandicap(rawHcp) {
  if (rawHcp === null || rawHcp === undefined || String(rawHcp).trim() === '') {
    return 0.0;
  }
  const text = String(rawHcp).trim();
  if (text.includes('/')) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export function buildFixturesIndex(fixturesResultsJson, liveFixturesByGw = null) {
  const index = new Map();
  const addItems = (evInt, list, isLiveOverride = false) => {
    if (!Array.isArray(list)) return;
    for (const fx of list) {
      if (!fx || typeof fx !== 'object') continue;
      const h = normalizeTeamCode(fx.home || fx.home_code || '');
      const a = normalizeTeamCode(fx.away || fx.away_code || '');
      if (!h || !a) continue;
      const key = `${evInt}|${h}|${a}`;
      if (!index.has(key)) index.set(key, []);
      const arr = index.get(key);
      if (isLiveOverride) {
        const idx = arr.findIndex(x => Number(x.id) && Number(fx.id) && Number(x.id) === Number(fx.id));
        if (idx >= 0) {
          arr[idx] = fx;
        } else {
          arr.push(fx);
        }
      } else {
        arr.push(fx);
      }
    }
  };

  const events = fixturesResultsJson && typeof fixturesResultsJson === 'object' ? fixturesResultsJson.events : null;
  if (events && typeof events === 'object') {
    for (const [evKey, fxList] of Object.entries(events)) {
      const evInt = parseInt(evKey, 10);
      if (!Number.isFinite(evInt)) continue;
      addItems(evInt, fxList, false);
    }
  }
  if (liveFixturesByGw && typeof liveFixturesByGw === 'object') {
    for (const [evKey, fxList] of Object.entries(liveFixturesByGw)) {
      const evInt = parseInt(evKey, 10);
      if (!Number.isFinite(evInt)) continue;
      addItems(evInt, fxList, true);
    }
  }
  return index;
}

/**
 * True when FPL moved this match out of the gameweek. Same rule as fixture_left_gameweek in
 * fpl_prediction_settlement.py: both clubs are idle in this gameweek but still play each other this season.
 * If one of them has another match here, the text may name the wrong club, so a person has to look at it.
 */
function fixtureLeftGameweek(fixturesIndex, gwInt, t1, t2) {
  const gwClubs = new Set();
  let stillPlanned = false;
  for (const key of fixturesIndex.keys()) {
    const [gw, home, away] = key.split('|');
    if (Number(gw) === gwInt) gwClubs.add(home).add(away);
    if ((home === t1 && away === t2) || (home === t2 && away === t1)) stillPlanned = true;
  }
  return gwClubs.size > 0 && !gwClubs.has(t1) && !gwClubs.has(t2) && stillPlanned;
}

export function resolveFixtureForMatch(fixturesIndex, gwNum, team1Code, team2Code) {
  if (!fixturesIndex || gwNum === null || gwNum === undefined) return null;
  const t1 = normalizeTeamCode(team1Code);
  const t2 = normalizeTeamCode(team2Code);
  if (!t1 || !t2 || t1 === t2) return null;
  const gwInt = parseInt(gwNum, 10);
  if (!Number.isFinite(gwInt)) return null;

  const directRaw = fixturesIndex.get(`${gwInt}|${t1}|${t2}`) || [];
  const swappedRaw = fixturesIndex.get(`${gwInt}|${t2}|${t1}`) || [];
  const direct = directRaw.filter(f => !f.postponed);
  let swapped = false;
  let candidates = direct;
  if (candidates.length === 0) {
    candidates = swappedRaw.filter(f => !f.postponed);
    swapped = candidates.length > 0;
  }

  if (candidates.length !== 1) {
    const postponedCandidates = [...directRaw, ...swappedRaw].filter(f => Boolean(f.postponed));
    if (postponedCandidates.length > 0 || (candidates.length === 0 && fixtureLeftGameweek(fixturesIndex, gwInt, t1, t2))) {
      return { done: false, postponed: true, provisional: false, t1_score: null, t2_score: null };
    }
    return null;
  }

  const fx = candidates[0];
  let hs = fx.home_score;
  let as_ = fx.away_score;
  if (swapped) {
    const tmp = hs;
    hs = as_;
    as_ = tmp;
  }
  const hasScores = Number.isInteger(hs) && Number.isInteger(as_);
  const started = Boolean(fx.started);
  const finished = Boolean(fx.finished);
  const finishedProv = Boolean(fx.finished_provisional);
  const done = Boolean(started && (finished || finishedProv) && hasScores);
  return {
    done,
    postponed: false,
    provisional: Boolean(!finished && finishedProv),
    t1_score: hasScores ? hs : null,
    t2_score: hasScores ? as_ : null,
  };
}

export function evaluateHandicapOutcome(t1Score, t2Score, h1, h2) {
  const diff = (t1Score + h1) - (t2Score + h2);
  if (Math.abs(diff) <= 1e-9) return 'draw';
  return diff > 1e-9 ? 'side1' : 'side2';
}

export function calculateBramannPayouts(side1Bets, side2Bets, winningSide, stakePerLeg = 100) {
  const payouts = {};

  const aggregateBets = (bets) => {
    const res = new Map();
    for (const b of bets || []) {
      if (!b || !b.name) continue;
      res.set(b.name, (res.get(b.name) || 0) + (Number(b.legs) || 1));
    }
    return Array.from(res.entries()).map(([name, legs]) => ({ name, legs }));
  };

  const aggSide1 = aggregateBets(side1Bets);
  const aggSide2 = aggregateBets(side2Bets);
  const totalSide1Legs = aggSide1.reduce((s, b) => s + b.legs, 0);
  const totalSide2Legs = aggSide2.reduce((s, b) => s + b.legs, 0);

  const initStatus = winningSide === null || winningSide === undefined ? 'pending' : 'push';
  for (const b of [...aggSide1, ...aggSide2]) {
    const prevLegs = payouts[b.name] ? payouts[b.name].legs : 0;
    payouts[b.name] = { net: 0, legs: prevLegs + b.legs, status: initStatus };
  }

  if (winningSide === null || winningSide === undefined || totalSide1Legs === 0 || totalSide2Legs === 0) {
    return { payouts, pool: 0, status: (winningSide === null || winningSide === undefined) ? 'pending' : 'push' };
  }
  if (winningSide !== 1 && winningSide !== 2) {
    return { payouts, pool: 0, status: 'push' };
  }

  const winners = winningSide === 1 ? aggSide1 : aggSide2;
  const losers = winningSide === 1 ? aggSide2 : aggSide1;
  const winnerLegs = winningSide === 1 ? totalSide1Legs : totalSide2Legs;
  const loserLegs = winningSide === 1 ? totalSide2Legs : totalSide1Legs;
  const pool = Math.max(totalSide1Legs, totalSide2Legs) * stakePerLeg;

  const allocateShares = (participants, totalLegs, targetAmount) => {
    const alloc = {};
    if (!participants.length || totalLegs === 0 || targetAmount === 0) {
      for (const p of participants) alloc[p.name] = 0;
      return alloc;
    }
    const remainders = [];
    let curSum = 0;
    participants.forEach((p, idx) => {
      const exact = (p.legs / totalLegs) * targetAmount;
      const floorVal = Math.floor(exact);
      const rem = exact - floorVal;
      alloc[p.name] = floorVal;
      curSum += floorVal;
      remainders.push({ rem, legs: p.legs, negIdx: -idx, name: p.name });
    });
    const diff = targetAmount - curSum;
    remainders.sort((a, b) => {
      if (b.rem !== a.rem) return b.rem - a.rem;
      if (b.legs !== a.legs) return b.legs - a.legs;
      if (b.negIdx !== a.negIdx) return b.negIdx - a.negIdx;
      if (b.name !== a.name) return b.name > a.name ? 1 : -1;
      return 0;
    });
    for (let i = 0; i < diff; i++) {
      alloc[remainders[i].name] += 1;
    }
    return alloc;
  };

  const winnerAlloc = allocateShares(winners, winnerLegs, pool);
  const loserAlloc = allocateShares(losers, loserLegs, pool);

  const combinedNet = {};
  const combinedLegs = {};
  for (const w of winners) {
    combinedNet[w.name] = (combinedNet[w.name] || 0) + winnerAlloc[w.name];
    combinedLegs[w.name] = (combinedLegs[w.name] || 0) + w.legs;
  }
  for (const l of losers) {
    combinedNet[l.name] = (combinedNet[l.name] || 0) - loserAlloc[l.name];
    combinedLegs[l.name] = (combinedLegs[l.name] || 0) + l.legs;
  }

  for (const [nm, netVal] of Object.entries(combinedNet)) {
    payouts[nm] = {
      net: netVal,
      legs: combinedLegs[nm],
      status: netVal > 0 ? 'won' : (netVal < 0 ? 'lost' : 'push'),
    };
  }
  return { payouts, pool, status: 'normal' };
}

export function calculateShi62Payouts(losers, winners, resolvePlayer) {
  const payouts = {};
  const normWinners = [];
  const seenW = new Set();
  for (const w of winners || []) {
    const disp = resolvePlayer(w).display_name;
    if (!seenW.has(disp)) {
      seenW.add(disp);
      normWinners.push(disp);
    }
  }
  const normLosers = [];
  const seenL = new Set();
  for (const l of losers || []) {
    const disp = resolvePlayer(l).display_name;
    if (!seenL.has(disp) && !seenW.has(disp)) {
      seenL.add(disp);
      normLosers.push(disp);
    }
  }

  if (normWinners.length === 0 || normLosers.length === 0) {
    for (const p of [...normWinners, ...normLosers]) {
      payouts[p] = { net: 0, status: 'push' };
    }
    return { payouts, pool: 0, status: 'void' };
  }

  const numLosers = normLosers.length;
  const pool = numLosers * 100;
  const numWinners = normWinners.length;

  for (const l of normLosers) {
    payouts[l] = { net: -100, status: 'lost' };
  }

  const base = Math.floor(pool / (numWinners * 5)) * 5;
  let rem = pool - base * numWinners;
  for (const w of normWinners) {
    let extra = 0;
    if (rem >= 5) {
      extra = 5;
      rem -= 5;
    }
    payouts[w] = { net: base + extra, status: 'won' };
  }

  return { payouts, pool, status: 'normal' };
}

function normalizeGwKeyAndNum(rawName) {
  const s = String(rawName || '').trim();
  const upper = s.toUpperCase();
  if (upper === 'COMMU' || upper.includes('COMMU')) {
    return { gw_key: 'GW1 (Commu)', gw_num: 1, sort_order: 0 };
  }
  const m = s.match(/^(?:GW|W)\s*(\d+)/i);
  if (m) {
    const n = parseInt(m[1], 10);
    return { gw_key: `GW${n}`, gw_num: n, sort_order: 1 };
  }
  return { gw_key: s || 'GW1', gw_num: 1, sort_order: 1 };
}

function formatShi62MatchTitle(rawTitle, tournament = null) {
  if (!rawTitle) return '';
  let cleanTitle = String(rawTitle).trim();
  let tour = tournament || null;
  const mTour = cleanTitle.match(/^\[(.*?)\]\s*/);
  if (mTour) {
    tour = mTour[1];
    cleanTitle = cleanTitle.slice(mTour[0].length).trim();
  }
  let scoreStr = '';
  const mScore = cleanTitle.match(/\s+(\d+[:\-]\d+)\s*$/);
  if (mScore) {
    scoreStr = ` (${mScore[1]})`;
    cleanTitle = cleanTitle.slice(0, mScore.index).trim();
  }
  const parts = cleanTitle.split(/\s+[vV:]\s+|\s*:\s*|\s+[vV][sS]\s+/);
  if (parts.length !== 2) {
    const res = tour ? `[${tour}] ${cleanTitle}` : cleanTitle;
    return res + scoreStr;
  }
  const parseSide = (sideStr) => {
    let s = sideStr.trim();
    let hcp = null;
    const mParen = s.match(/\(([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)\)\s*$/);
    if (mParen) {
      hcp = mParen[1];
      s = s.slice(0, mParen.index).trim();
    } else {
      const mHcp = s.match(/([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)\s*$/);
      if (mHcp) {
        hcp = mHcp[1];
        s = s.slice(0, mHcp.index).trim();
      }
    }
    const mTeam = s.match(/([A-Za-z]+)/);
    const team = mTeam ? mTeam[1].toUpperCase() : s;
    return { team, hcp };
  };
  const side1 = parseSide(parts[0]);
  const side2 = parseSide(parts[1]);
  const s1 = side1.hcp ? `${side1.team} (${side1.hcp})` : side1.team;
  const s2 = side2.hcp ? `${side2.team} (${side2.hcp})` : side2.team;
  const base = `${s1} vs ${s2}${scoreStr}`;
  return tour ? `[${tour}] ${base}` : base;
}

function parseShi62TitleTeamsHandicaps(title) {
  let cleanTitle = String(title || '').trim().replace(/^\[.*?\]\s*/, '');
  cleanTitle = cleanTitle.replace(/\s*\(\d+[:\-]\d+\)\s*$/, '').trim();
  const parts = cleanTitle.split(/\s+vs\s+/i);
  if (parts.length !== 2) return { t1: null, h1: null, t2: null, h2: null };

  const parseSide = (sideStr) => {
    let s = sideStr.trim();
    let hRaw = '';
    const mParen = s.match(/\(([^)]+)\)\s*$/);
    if (mParen) {
      hRaw = mParen[1].trim();
      s = s.slice(0, mParen.index).trim();
    } else {
      const mHcp = s.match(/([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)\s*$/);
      if (mHcp) {
        hRaw = mHcp[1].trim();
        s = s.slice(0, mHcp.index).trim();
      }
    }
    if (hRaw && !hRaw.startsWith('-') && !hRaw.startsWith('+') && hRaw !== '0') {
      hRaw = '-' + hRaw;
    }
    return { code: normalizeTeamCode(s), hcp: parseNumericHandicap(hRaw) };
  };
  const s1 = parseSide(parts[0]);
  const s2 = parseSide(parts[1]);
  return { t1: s1.code, h1: s1.hcp, t2: s2.code, h2: s2.hcp };
}

function parseBramannTitleHandicaps(fixtureTitle) {
  const parts = String(fixtureTitle || '').split(/\s+vs\s+/i);
  let s1Hdc = '';
  let s2Hdc = '';
  if (parts.length === 2) {
    const h1M = parts[0].match(/([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)/);
    const h2M = parts[1].match(/([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)/);
    if (h1M) {
      s1Hdc = h1M[1];
      if (!s1Hdc.startsWith('-') && !s1Hdc.startsWith('+')) s1Hdc = '-' + s1Hdc;
    }
    if (h2M) {
      s2Hdc = h2M[1];
      if (!s2Hdc.startsWith('-') && !s2Hdc.startsWith('+')) s2Hdc = '-' + s2Hdc;
    }
  }
  return { s1Hdc, s2Hdc };
}

export function buildBramannMatchTitle(side1Code, side1Hdc, side2Code, side2Hdc) {
  const c1 = String(side1Code || '').trim().toUpperCase();
  const c2 = String(side2Code || '').trim().toUpperCase();
  const h1 = String(side1Hdc || '').trim();
  const h2 = String(side2Hdc || '').trim();
  const left = h1 ? `${c1} ${h1}` : c1;
  const right = h2 ? `${c2} ${h2}` : c2;
  return `${left} vs ${right}`;
}

export function buildShi62MatchTitle(tournament, side1Code, side1Hdc, side2Code, side2Hdc) {
  const c1 = String(side1Code || '').trim().toUpperCase();
  const c2 = String(side2Code || '').trim().toUpperCase();
  const h1 = String(side1Hdc || '').trim();
  const h2 = String(side2Hdc || '').trim();
  const left = h1 ? `${c1} (${h1})` : c1;
  const right = h2 ? `${c2} (${h2})` : c2;
  const base = `${left} vs ${right}`;
  const tour = String(tournament || '').trim().toUpperCase();
  return tour && tour !== 'EPL' ? `[${tour}] ${base}` : base;
}

/**
 * Parse LINE-format Bramann Prediction text into structured GW drafts.
 * warnings = unknown names, issues = text that could settle money the wrong way.
 */
export function parseBramannPredictionText(rawText, options = {}) {
  const extraTeams = options.extraTeams || [];
  const defaultGwNum = Number(options.defaultGwNum) || null;
  const resolvePlayer = buildPlayerResolver('bramann_prediction', extraTeams);
  const isKnownName = (name) => isKnownPlayerToken(name, 'bramann_prediction', extraTeams);
  const rawLines = stripInvisibleChars(rawText).split(/\r?\n/).map(l => l.trim());

  const gameweeks = [];
  const warnings = [];
  const issues = [];
  let currentGw = defaultGwNum;
  let currentMatches = [];

  const addIssue = (code, line, token) => issues.push(makePasteIssue(code, line, currentGw ? `GW${currentGw}` : '', token));

  const pushCurrentGw = () => {
    if (!currentGw || currentMatches.length === 0) return;
    const gwKey = `GW${currentGw}`;
    const seen = gameweeks.find(g => g.gw_key === gwKey);
    if (seen) {
      seen.matches.push(...currentMatches);
      return;
    }
    gameweeks.push({ gw_key: gwKey, gw_num: currentGw, sort_order: 1, matches: currentMatches });
  };

  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (!line) {
      i += 1;
      continue;
    }

    const mGw = matchGwHeaderLine(line);
    if (mGw) {
      pushCurrentGw();
      currentGw = parseInt(mGw[1], 10);
      currentMatches = [];
      if (gameweeks.some(g => g.gw_num === currentGw)) addIssue('duplicate_gw', i + 1, `GW${currentGw}`);
      i += 1;
      continue;
    }

    if (MATCH_LINE_RE.test(line)) {
      const fixtureTitle = line.replace(/\s+(?:[vV][sS]?|[vV]|:)\s+/g, ' vs ');
      const titleLine = i + 1;
      if (!currentGw) {
        currentGw = 15;
        addIssue('missing_gw_header', titleLine, fixtureTitle);
      }
      i += 1;

      // Never read the next match or Gameweek header as this match's missing side.
      const takeSideLine = () => {
        let j = i;
        while (j < rawLines.length && !rawLines[j]) j += 1;
        if (j >= rawLines.length || startsNextBramannBlock(rawLines[j])) return { text: '', lineNum: titleLine };
        i = j + 1;
        return { text: rawLines[j], lineNum: j + 1 };
      };
      const side1Line = takeSideLine();
      const side2Line = takeSideLine();
      if (!side1Line.text || !side2Line.text) addIssue('missing_side', titleLine, fixtureTitle);

      const titleParts = fixtureTitle.split(/\s+vs\s+/i);
      const titleTeam = (sideNum) => {
        const m = String(titleParts[sideNum - 1] || '').match(/[A-Za-z]+/);
        return m ? m[0].toUpperCase() : `Side ${sideNum}`;
      };

      const parseSideLine = ({ text, lineNum }, sideNum) => {
        const isWin = text.includes('✅');
        const cleaned = text.replace(/✅/g, ' ').trim();
        const tokens = cleaned ? cleaned.split(/\s+/) : [];
        const label = tokens.length > 0 ? tokens[0].replace(/[.\/]+$/, '') : titleTeam(sideNum);
        const joined = joinBettorTokens(tokens.slice(1).filter(t => t !== '/'), isKnownName);
        for (const orphan of joined.orphans) addIssue('orphan_multiplier', lineNum, orphan);
        const bets = [];
        for (const bt of joined.tokens) {
          const { name: pname, legs } = parseBettorToken(bt);
          if (!pname) continue;
          const mLegs = bt.match(/[xX*]([0-9]+)$/);
          if (mLegs && (Number(mLegs[1]) < 1 || Number(mLegs[1]) > 5)) addIssue('legs_out_of_range', lineNum, bt);
          const pinfo = resolvePlayer(pname);
          if (!isKnownName(pname)) {
            const suggestion = suggestClosestPlayerAlias(pname, 'bramann_prediction', extraTeams);
            warnings.push({
              line: lineNum,
              gw_key: `GW${currentGw}`,
              token: bt,
              raw_name: pname,
              display_name: pinfo.display_name,
              type: suggestion ? 'possible_typo' : 'guest_player',
              suggestion,
            });
          }
          bets.push({ name: pinfo.display_name, raw_token: bt, legs });
        }
        return { isWin, label, bets };
      };

      const s1 = parseSideLine(side1Line, 1);
      const s2 = parseSideLine(side2Line, 2);
      const { s1Hdc, s2Hdc } = parseBramannTitleHandicaps(fixtureTitle);
      const t1 = resolveLivescoreTeam(s1.label, fixtureTitle, 1);
      const t2 = resolveLivescoreTeam(s2.label, fixtureTitle, 2);

      let resultMode = 'auto';
      if (s1.isWin && !s2.isWin) resultMode = 'side1';
      else if (s2.isWin && !s1.isWin) resultMode = 'side2';
      else if (!s1.isWin && !s2.isWin) {
        resultMode = currentGw >= AUTO_SETTLE_MIN_GW ? 'auto' : 'push';
      } else {
        resultMode = 'push';
        addIssue('multiple_winners', titleLine, fixtureTitle);
      }
      const side2Names = new Set(s2.bets.map(b => b.name));
      for (const name of new Set(s1.bets.map(b => b.name))) {
        if (side2Names.has(name)) addIssue('same_player_both_sides', titleLine, name);
      }

      currentMatches.push({
        title: fixtureTitle,
        side1_label: s1.label,
        side2_label: s2.label,
        side1_code: (t1.code || s1.label).toUpperCase(),
        side2_code: (t2.code || s2.label).toUpperCase(),
        side1_handicap: s1Hdc,
        side2_handicap: s2Hdc,
        side1_bets: s1.bets,
        side2_bets: s2.bets,
        result_mode: resultMode,
      });

      // A bettor list wrapped onto a third line would otherwise vanish without a trace.
      while (i < rawLines.length && rawLines[i] && !startsNextBramannBlock(rawLines[i]) && !matchGwHeaderLine(rawLines[i])) {
        addIssue('ignored_line', i + 1, rawLines[i]);
        i += 1;
      }
      continue;
    }

    i += 1;
  }

  pushCurrentGw();
  issues.sort((a, b) => a.line - b.line);
  return { gameweeks, warnings, issues };
}

/**
 * Parse LINE-format Shi'62 Special text into structured GW drafts.
 * warnings = unknown names, issues = text that could settle money the wrong way.
 */
export function parseShi62PredictionText(rawText, options = {}) {
  const extraTeams = options.extraTeams || [];
  const defaultGwNum = Number(options.defaultGwNum) || null;
  const resolvePlayer = buildPlayerResolver('shi62_special', extraTeams);
  const lines = stripInvisibleChars(rawText).split(/\r?\n/).map(l => l.trim());

  const gameweeks = [];
  const warnings = [];
  const issues = [];
  let currentGwName = defaultGwNum ? `GW${defaultGwNum}` : null;
  let currentMatches = [];
  let currentMatch = null;
  let currentTournament = null;

  const currentGwKey = () => (currentGwName ? normalizeGwKeyAndNum(currentGwName).gw_key : '');
  const addIssue = (code, line, token) => issues.push(makePasteIssue(code, line, currentGwKey(), token));

  const resolveMatchOptionLabels = (match) => {
    const title = match.title || '';
    let cleanTitle = title.replace(/^\[.*?\]\s*/, '');
    cleanTitle = cleanTitle.replace(/\s*\(\d+[:\-]\d+\)\s*$/, '');
    const parts = cleanTitle.split(/\s+[vV:]\s+|\s*:\s*|\s+[vV][sS]\s+/);
    let homeTeam = '';
    let awayTeam = '';
    if (parts.length >= 2) {
      const t1M = parts[0].match(/([A-Za-z]+)/);
      const t2M = parts[1].match(/([A-Za-z]+)/);
      homeTeam = t1M ? t1M[1].toUpperCase() : parts[0].trim();
      awayTeam = t2M ? t2M[1].toUpperCase() : parts[1].trim();
    }
    const totalOpts = match.options.length;
    match.options.forEach((opt, idx) => {
      const rawLbl = opt.label || '';
      const rawUp = rawLbl.toUpperCase().trim();
      const rawClean = rawLbl.toLowerCase().trim();
      const matchesHome = Boolean(homeTeam && homeTeam.startsWith(rawUp));
      const matchesAway = Boolean(awayTeam && awayTeam.startsWith(rawUp));
      let resolved = rawLbl;
      if (rawClean === 'd' || rawClean === 'draw' || rawClean === 'เสมอ') {
        resolved = 'draw';
      } else if (matchesHome && matchesAway) {
        if (totalOpts === 2) resolved = idx === 0 ? homeTeam : awayTeam;
        else if (totalOpts === 3) resolved = idx === 0 ? homeTeam : (idx === 1 ? 'draw' : awayTeam);
        else resolved = idx === 0 ? homeTeam : awayTeam;
      } else if (matchesHome) {
        resolved = homeTeam;
      } else if (matchesAway) {
        resolved = awayTeam;
      } else if (totalOpts === 2) {
        resolved = idx === 0 ? homeTeam : awayTeam;
      } else if (totalOpts === 3) {
        resolved = idx === 0 ? homeTeam : (idx === 1 ? 'draw' : awayTeam);
      }
      opt.raw_label = rawLbl;
      opt.label = resolved;
    });
    return { homeTeam, awayTeam };
  };

  const finalizeDraftMatch = (match, gwMeta) => {
    if (!match) return null;
    const { homeTeam, awayTeam } = resolveMatchOptionLabels(match);
    const { t1, h1, t2, h2 } = parseShi62TitleTeamsHandicaps(match.title);
    const titleMeta = match.title.replace(/^\[.*?\]\s*/, '').replace(/\s*\(\d+[:\-]\d+\)\s*$/, '');
    const parts = titleMeta.split(/\s+vs\s+/i);
    const extractHdc = (s) => {
      const m = String(s || '').match(/\(([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)\)/);
      return m ? m[1] : '';
    };
    const s1Hdc = parts[0] ? extractHdc(parts[0]) : (h1 ? String(h1) : '');
    const s2Hdc = parts[1] ? extractHdc(parts[1]) : (h2 ? String(h2) : '');
    if (match.options.length < 2 || match.options.length > 3) addIssue('option_count', match.line, match.title);
    const winCount = match.options.filter(o => o.is_win).length;
    if (winCount > 1) addIssue('multiple_winners', match.line, match.title);
    const seenNames = new Set();
    const repeatedNames = new Set();
    for (const opt of match.options) {
      for (const disp of new Set(opt.names.map(n => resolvePlayer(n).display_name))) {
        if (seenNames.has(disp)) repeatedNames.add(disp);
        seenNames.add(disp);
      }
    }
    for (const disp of repeatedNames) addIssue('same_player_both_sides', match.line, disp);

    const winIdx = match.options.findIndex(o => o.is_win);
    let resultMode = 'auto';
    if (winCount > 1) {
      resultMode = 'void';
    } else if (winIdx >= 0) {
      resultMode = `opt_${winIdx}`;
    } else if (match.tournament || String(match.title || '').startsWith('[')) {
      resultMode = 'pending';
    } else if (gwMeta && gwMeta.gw_num >= AUTO_SETTLE_MIN_GW) {
      resultMode = 'auto';
    } else {
      resultMode = 'void';
    }
    return {
      title: match.title,
      raw_title: match.raw_title,
      tournament: match.tournament || '',
      side1_code: t1 || homeTeam,
      side2_code: t2 || awayTeam,
      side1_handicap: s1Hdc,
      side2_handicap: s2Hdc,
      options: match.options.map(o => ({
        label: o.label,
        raw_label: o.raw_label || o.label,
        names: o.names,
        is_win: Boolean(o.is_win),
      })),
      result_mode: resultMode,
    };
  };

  const pushGw = () => {
    if (currentMatch) {
      const meta = normalizeGwKeyAndNum(currentGwName);
      currentMatches.push(finalizeDraftMatch(currentMatch, meta));
      currentMatch = null;
    }
    if (currentGwName && currentMatches.length > 0) {
      const meta = normalizeGwKeyAndNum(currentGwName);
      const seen = gameweeks.find(g => g.gw_key === meta.gw_key);
      if (seen) {
        seen.matches.push(...currentMatches);
      } else {
        gameweeks.push({
          gw_key: meta.gw_key,
          gw_num: meta.gw_num,
          sort_order: meta.sort_order,
          matches: currentMatches,
        });
      }
    }
    currentMatches = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const upperLine = line.toUpperCase();

    if (upperLine === 'UCL' || upperLine === 'EPL' || upperLine === 'FA CUP' || upperLine === 'CARABAO') {
      currentTournament = upperLine === 'EPL' ? null : upperLine;
      continue;
    }

    const isGwHeader =
      (/^(?:GW|W)\s*\d+\b/i.test(upperLine) || upperLine === 'COMMU') &&
      line.length <= 8 &&
      !line.includes(':') &&
      !line.toLowerCase().includes(' v ');

    if (isGwHeader) {
      const normMeta = normalizeGwKeyAndNum(line);
      if (currentGwName && normMeta.gw_key === normalizeGwKeyAndNum(currentGwName).gw_key) {
        if (currentMatch || currentMatches.length > 0) addIssue('duplicate_gw', i + 1, normMeta.gw_key);
        continue;
      }
      if (upperLine === 'COMMU' && (currentGwName === 'W1' || currentGwName === 'GW1') && currentMatches.length === 0 && !currentMatch) {
        currentGwName = 'GW1 (Commu)';
        continue;
      }
      pushGw();
      currentGwName = normMeta.gw_key;
      currentTournament = null;
      if (gameweeks.some(g => g.gw_key === normMeta.gw_key)) addIssue('duplicate_gw', i + 1, normMeta.gw_key);
      continue;
    }

    const isMatchHeader =
      (line.toLowerCase().includes(' v ') || line.toLowerCase().includes(' vs ') || line.includes(' : ')) &&
      !/^[A-Za-z]{1,4}[\.\:\/]\s*/.test(line);

    if (isMatchHeader) {
      if (!currentGwName) {
        currentGwName = 'GW15';
        addIssue('missing_gw_header', i + 1, formatShi62MatchTitle(line, currentTournament));
      }
      if (currentMatch) {
        const meta = normalizeGwKeyAndNum(currentGwName);
        currentMatches.push(finalizeDraftMatch(currentMatch, meta));
        currentMatch = null;
      }
      currentMatch = {
        title: formatShi62MatchTitle(line, currentTournament),
        raw_title: line,
        tournament: currentTournament || '',
        line: i + 1,
        options: [],
      };
      continue;
    }

    if (currentMatch) {
      const isWin = line.includes('✅');
      const cleaned = line.replace(/✅/g, '').trim();
      const splitIdx = cleaned.search(/[\.\:\/]\s*/);
      let optLabel = cleaned;
      let namesRaw = '';
      if (splitIdx >= 0) {
        const mSep = cleaned.match(/[\.\:\/]\s*/);
        optLabel = cleaned.slice(0, mSep.index).trim();
        namesRaw = cleaned.slice(mSep.index + mSep[0].length).trim();
      }
      const names = [];
      for (const rawN of namesRaw.split(/[, ]+/)) {
        const n = rawN.trim();
        if (!n) continue;
        const resolved = resolvePlayer(n);
        if (!isKnownPlayerToken(n, 'shi62_special', extraTeams)) {
          const suggestion = suggestClosestPlayerAlias(n, 'shi62_special', extraTeams);
          warnings.push({
            line: i + 1,
            gw_key: currentGwKey(),
            token: n,
            raw_name: n,
            display_name: resolved.display_name,
            type: suggestion ? 'possible_typo' : 'guest_player',
            suggestion,
          });
        }
        names.push(n);
      }
      currentMatch.options.push({
        label: optLabel,
        raw_text: line,
        names,
        is_win: isWin,
      });
    }
  }

  pushGw();
  issues.sort((a, b) => a.line - b.line);
  return { gameweeks, warnings, issues };
}

function renderBramannPredictionMatch(draftMatch, gwNum, fixturesIndex, resolvePlayer) {
  const s1Label = String(draftMatch.side1_label || draftMatch.side1_code || 'Side 1').trim();
  const s2Label = String(draftMatch.side2_label || draftMatch.side2_code || 'Side 2').trim();
  let fixtureTitle = String(draftMatch.title || '').trim();
  if (!fixtureTitle) {
    fixtureTitle = buildBramannMatchTitle(s1Label, draftMatch.side1_handicap, s2Label, draftMatch.side2_handicap);
  }
  const parsedHdc = parseBramannTitleHandicaps(fixtureTitle);
  let s1Hdc = draftMatch.side1_handicap !== undefined ? String(draftMatch.side1_handicap || '').trim() : parsedHdc.s1Hdc;
  let s2Hdc = draftMatch.side2_handicap !== undefined ? String(draftMatch.side2_handicap || '').trim() : parsedHdc.s2Hdc;
  if (s1Hdc && !s1Hdc.startsWith('-') && !s1Hdc.startsWith('+')) s1Hdc = '-' + s1Hdc;
  if (s2Hdc && !s2Hdc.startsWith('-') && !s2Hdc.startsWith('+')) s2Hdc = '-' + s2Hdc;

  const t1 = resolveLivescoreTeam(draftMatch.side1_code || s1Label, fixtureTitle, 1);
  const t2 = resolveLivescoreTeam(draftMatch.side2_code || s2Label, fixtureTitle, 2);

  const normalizeBets = (bets) => (bets || []).map((b) => {
    const rawName = typeof b === 'string' ? b : (b.raw_token || b.name || '');
    const parsed = typeof b === 'string' ? parseBettorToken(b) : { name: b.name || '', legs: Number(b.legs) || 1 };
    const cleanName = parsed.name || rawName;
    const pinfo = resolvePlayer(cleanName);
    const legs = Math.max(1, Math.min(5, Number(parsed.legs) || 1));
    return {
      name: pinfo.display_name,
      raw_token: (b && b.raw_token) ? b.raw_token : (legs > 1 ? `${pinfo.display_name}x${legs}` : pinfo.display_name),
      legs,
    };
  });

  const s1Bets = normalizeBets(draftMatch.side1_bets);
  const s2Bets = normalizeBets(draftMatch.side2_bets);

  let mode = draftMatch.result_mode || 'auto';
  if (draftMatch.winning_side === 1 && !draftMatch.result_mode) mode = 'side1';
  else if (draftMatch.winning_side === 2 && !draftMatch.result_mode) mode = 'side2';

  let winningSide = null;
  let settledBy = 'manual';
  let matchScore = null;
  let scoreProvisional = false;
  let isPostponed = false;

  if (mode === 'side1') {
    winningSide = 1;
  } else if (mode === 'side2') {
    winningSide = 2;
  } else if (mode === 'push') {
    winningSide = 'push';
  } else if (mode === 'postponed') {
    winningSide = null;
    settledBy = 'postponed';
    isPostponed = true;
  } else if (mode === 'pending') {
    winningSide = null;
    settledBy = 'pending';
  } else {
    // 'auto'
    if (gwNum >= AUTO_SETTLE_MIN_GW) {
      const t1Code = String(draftMatch.side1_code || t1.code || s1Label).toUpperCase();
      const t2Code = String(draftMatch.side2_code || t2.code || s2Label).toUpperCase();
      const h1 = parseNumericHandicap(s1Hdc);
      const h2 = parseNumericHandicap(s2Hdc);
      const fx = resolveFixtureForMatch(fixturesIndex, gwNum, t1Code, t2Code);
      if (fx && fx.postponed) {
        winningSide = null;
        settledBy = 'postponed';
        isPostponed = true;
      } else if (fx && fx.done && h1 !== null && h2 !== null) {
        matchScore = `${fx.t1_score}-${fx.t2_score}`;
        scoreProvisional = Boolean(fx.provisional);
        settledBy = 'fpl_api';
        const outcome = evaluateHandicapOutcome(fx.t1_score, fx.t2_score, h1, h2);
        winningSide = outcome === 'side1' ? 1 : (outcome === 'side2' ? 2 : 'push');
      } else if (fx && !fx.done) {
        winningSide = null;
        settledBy = 'pending';
      } else if (!fx || h1 === null || h2 === null) {
        winningSide = null;
        settledBy = 'pending';
      } else {
        winningSide = 'push';
      }
    } else {
      winningSide = 'push';
    }
  }

  const stakePerLeg = Math.max(10, Math.min(10000, Number(draftMatch.stake_per_leg) || 100));
  const calc = calculateBramannPayouts(s1Bets, s2Bets, winningSide, stakePerLeg);
  const status = isPostponed ? 'postponed' : calc.status;

  const entry = {
    title: fixtureTitle,
    side1_label: s1Label,
    side2_label: s2Label,
    side1_handicap: s1Hdc,
    side2_handicap: s2Hdc,
    side1_full_name: t1.name,
    side1_logo: t1.logo,
    side2_full_name: t2.name,
    side2_logo: t2.logo,
    side1_bets: s1Bets,
    side2_bets: s2Bets,
    side1_legs: s1Bets.reduce((s, b) => s + b.legs, 0),
    side2_legs: s2Bets.reduce((s, b) => s + b.legs, 0),
    winning_side: winningSide,
    winning_label: winningSide === 1 ? s1Label : (winningSide === 2 ? s2Label : 'เสมอ'),
    status,
    settled_by: settledBy,
    pool: calc.pool,
    payouts: calc.payouts,
  };
  if (matchScore !== null) {
    entry.score = matchScore;
    entry.score_provisional = scoreProvisional;
  }
  return entry;
}

export function computeBramannPredictionData(baseData, overrideRows = [], fixturesIndex = null, extraTeams = []) {
  const resolvePlayer = buildPlayerResolver('bramann_prediction', extraTeams);
  const gwMap = new Map();

  if (baseData && Array.isArray(baseData.gameweeks)) {
    for (const gw of baseData.gameweeks) {
      if (!gw || !gw.name) continue;
      gwMap.set(gw.name, {
        name: gw.name,
        gw: Number(gw.gw) || normalizeGwKeyAndNum(gw.name).gw_num,
        matches: Array.isArray(gw.matches) ? gw.matches.map(m => ({ ...m })) : [],
      });
    }
  }

  for (const row of overrideRows || []) {
    if (!row || row.game_type && row.game_type !== 'bramann_prediction') continue;
    const gwKey = String(row.gw_key || `GW${row.gw_num}`).trim();
    if (Number(row.is_deleted) === 1) {
      gwMap.delete(gwKey);
      continue;
    }
    let payload = row.payload;
    if (!payload && typeof row.payload_json === 'string') {
      try { payload = JSON.parse(row.payload_json); } catch (_) { payload = null; }
    }
    if (!payload || !Array.isArray(payload.matches)) continue;
    const gwNum = Number(row.gw_num || payload.gw_num || normalizeGwKeyAndNum(gwKey).gw_num);
    const renderedMatches = payload.matches.map(m => renderBramannPredictionMatch(m, gwNum, fixturesIndex, resolvePlayer));
    gwMap.set(gwKey, {
      name: gwKey,
      gw: gwNum,
      matches: renderedMatches,
      _d1_version: Number(row.version) || 1,
      _d1_updated_by: row.updated_by_name || row.updated_by_username || '',
      _d1_updated_at: row.updated_at || '',
    });
  }

  const gameweeks = Array.from(gwMap.values()).sort((a, b) => (a.gw || 0) - (b.gw || 0));

  const playerCum = new Map();
  let totalSeasonTurnover = 0;
  let totalSeasonMatches = 0;

  for (const gw of gameweeks) {
    for (const m of gw.matches || []) {
      if (m.status === 'pending' || m.status === 'postponed') continue;
      totalSeasonMatches += 1;
      totalSeasonTurnover += Number(m.pool) || 0;

      const allParticipants = new Map();
      for (const b of [...(m.side1_bets || []), ...(m.side2_bets || [])]) {
        const pinfo = resolvePlayer(b.name);
        const disp = pinfo.display_name;
        const prev = allParticipants.get(disp);
        allParticipants.set(disp, {
          info: prev ? prev.info : pinfo,
          legs: (prev ? prev.legs : 0) + (Number(b.legs) || 0),
        });
      }
      for (const [disp, entry] of allParticipants.entries()) {
        const pinfo = entry.info;
        const legs = entry.legs;
        if (!playerCum.has(disp)) {
          playerCum.set(disp, {
            player: pinfo,
            matches: 0,
            legs_total: 0,
            won: 0,
            lost: 0,
            push: 0,
            total_won_amount: 0,
            total_lost_amount: 0,
            net: 0,
          });
        }
        const rec = playerCum.get(disp);
        rec.matches += 1;
        rec.legs_total += legs;
        const pOut = (m.payouts && m.payouts[disp]) || { net: 0, status: 'push' };
        const netVal = Number(pOut.net) || 0;
        rec.net += netVal;
        if (netVal > 0) {
          rec.won += 1;
          rec.total_won_amount += netVal;
        } else if (netVal < 0) {
          rec.lost += 1;
          rec.total_lost_amount += Math.abs(netVal);
        } else {
          rec.push += 1;
        }
      }
    }
  }

  const cumList = Array.from(playerCum.values());
  for (const c of cumList) {
    const decided = c.won + c.lost;
    c.win_rate = decided > 0 ? Math.round((c.won / decided) * 1000) / 10 : 0.0;
  }
  cumList.sort((a, b) => {
    if (b.net !== a.net) return b.net - a.net;
    if (b.won !== a.won) return b.won - a.won;
    return a.lost - b.lost;
  });
  cumList.forEach((c, idx) => { c.rank = idx + 1; });

  return {
    league_id: Number(baseData && baseData.league_id) || 5349,
    title: (baseData && baseData.title) || 'Bramann Prediction (ทายผล)',
    description: (baseData && baseData.description) || 'มินิเกมทายผลฟุตบอลแบบพูลหารเท่า ขาละ 100 บาท สูงสุด 5 ขาต่อคู่ เสมอแยกย้าย ปัดเศษบาทลงตัว',
    total_season_matches: totalSeasonMatches,
    total_season_turnover: totalSeasonTurnover,
    gameweeks,
    cumulative_standings: cumList,
  };
}

function renderShi62Match(draftMatch, gwMeta, fixturesIndex, resolvePlayer) {
  const tour = String(draftMatch.tournament || '').trim().toUpperCase();
  const effectiveTour = tour && tour !== 'EPL' ? tour : '';
  const hasStructHcp = Object.prototype.hasOwnProperty.call(draftMatch, 'side1_handicap') || Object.prototype.hasOwnProperty.call(draftMatch, 'side2_handicap');
  const normUnsignedHcp = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return '';
    return (!s.startsWith('-') && !s.startsWith('+') && s !== '0') ? ('-' + s) : s;
  };
  let title = String(draftMatch.title || '').trim();
  if (!title) {
    title = buildShi62MatchTitle(effectiveTour, draftMatch.side1_code, draftMatch.side1_handicap, draftMatch.side2_code, draftMatch.side2_handicap);
  } else {
    title = formatShi62MatchTitle(title, effectiveTour || null);
    if (hasStructHcp && draftMatch.side1_code && draftMatch.side2_code && !/\(\d+[:\-]\d+\)\s*$/.test(title)) {
      const rebuilt = buildShi62MatchTitle(effectiveTour, draftMatch.side1_code, draftMatch.side1_handicap, draftMatch.side2_code, draftMatch.side2_handicap);
      const parsedCur = parseShi62TitleTeamsHandicaps(title);
      const parsedNew = parseShi62TitleTeamsHandicaps(rebuilt);
      if (parsedCur.t1 !== parsedNew.t1 || parsedCur.t2 !== parsedNew.t2 || parsedCur.h1 !== parsedNew.h1 || parsedCur.h2 !== parsedNew.h2) {
        title = rebuilt;
      }
    }
  }
  const rawTitle = String(draftMatch.raw_title || title);

  const options = (draftMatch.options || []).map(o => ({
    label: String(o.label || '').trim(),
    raw_label: String(o.raw_label || o.label || '').trim(),
    raw_text: String(o.raw_text || ''),
    names: Array.isArray(o.names) ? o.names.map(n => String(n).trim()).filter(Boolean) : [],
    is_win: false,
  }));

  const mode = draftMatch.result_mode || 'auto';
  let settledBy = 'manual';
  let isPostponed = false;
  let score = null;
  let scoreProvisional = false;
  let hasManualWin = false;

  if (/^opt_(\d+)$/.test(mode)) {
    const winIdx = parseInt(mode.slice(4), 10);
    if (options[winIdx]) {
      options[winIdx].is_win = true;
      hasManualWin = true;
      settledBy = 'manual';
    }
  } else if (mode === 'void') {
    settledBy = 'manual';
  } else if (mode === 'postponed') {
    settledBy = 'postponed';
    isPostponed = true;
  } else if (mode === 'pending') {
    settledBy = 'pending';
  } else {
    // 'auto'
    const gwNum = gwMeta.gw_num;
    if (gwNum >= AUTO_SETTLE_MIN_GW && !effectiveTour && !title.startsWith('[')) {
      const parsedTitle = parseShi62TitleTeamsHandicaps(title);
      const t1 = (hasStructHcp && draftMatch.side1_code) ? normalizeTeamCode(draftMatch.side1_code) : parsedTitle.t1;
      const t2 = (hasStructHcp && draftMatch.side2_code) ? normalizeTeamCode(draftMatch.side2_code) : parsedTitle.t2;
      const h1 = hasStructHcp ? parseNumericHandicap(normUnsignedHcp(draftMatch.side1_handicap)) : parsedTitle.h1;
      const h2 = hasStructHcp ? parseNumericHandicap(normUnsignedHcp(draftMatch.side2_handicap)) : parsedTitle.h2;
      const fx = t1 && t2 ? resolveFixtureForMatch(fixturesIndex, gwNum, t1, t2) : null;
      if (fx && fx.postponed) {
        settledBy = 'postponed';
        isPostponed = true;
      } else if (fx && fx.done && h1 !== null && h2 !== null) {
        score = `${fx.t1_score}-${fx.t2_score}`;
        scoreProvisional = Boolean(fx.provisional);
        settledBy = 'fpl_api';
        const outcome = evaluateHandicapOutcome(fx.t1_score, fx.t2_score, h1, h2);
        const target = outcome === 'side1' ? t1 : (outcome === 'side2' ? t2 : 'draw');
        for (const opt of options) {
          const optLbl = String(opt.label || '');
          if (target === 'draw') {
            if (optLbl === 'draw') opt.is_win = true;
          } else if (optLbl !== 'draw' && normalizeTeamCode(optLbl) === target) {
            opt.is_win = true;
          }
        }
      } else if (fx && !fx.done) {
        settledBy = 'pending';
      } else {
        settledBy = (!fx || h1 === null || h2 === null) ? 'pending' : 'manual';
      }
    } else if (effectiveTour || title.startsWith('[')) {
      // Cup results are entered by hand: until then the match is waiting, not cancelled
      settledBy = 'pending';
    } else {
      settledBy = 'manual';
    }
  }

  const winners = [];
  const losers = [];
  let winningOption = null;
  for (const opt of options) {
    if (opt.is_win) {
      winningOption = opt.label;
      winners.push(...opt.names);
    } else {
      losers.push(...opt.names);
    }
  }

  const calc = calculateShi62Payouts(losers, winners, resolvePlayer);
  let status = calc.status;
  if (!hasManualWin) {
    if (isPostponed) status = 'postponed';
    else if (settledBy === 'pending') status = 'pending';
  }

  const out = {
    title,
    raw_title: rawTitle,
    options,
    settled_by: settledBy,
    winning_option: winningOption,
    pool: calc.pool,
    status,
    winners,
    losers,
    payouts: calc.payouts,
  };
  if (score !== null) {
    out.score = score;
    out.score_provisional = scoreProvisional;
  }
  return out;
}

function finalizeShi62Gw(gwName, matches, resolvePlayer) {
  const gwPlayerStats = new Map();
  let totalGwPool = 0;

  for (const m of matches) {
    if (m.status === 'pending' || m.status === 'postponed') continue;
    totalGwPool += Number(m.pool) || 0;
    for (const opt of m.options || []) {
      for (const name of opt.names || []) {
        const pInfo = resolvePlayer(name);
        const disp = pInfo.display_name;
        if (!gwPlayerStats.has(disp)) {
          gwPlayerStats.set(disp, {
            player: pInfo,
            matches: 0,
            won: 0,
            lost: 0,
            push: 0,
            won_amount: 0,
            lost_amount: 0,
            net: 0,
          });
        }
      }
    }
    for (const [pName, pRes] of Object.entries(m.payouts || {})) {
      const pInfo = resolvePlayer(pName);
      const disp = pInfo.display_name;
      const st = gwPlayerStats.get(disp);
      if (!st) continue;
      st.matches += 1;
      if (pRes.status === 'won') st.won += 1;
      else if (pRes.status === 'lost') st.lost += 1;
      else if (pRes.status === 'push') st.push += 1;
      if (pRes.net > 0) st.won_amount += pRes.net;
      else if (pRes.net < 0) st.lost_amount += Math.abs(pRes.net);
      st.net += pRes.net;
    }
  }

  const sortedStats = Array.from(gwPlayerStats.values()).sort((a, b) => {
    if (b.net !== a.net) return b.net - a.net;
    return b.won - a.won;
  });

  return {
    name: gwName,
    matches,
    total_pool: totalGwPool,
    summary: sortedStats,
  };
}

export function computeShi62SpecialData(baseData, overrideRows = [], fixturesIndex = null, extraTeams = []) {
  const resolvePlayer = buildPlayerResolver('shi62_special', extraTeams);
  const gwMap = new Map();

  if (baseData && Array.isArray(baseData.gameweeks)) {
    for (const gw of baseData.gameweeks) {
      if (!gw || !gw.name) continue;
      gwMap.set(gw.name, { ...gw, matches: Array.isArray(gw.matches) ? gw.matches.map(m => ({ ...m })) : [] });
    }
  }

  for (const row of overrideRows || []) {
    if (!row || (row.game_type && row.game_type !== 'shi62_special')) continue;
    const gwKey = String(row.gw_key || `GW${row.gw_num}`).trim();
    if (Number(row.is_deleted) === 1) {
      gwMap.delete(gwKey);
      continue;
    }
    let payload = row.payload;
    if (!payload && typeof row.payload_json === 'string') {
      try { payload = JSON.parse(row.payload_json); } catch (_) { payload = null; }
    }
    if (!payload || !Array.isArray(payload.matches)) continue;
    const gwMeta = normalizeGwKeyAndNum(gwKey);
    const renderedMatches = payload.matches.map(m => renderShi62Match(m, gwMeta, fixturesIndex, resolvePlayer));
    const finalized = finalizeShi62Gw(gwMeta.gw_key, renderedMatches, resolvePlayer);
    finalized._d1_version = Number(row.version) || 1;
    finalized._d1_updated_by = row.updated_by_name || row.updated_by_username || '';
    finalized._d1_updated_at = row.updated_at || '';
    gwMap.set(gwMeta.gw_key, finalized);
  }

  const getSortKey = (g) => {
    const nm = String(g.name || '');
    if (nm.toUpperCase().includes('COMMU')) return [1, 0];
    const m = nm.match(/GW(\d+)/i);
    if (m) return [parseInt(m[1], 10), 1];
    return [0, 0];
  };

  const gameweeks = Array.from(gwMap.values()).sort((a, b) => {
    const ka = getSortKey(a);
    const kb = getSortKey(b);
    if (kb[0] !== ka[0]) return kb[0] - ka[0];
    return kb[1] - ka[1];
  });

  const cumulative = new Map();
  let totalSeasonTurnover = 0;
  let totalSeasonMatches = 0;

  for (const gw of gameweeks) {
    totalSeasonTurnover += Number(gw.total_pool) || 0;
    totalSeasonMatches += (gw.matches || []).length;
    for (const pStat of gw.summary || []) {
      const disp = pStat.player.display_name;
      if (!cumulative.has(disp)) {
        cumulative.set(disp, {
          player: pStat.player,
          matches: 0,
          won: 0,
          lost: 0,
          push: 0,
          total_won_amount: 0,
          total_lost_amount: 0,
          net: 0,
        });
      }
      const c = cumulative.get(disp);
      c.matches += Number(pStat.matches) || 0;
      c.won += Number(pStat.won) || 0;
      c.lost += Number(pStat.lost) || 0;
      c.push += Number(pStat.push) || 0;
      c.net += Number(pStat.net) || 0;
      c.total_won_amount += pStat.won_amount !== undefined ? Number(pStat.won_amount) : (pStat.net > 0 ? Number(pStat.net) : 0);
      c.total_lost_amount += pStat.lost_amount !== undefined ? Number(pStat.lost_amount) : (pStat.net < 0 ? Math.abs(Number(pStat.net)) : 0);
    }
  }

  const cumulativeList = Array.from(cumulative.values()).map((c) => {
    const totalDecided = c.won + c.lost;
    c.win_rate = totalDecided > 0 ? Math.round((c.won / totalDecided) * 1000) / 10 : 0.0;
    return c;
  });
  cumulativeList.sort((a, b) => {
    if (b.net !== a.net) return b.net - a.net;
    if (b.win_rate !== a.win_rate) return b.win_rate - a.win_rate;
    return b.won - a.won;
  });
  cumulativeList.forEach((c, idx) => { c.rank = idx + 1; });

  return {
    league_id: Number(baseData && baseData.league_id) || 187827,
    title: (baseData && baseData.title) || "Shi'62 Special",
    description: (baseData && baseData.description) || 'มินิเกมทายผลบอลพรีเมียร์ลีกสุดมันส์ประจำสัปดาห์ (แทงผิดเสียขาละ 100 คนถูกหารเงินรางวัล)',
    total_season_matches: totalSeasonMatches,
    total_season_turnover: totalSeasonTurnover,
    cumulative_standings: cumulativeList,
    gameweeks,
  };
}

function normalizeSquadPlayer(p) {
  if (!Array.isArray(p)) return p;
  const flags = Number(p[4]) || 0;
  return {
    id: Number(p[0]) || 0,
    name: p.length > 5 ? p[5] : `Player ${Number(p[0]) || 0}`,
    team: p.length > 6 ? p[6] : 'PL',
    pos: p.length > 7 ? p[7] : 'MID',
    team_code: p.length > 8 ? Number(p[8]) : 0,
    points: Number(p[1]) || 0,
    raw_points: Number(p[2]) || 0,
    multiplier: p[3] !== undefined ? Number(p[3]) : 1,
    is_captain: (flags & 1) !== 0,
    is_vice: (flags & 2) !== 0,
    not_played_yet: (flags & 4) !== 0,
  };
}

function normalizeSquadObj(sq) {
  if (!sq || typeof sq !== 'object') return sq;
  const hasCompactStart = Array.isArray(sq.starting) && sq.starting.some(Array.isArray);
  const hasCompactBench = Array.isArray(sq.bench) && sq.bench.some(Array.isArray);
  if (!hasCompactStart && !hasCompactBench) return sq;
  return {
    ...sq,
    starting: Array.isArray(sq.starting) ? sq.starting.map(normalizeSquadPlayer) : [],
    bench: Array.isArray(sq.bench) ? sq.bench.map(normalizeSquadPlayer) : [],
  };
}

function normalizeGwResultRow(r, teamMap) {
  if (!Array.isArray(r)) return r;
  const eid = Number(r[0]) || 0;
  const tm = (teamMap && teamMap[String(eid)]) || {};
  return {
    entry_id: eid,
    points: Number(r[1]) || 0,
    hits: Number(r[2]) || 0,
    net_points: Number(r[3]) || 0,
    captain: r[4] || '-',
    chip: r[5] !== undefined ? r[5] : null,
    team_name: r[15] !== undefined ? r[15] : (tm.entry_name || tm.team_name || ''),
  };
}

function renderBramannChallengeMatch(draftMatch, idx, gwNum, leagueData, resolvePlayer) {
  const gwData = (leagueData && leagueData.gameweeks) || {};
  const sqData = (leagueData && leagueData.squads) || {};
  const gwMeta = gwData[String(gwNum)] || {};
  const isGwFinished = Boolean(gwMeta.is_finished);
  const teamMap = {};
  if (Array.isArray(leagueData && leagueData.teams)) {
    for (const tm of leagueData.teams) {
      if (tm && tm.entry_id !== undefined && tm.entry_id !== null) teamMap[String(tm.entry_id)] = tm;
    }
  }
  const gwRes = Array.isArray(gwMeta.results) ? gwMeta.results.map(r => normalizeGwResultRow(r, teamMap)) : [];

  const t1Id = Number(draftMatch.team1_id);
  const t2Id = Number(draftMatch.team2_id);
  const countHits = draftMatch.count_hits !== false;
  const countChips = Boolean(draftMatch.count_chips);
  const stakePerLeg = Math.max(10, Math.min(10000, Number(draftMatch.stake_per_leg) || 100));

  const res1 = gwRes.find(r => Number(r.entry_id) === t1Id) || null;
  const res2 = gwRes.find(r => Number(r.entry_id) === t2Id) || null;
  const sq1 = normalizeSquadObj(sqData[`${t1Id}_${gwNum}`] || null);
  const sq2 = normalizeSquadObj(sqData[`${t2Id}_${gwNum}`] || null);

  const adjustScoreForChips = (basePts, resObj, sqObj) => {
    if (countChips || !resObj || !sqObj) return basePts;
    const chip = resObj.chip || sqObj.chip;
    let adj = basePts;
    if (chip === 'bboost' || chip === 'bench_boost') {
      const benchPts = (sqObj.bench || []).reduce((s, p) => s + (Number(p.points) || 0), 0);
      adj -= benchPts;
    } else if (chip === '3xc' || chip === 'triple_captain') {
      const starters = sqObj.starting || [];
      const capP = starters.find(p => Number(p.multiplier) === 3)
        || starters.find(p => p.is_captain && Number(p.multiplier) > 0)
        || starters.find(p => p.is_captain);
      if (capP) {
        const rawP = capP.raw_points !== undefined ? Number(capP.raw_points) : Math.floor((Number(capP.points) || 0) / 3);
        adj -= rawP;
      }
    }
    return adj;
  };

  let pts1 = 0;
  let pts2 = 0;
  let t1Name = String(draftMatch.team1_name || '').trim();
  let t2Name = String(draftMatch.team2_name || '').trim();
  let t1Captain = String(draftMatch.team1_captain || '-');
  let t2Captain = String(draftMatch.team2_captain || '-');

  if (!t1Name && Array.isArray(leagueData && leagueData.teams)) {
    const f1 = leagueData.teams.find(t => Number(t.entry_id) === t1Id);
    if (f1) { t1Name = f1.entry_name || f1.team_name || ''; }
  }
  if (!t2Name && Array.isArray(leagueData && leagueData.teams)) {
    const f2 = leagueData.teams.find(t => Number(t.entry_id) === t2Id);
    if (f2) { t2Name = f2.entry_name || f2.team_name || ''; }
  }

  if (res1) {
    const rawPts1 = Number(countHits ? res1.net_points : res1.points) || 0;
    pts1 = adjustScoreForChips(rawPts1, res1, sq1);
    t1Name = res1.team_name || t1Name;
    t1Captain = res1.captain || '-';
  }
  if (res2) {
    const rawPts2 = Number(countHits ? res2.net_points : res2.points) || 0;
    pts2 = adjustScoreForChips(rawPts2, res2, sq2);
    t2Name = res2.team_name || t2Name;
    t2Captain = res2.captain || '-';
  }

  let winningSide = null;
  let tieBreakNote = '';
  const isPending = !isGwFinished || !res1 || !res2;

  if (isPending) {
    winningSide = null;
    tieBreakNote = 'รอการแข่งขัน';
  } else if (pts1 > pts2) {
    winningSide = 1;
  } else if (pts2 > pts1) {
    winningSide = 2;
  } else {
    const getCaptPts = (res, sq) => {
      if (!sq || !Array.isArray(sq.starting)) return 0;
      const chip = (res && res.chip) || sq.chip;
      const pool = [...sq.starting, ...((countChips && (chip === 'bboost' || chip === 'bench_boost')) ? (sq.bench || []) : [])];
      const c = pool.find(p => Number(p.multiplier) >= 2) || pool.find(p => p.is_captain);
      if (!c) return 0;
      if (!countChips && (chip === '3xc' || chip === 'triple_captain')) {
        if (c.raw_points !== undefined) return (Number(c.raw_points) || 0) * 2;
        return Math.round(((Number(c.points) || 0) * 2) / 3);
      }
      return Number(c.points) || 0;
    };
    const getVcaptPts = (sq) => {
      if (!sq || !Array.isArray(sq.starting)) return 0;
      const pool = [...sq.starting, ...(sq.bench || [])];
      const vc = pool.find(p => (p.is_vice || p.is_vice_captain) && !p.is_captain);
      return vc ? (vc.raw_points !== undefined ? Number(vc.raw_points) : (Number(vc.points) || 0)) : 0;
    };
    const getSortedPlayerScores = (res, sq) => {
      if (!sq || !Array.isArray(sq.starting)) return [];
      const chip = (res && res.chip) || sq.chip;
      const pool = [...sq.starting, ...((countChips && (chip === 'bboost' || chip === 'bench_boost')) ? (sq.bench || []) : [])];
      return pool.map(p => (p.raw_points !== undefined ? Number(p.raw_points) : (Number(p.points) || 0))).sort((a, b) => b - a);
    };

    const c1 = getCaptPts(res1, sq1);
    const c2 = getCaptPts(res2, sq2);
    if (c1 > c2) {
      winningSide = 1;
      tieBreakNote = `เสมอแต้มรวม ชนะกัปตัน (${c1} vs ${c2})`;
    } else if (c2 > c1) {
      winningSide = 2;
      tieBreakNote = `เสมอแต้มรวม ชนะกัปตัน (${c2} vs ${c1})`;
    } else {
      const vc1 = getVcaptPts(sq1);
      const vc2 = getVcaptPts(sq2);
      if (vc1 > vc2) {
        winningSide = 1;
        tieBreakNote = `เสมอแต้มรวมและกัปตัน ชนะรองกัปตัน (${vc1} vs ${vc2})`;
      } else if (vc2 > vc1) {
        winningSide = 2;
        tieBreakNote = `เสมอแต้มรวมและกัปตัน ชนะรองกัปตัน (${vc2} vs ${vc1})`;
      } else {
        const s1 = getSortedPlayerScores(res1, sq1);
        const s2 = getSortedPlayerScores(res2, sq2);
        for (let idxP = 0; idxP < Math.min(s1.length, s2.length); idxP++) {
          if (s1[idxP] > s2[idxP]) {
            winningSide = 1;
            tieBreakNote = `ชนะตัวท็อปอันดับ ${idxP + 1} (${s1[idxP]} vs ${s2[idxP]})`;
            break;
          } else if (s2[idxP] > s1[idxP]) {
            winningSide = 2;
            tieBreakNote = `ชนะตัวท็อปอันดับ ${idxP + 1} (${s2[idxP]} vs ${s1[idxP]})`;
            break;
          }
        }
        if (winningSide === null) {
          winningSide = 'push';
          tieBreakNote = 'แต้มเท่ากันทุกตำแหน่ง เสมอแยกย้าย';
        }
      }
    }
  }

  const normalizeBetItem = (b) => {
    const rawName = String((b && b.name) || '').trim();
    const resolved = (rawName && typeof resolvePlayer === 'function') ? resolvePlayer(rawName) : null;
    const normName = (resolved && resolved.display_name) ? resolved.display_name : rawName;
    return { name: normName, legs: Math.max(1, Math.min(5, Number(b && b.legs) || 1)) };
  };
  const s1Bets = (draftMatch.side1_bets || []).map(normalizeBetItem).filter(b => b.name);
  const s2Bets = (draftMatch.side2_bets || []).map(normalizeBetItem).filter(b => b.name);
  const calc = calculateBramannPayouts(s1Bets, s2Bets, winningSide, stakePerLeg);

  return {
    id: draftMatch.id || `gw${gwNum}_m${idx + 1}`,
    title: String(draftMatch.title || `${t1Name} vs ${t2Name}`).replace(/\s+(?:[vV][sS]?|[vV])\s+/g, ' vs '),
    team1_id: t1Id,
    team2_id: t2Id,
    team1_name: t1Name,
    team2_name: t2Name,
    count_hits: countHits,
    count_chips: countChips,
    stake_per_leg: stakePerLeg,
    note: String(draftMatch.note || ''),
    side1_bets: s1Bets,
    side2_bets: s2Bets,
    team1_captain: t1Captain,
    team2_captain: t2Captain,
    team1_pts: pts1,
    team2_pts: pts2,
    winning_side: winningSide,
    tie_break_note: tieBreakNote,
    payouts: calc.payouts,
    pool: calc.pool,
    status: calc.status,
  };
}

export function computeBramannChallengeData(baseData, overrideRows = [], leagueData = null, extraTeams = []) {
  const resolvePlayer = buildPlayerResolver('bramann_challenge', extraTeams || (leagueData && leagueData.teams) || []);
  const gwMap = new Map();

  if (baseData && Array.isArray(baseData.gameweeks)) {
    for (const gw of baseData.gameweeks) {
      if (!gw || !gw.name) continue;
      const gwNum = Number(gw.gw) || normalizeGwKeyAndNum(gw.name).gw_num;
      gwMap.set(gw.name, {
        name: gw.name,
        gw: gwNum,
        matches: Array.isArray(gw.matches) ? gw.matches.map(m => ({ ...m })) : [],
      });
    }
  }

  for (const row of overrideRows || []) {
    if (!row || (row.game_type && row.game_type !== 'bramann_challenge')) continue;
    const gwKey = String(row.gw_key || `GW${row.gw_num}`).trim();
    if (Number(row.is_deleted) === 1) {
      gwMap.delete(gwKey);
      continue;
    }
    let payload = row.payload;
    if (!payload && typeof row.payload_json === 'string') {
      try { payload = JSON.parse(row.payload_json); } catch (_) { payload = null; }
    }
    if (!payload || !Array.isArray(payload.matches)) continue;
    const gwNum = Number(row.gw_num || payload.gw_num || normalizeGwKeyAndNum(gwKey).gw_num);
    const renderedMatches = payload.matches.map((m, idx) => renderBramannChallengeMatch(m, idx, gwNum, leagueData, resolvePlayer));
    gwMap.set(gwKey, {
      name: gwKey,
      gw: gwNum,
      matches: renderedMatches,
      _d1_version: Number(row.version) || 1,
      _d1_updated_by: row.updated_by_name || row.updated_by_username || '',
      _d1_updated_at: row.updated_at || '',
    });
  }

  const gameweeks = Array.from(gwMap.values()).sort((a, b) => (a.gw || 0) - (b.gw || 0));

  const playerCum = new Map();
  let totalTurnover = 0;
  let totalMatches = 0;

  for (const gwObj of gameweeks) {
    for (const m of gwObj.matches || []) {
      totalMatches += 1;
      totalTurnover += Number(m.pool) || 0;
      if (m.status === 'pending' || m.status === 'postponed') continue;

      const allParticipants = new Map();
      for (const b of [...(m.side1_bets || []), ...(m.side2_bets || [])]) {
        const pinfo = resolvePlayer(b.name);
        const disp = pinfo.display_name;
        if (!allParticipants.has(disp)) allParticipants.set(disp, { info: pinfo, legs: 0 });
        allParticipants.get(disp).legs += Number(b.legs) || 0;
      }

      for (const [disp, pdata] of allParticipants.entries()) {
        if (!playerCum.has(disp)) {
          playerCum.set(disp, {
            player: pdata.info,
            matches: 0,
            legs_total: 0,
            won: 0,
            lost: 0,
            push: 0,
            net: 0,
          });
        }
        const rec = playerCum.get(disp);
        rec.matches += 1;
        rec.legs_total += pdata.legs;
        let pOut = m.payouts && m.payouts[disp];
        if (!pOut && m.payouts) {
          for (const [rawK, rawV] of Object.entries(m.payouts)) {
            if (resolvePlayer(rawK).display_name === disp) {
              pOut = rawV;
              break;
            }
          }
        }
        const netVal = Number(pOut && pOut.net) || 0;
        rec.net += netVal;
        if (netVal > 0) rec.won += 1;
        else if (netVal < 0) rec.lost += 1;
        else rec.push += 1;
      }
    }
  }

  const cumList = Array.from(playerCum.values()).sort((a, b) => {
    if (b.net !== a.net) return b.net - a.net;
    return b.won - a.won;
  });
  cumList.forEach((c, idx) => { c.rank = idx + 1; });

  return {
    league_id: Number(baseData && baseData.league_id) || 5349,
    title: (baseData && baseData.title) || 'Bramann Challenge (ท้าชน)',
    description: (baseData && baseData.description) || 'ดวลกึ๋นแต้มแฟนตาซีตัวต่อตัวประจำสัปดาห์ พร้อมระบบวางเดิมพันร่วม',
    total_season_matches: totalMatches,
    total_season_turnover: totalTurnover,
    gameweeks,
    cumulative_standings: cumList,
  };
}

/**
 * Convert any existing rendered GW object (including historical GW1-GW14) into a clean editable draft.
 */
export function exportGwToEditableDraft(gameType, gwObj) {
  if (!gwObj || typeof gwObj !== 'object') return null;
  const meta = normalizeGwKeyAndNum(gwObj.name || `GW${gwObj.gw || 1}`);
  const gwNum = Number(gwObj.gw) || meta.gw_num;

  if (gameType === 'bramann_prediction') {
    return {
      gw_key: meta.gw_key,
      gw_num: gwNum,
      sort_order: 1,
      matches: (gwObj.matches || []).map((m) => {
        let mode = 'auto';
        if (m.settled_by === 'postponed' || m.status === 'postponed') mode = 'postponed';
        else if (m.settled_by === 'manual') {
          if (m.winning_side === 1) mode = 'side1';
          else if (m.winning_side === 2) mode = 'side2';
          else mode = 'push';
        } else if (m.settled_by === 'fpl_api' || m.settled_by === 'pending') {
          mode = 'auto';
        }
        const t1 = resolveLivescoreTeam(m.side1_label, m.title, 1);
        const t2 = resolveLivescoreTeam(m.side2_label, m.title, 2);
        return {
          title: m.title || '',
          side1_label: m.side1_label || '',
          side2_label: m.side2_label || '',
          side1_code: (t1.code || m.side1_label || '').toUpperCase(),
          side2_code: (t2.code || m.side2_label || '').toUpperCase(),
          side1_handicap: m.side1_handicap || '',
          side2_handicap: m.side2_handicap || '',
          side1_bets: (m.side1_bets || []).map(b => ({ name: b.name, raw_token: b.raw_token, legs: Number(b.legs) || 1 })),
          side2_bets: (m.side2_bets || []).map(b => ({ name: b.name, raw_token: b.raw_token, legs: Number(b.legs) || 1 })),
          result_mode: mode,
        };
      }),
    };
  }

  if (gameType === 'shi62_special') {
    return {
      gw_key: meta.gw_key,
      gw_num: gwNum,
      sort_order: meta.sort_order,
      matches: (gwObj.matches || []).map((m) => {
        let tour = '';
        const mTour = String(m.title || '').match(/^\[(.*?)\]\s*/);
        if (mTour) tour = mTour[1];
        const { t1, h1, t2, h2 } = parseShi62TitleTeamsHandicaps(m.title || '');
        const cleanMeta = String(m.title || '').replace(/^\[.*?\]\s*/, '').replace(/\s*\(\d+[:\-]\d+\)\s*$/, '');
        const parts = cleanMeta.split(/\s+vs\s+/i);
        const getParenHdc = (s) => {
          const mm = String(s || '').match(/\(([+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)\)/);
          return mm ? mm[1] : '';
        };
        const s1Hdc = parts[0] ? getParenHdc(parts[0]) : (h1 ? String(h1) : '');
        const s2Hdc = parts[1] ? getParenHdc(parts[1]) : (h2 ? String(h2) : '');
        const options = (m.options || []).map(o => ({
          label: o.label,
          raw_label: o.raw_label || o.label,
          names: Array.isArray(o.names) ? [...o.names] : [],
        }));
        let mode = 'auto';
        if (m.settled_by === 'postponed' || m.status === 'postponed') mode = 'postponed';
        else if (m.settled_by === 'manual') {
          const wIdx = (m.options || []).findIndex(o => o.is_win);
          mode = wIdx >= 0 ? `opt_${wIdx}` : 'void';
        } else if (m.settled_by === 'fpl_api' || m.settled_by === 'pending') {
          mode = (tour && m.settled_by === 'pending') ? 'pending' : 'auto';
        }
        return {
          title: m.title || '',
          raw_title: m.raw_title || m.title || '',
          tournament: tour,
          side1_code: t1 || '',
          side2_code: t2 || '',
          side1_handicap: s1Hdc,
          side2_handicap: s2Hdc,
          options,
          result_mode: mode,
        };
      }),
    };
  }

  if (gameType === 'bramann_challenge') {
    return {
      gw_key: meta.gw_key,
      gw_num: gwNum,
      sort_order: 1,
      matches: (gwObj.matches || []).map((m, idx) => ({
        id: m.id || `gw${gwNum}_m${idx + 1}`,
        title: m.title || `${m.team1_name || ''} vs ${m.team2_name || ''}`,
        team1_id: Number(m.team1_id),
        team2_id: Number(m.team2_id),
        team1_name: m.team1_name || '',
        team2_name: m.team2_name || '',
        count_hits: m.count_hits !== false,
        count_chips: Boolean(m.count_chips),
        stake_per_leg: Number(m.stake_per_leg) || 100,
        note: m.note || '',
        side1_bets: (m.side1_bets || []).map(b => ({ name: b.name, legs: Number(b.legs) || 1 })),
        side2_bets: (m.side2_bets || []).map(b => ({ name: b.name, legs: Number(b.legs) || 1 })),
      })),
    };
  }

  return null;
}

function cleanText(val, maxLen = 80) {
  return stripInvisibleChars(val)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

/**
 * Strict validation & sanitization for Worker PUT /api/league-admin/gw
 */
export function validateMinigameGwPayload(gameType, body) {
  if (!ALLOWED_GAME_TYPES.includes(gameType)) {
    return { ok: false, error: 'Unsupported game_type', error_th: 'ประเภทเกมไม่ถูกต้อง' };
  }
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Invalid payload object', error_th: 'รูปแบบข้อมูลไม่ถูกต้อง' };
  }

  const gwNum = Number(body.gw_num);
  if (!Number.isInteger(gwNum) || gwNum < 1 || gwNum > 38) {
    return { ok: false, error: 'gw_num must be an integer between 1 and 38', error_th: 'เลข Gameweek ต้องอยู่ระหว่าง 1 ถึง 38' };
  }

  const gwKeyRaw = cleanText(body.gw_key || `GW${gwNum}`, 32);
  const isValidGwKey = gwKeyRaw === `GW${gwNum}` || (gameType === 'shi62_special' && gwNum === 1 && gwKeyRaw === 'GW1 (Commu)');
  if (!isValidGwKey) {
    return { ok: false, error: 'gw_key must match gw_num', error_th: 'ชื่อสัปดาห์ไม่ตรงกับหมายเลข Gameweek (เช่น GW15)' };
  }
  const sortOrder = gwKeyRaw.includes('Commu') ? 0 : (Number(body.sort_order) === 0 ? 0 : 1);

  if (!Array.isArray(body.matches) || body.matches.length < 1 || body.matches.length > 30) {
    return { ok: false, error: 'matches must contain 1 to 30 entries', error_th: 'กรุณาระบุคู่แข่งขันอย่างน้อย 1 คู่ (ไม่เกิน 30 คู่)' };
  }

  const normMatches = [];
  if (gameType === 'bramann_prediction') {
    const allowedModes = new Set(['auto', 'side1', 'side2', 'push', 'postponed', 'pending']);
    for (let idx = 0; idx < body.matches.length; idx++) {
      const m = body.matches[idx];
      if (!m || typeof m !== 'object') {
        return { ok: false, error: `Invalid match at #${idx + 1}`, error_th: `ข้อมูลคู่ที่ ${idx + 1} ไม่ถูกต้อง` };
      }
      const s1Code = cleanText(m.side1_code || m.side1_label || '', 16).toUpperCase();
      const s2Code = cleanText(m.side2_code || m.side2_label || '', 16).toUpperCase();
      if (!s1Code || !s2Code) {
        return { ok: false, error: `Match #${idx + 1} requires both teams`, error_th: `คู่ที่ ${idx + 1} ต้องระบุทีมทั้งสองฝั่ง` };
      }
      const s1Label = cleanText(m.side1_label || s1Code, 24);
      const s2Label = cleanText(m.side2_label || s2Code, 24);
      const s1Hdc = cleanText(m.side1_handicap || '', 16);
      const s2Hdc = cleanText(m.side2_handicap || '', 16);
      const hcpRegex = /^(?:[+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)?$/;
      if (!hcpRegex.test(s1Hdc) || !hcpRegex.test(s2Hdc)) {
        return { ok: false, error: `Match #${idx + 1} has invalid handicap`, error_th: `คู่ที่ ${idx + 1} มีรูปแบบราคาต่อรองไม่ถูกต้อง` };
      }
      const sanitizeBets = (list) => {
        if (!Array.isArray(list)) return [];
        if (list.length > 40) throw new Error('Too many bettors');
        return list.map((b) => {
          const nm = cleanText(b && b.name, 40);
          const legs = Number(b && b.legs);
          if (!nm) return null;
          if (!Number.isInteger(legs) || legs < 1 || legs > 5) {
            throw new Error('Invalid legs');
          }
          const out = { name: nm, legs };
          if (b.raw_token) out.raw_token = cleanText(b.raw_token, 48);
          return out;
        }).filter(Boolean);
      };
      let s1Bets, s2Bets;
      try {
        s1Bets = sanitizeBets(m.side1_bets);
        s2Bets = sanitizeBets(m.side2_bets);
      } catch (_) {
        return { ok: false, error: `Match #${idx + 1} has invalid bettors or legs (1-5)`, error_th: `คู่ที่ ${idx + 1} มีจำนวนขาไม่ถูกต้อง (ต้องเป็น 1–5)` };
      }
      const mode = cleanText(m.result_mode || 'auto', 16);
      if (!allowedModes.has(mode)) {
        return { ok: false, error: `Match #${idx + 1} invalid result_mode`, error_th: `คู่ที่ ${idx + 1} สถานะผลแข่งไม่ถูกต้อง` };
      }
      const title = cleanText(m.title || '', 80) || buildBramannMatchTitle(s1Label, s1Hdc, s2Label, s2Hdc);
      normMatches.push({
        title,
        side1_label: s1Label,
        side2_label: s2Label,
        side1_code: s1Code,
        side2_code: s2Code,
        side1_handicap: s1Hdc,
        side2_handicap: s2Hdc,
        side1_bets: s1Bets,
        side2_bets: s2Bets,
        result_mode: mode,
      });
    }
  } else if (gameType === 'shi62_special') {
    const allowedModes = new Set(['auto', 'opt_0', 'opt_1', 'opt_2', 'void', 'postponed', 'pending']);
    const allowedTours = new Set(['', 'EPL', 'UCL', 'FA CUP', 'CARABAO']);
    for (let idx = 0; idx < body.matches.length; idx++) {
      const m = body.matches[idx];
      if (!m || typeof m !== 'object') {
        return { ok: false, error: `Invalid match at #${idx + 1}`, error_th: `ข้อมูลคู่ที่ ${idx + 1} ไม่ถูกต้อง` };
      }
      const tour = cleanText(m.tournament || '', 16).toUpperCase();
      if (!allowedTours.has(tour)) {
        return { ok: false, error: `Match #${idx + 1} unsupported tournament`, error_th: `คู่ที่ ${idx + 1} ประเภทรายการไม่ถูกต้อง` };
      }
      const s1Code = cleanText(m.side1_code || '', 16).toUpperCase();
      const s2Code = cleanText(m.side2_code || '', 16).toUpperCase();
      const s1Hdc = cleanText(m.side1_handicap || '', 16);
      const s2Hdc = cleanText(m.side2_handicap || '', 16);
      const hcpRegex = /^(?:[+-]?\d+(?:\.\d+)?(?:\/[+-]?\d+(?:\.\d+)?)?)?$/;
      if (!hcpRegex.test(s1Hdc) || !hcpRegex.test(s2Hdc)) {
        return { ok: false, error: `Match #${idx + 1} invalid handicap`, error_th: `คู่ที่ ${idx + 1} รูปแบบราคาต่อรองไม่ถูกต้อง` };
      }
      if (!Array.isArray(m.options) || m.options.length < 2 || m.options.length > 3) {
        return { ok: false, error: `Match #${idx + 1} must have 2 or 3 options`, error_th: `คู่ที่ ${idx + 1} ต้องมี 2 หรือ 3 ตัวเลือก` };
      }
      const normOpts = [];
      for (const opt of m.options) {
        const lbl = cleanText(opt && opt.label, 24);
        if (!lbl) {
          return { ok: false, error: `Match #${idx + 1} option label missing`, error_th: `คู่ที่ ${idx + 1} ขาดชื่อตัวเลือก` };
        }
        const rawNames = Array.isArray(opt && opt.names) ? opt.names : [];
        if (rawNames.length > 40) {
          return { ok: false, error: `Match #${idx + 1} too many players`, error_th: `คู่ที่ ${idx + 1} จำนวนผู้ทายเกินกำหนด` };
        }
        normOpts.push({
          label: lbl,
          raw_label: cleanText((opt && opt.raw_label) || lbl, 24),
          names: rawNames.map(n => cleanText(n, 40)).filter(Boolean),
        });
      }
      const mode = cleanText(m.result_mode || 'auto', 16);
      if (!allowedModes.has(mode)) {
        return { ok: false, error: `Match #${idx + 1} invalid result_mode`, error_th: `คู่ที่ ${idx + 1} สถานะผลแข่งไม่ถูกต้อง` };
      }
      if (mode === 'opt_2' && normOpts.length < 3) {
        return { ok: false, error: `Match #${idx + 1} cannot select opt_2 for a 2-option match`, error_th: `คู่ที่ ${idx + 1} ไม่สามารถเลือกตัวเลือกที่ 3 ได้เมื่อมีเพียง 2 ตัวเลือก` };
      }
      const effTour = tour === 'EPL' ? '' : tour;
      const effS1Code = s1Code || normOpts[0].label.toUpperCase();
      const effS2Code = s2Code || normOpts[normOpts.length - 1].label.toUpperCase();
      const rawTitle = cleanText(m.title || '', 96);
      const builtTitle = buildShi62MatchTitle(effTour, effS1Code, s1Hdc, effS2Code, s2Hdc);
      let title = rawTitle || builtTitle;
      if (rawTitle && s1Code && s2Code && !/\(\d+[:\-]\d+\)\s*$/.test(rawTitle)) {
        const parsedRaw = parseShi62TitleTeamsHandicaps(formatShi62MatchTitle(rawTitle, effTour || null));
        const parsedBuilt = parseShi62TitleTeamsHandicaps(builtTitle);
        if (parsedRaw.t1 !== parsedBuilt.t1 || parsedRaw.t2 !== parsedBuilt.t2 || parsedRaw.h1 !== parsedBuilt.h1 || parsedRaw.h2 !== parsedBuilt.h2) {
          title = builtTitle;
        }
      }
      normMatches.push({
        title,
        raw_title: cleanText(m.raw_title || title, 96),
        tournament: effTour,
        side1_code: effS1Code,
        side2_code: effS2Code,
        side1_handicap: s1Hdc,
        side2_handicap: s2Hdc,
        options: normOpts,
        result_mode: mode,
      });
    }
  } else if (gameType === 'bramann_challenge') {
    for (let idx = 0; idx < body.matches.length; idx++) {
      const m = body.matches[idx];
      if (!m || typeof m !== 'object') {
        return { ok: false, error: `Invalid challenge at #${idx + 1}`, error_th: `ข้อมูลคู่ท้าชนที่ ${idx + 1} ไม่ถูกต้อง` };
      }
      const t1Id = Number(m.team1_id);
      const t2Id = Number(m.team2_id);
      if (!Number.isInteger(t1Id) || t1Id <= 0 || !Number.isInteger(t2Id) || t2Id <= 0 || t1Id === t2Id) {
        return { ok: false, error: `Challenge #${idx + 1} requires two distinct valid teams`, error_th: `คู่ท้าชนที่ ${idx + 1} ต้องเลือก 2 ทีมที่ต่างกัน` };
      }
      const stake = Number(m.stake_per_leg || 100);
      if (!Number.isInteger(stake) || stake < 10 || stake > 10000) {
        return { ok: false, error: `Challenge #${idx + 1} stake_per_leg must be 10..10000`, error_th: `คู่ท้าชนที่ ${idx + 1} เดิมพันต่อขาต้องอยู่ระหว่าง 10 ถึง 10,000 บาท` };
      }
      const sanitizeBets = (list) => {
        if (!Array.isArray(list)) return [];
        if (list.length > 40) throw new Error('Too many bettors');
        return list.map((b) => {
          const nm = cleanText(b && b.name, 40);
          const legs = Number(b && b.legs);
          if (!nm) return null;
          if (!Number.isInteger(legs) || legs < 1 || legs > 5) throw new Error('Invalid legs');
          return { name: nm, legs };
        }).filter(Boolean);
      };
      let s1Bets, s2Bets;
      try {
        s1Bets = sanitizeBets(m.side1_bets);
        s2Bets = sanitizeBets(m.side2_bets);
      } catch (_) {
        return { ok: false, error: `Challenge #${idx + 1} invalid supporter legs (1-5)`, error_th: `คู่ท้าชนที่ ${idx + 1} จำนวนขาเชียร์ต้องเป็น 1–5` };
      }
      const t1Name = cleanText(m.team1_name || '', 60);
      const t2Name = cleanText(m.team2_name || '', 60);
      normMatches.push({
        id: cleanText(m.id || `gw${gwNum}_m${idx + 1}`, 32),
        title: cleanText(m.title || `${t1Name} vs ${t2Name}`, 120),
        team1_id: t1Id,
        team2_id: t2Id,
        team1_name: t1Name,
        team2_name: t2Name,
        count_hits: m.count_hits !== false,
        count_chips: Boolean(m.count_chips),
        stake_per_leg: stake,
        note: cleanText(m.note || '', 160),
        side1_bets: s1Bets,
        side2_bets: s2Bets,
      });
    }
  }

  return {
    ok: true,
    normalized: {
      gw_key: gwKeyRaw,
      gw_num: gwNum,
      sort_order: sortOrder,
      matches: normMatches,
    },
  };
}
