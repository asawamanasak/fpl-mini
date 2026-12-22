import {
  LIVESCORE_TEAMS,
  buildBramannMatchTitle,
  buildFixturesIndex,
  buildShi62MatchTitle,
  computeBramannChallengeData,
  computeBramannPredictionData,
  computeShi62SpecialData,
  exportGwToEditableDraft,
  getRosterForGame,
  normalizeTeamCode,
  parseBramannPredictionText,
  parseShi62PredictionText,
} from '../workers/minigame-engine.js';

const MODAL_ID = 'fpl-minigame-admin-modal';
const QUICK_HANDICAPS = ['', '-0.5', '-1', '-1.5', '-2', '-0.5/1'];
const CLUB_OPTIONS = [
  'ARS', 'AVL', 'BOU', 'BRE', 'BHA', 'CHE', 'COV', 'CRY', 'EVE', 'FUL',
  'HUL', 'IPS', 'LEE', 'LEI', 'LIV', 'MCI', 'MUN', 'NEW', 'NFO', 'SOU',
  'SUN', 'TOT', 'WHU', 'WOL', 'BAY', 'COM',
];

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSessionStorageKey(leagueId) {
  return `fpl_mg_session_${String(leagueId || '').trim()}`;
}

function loadStoredSession(leagueId) {
  try {
    const raw = sessionStorage.getItem(getSessionStorageKey(leagueId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.token || !parsed.expires_at) return null;
    if (Date.parse(parsed.expires_at) <= Date.now()) {
      sessionStorage.removeItem(getSessionStorageKey(leagueId));
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

function saveStoredSession(leagueId, sess) {
  try {
    if (!sess) sessionStorage.removeItem(getSessionStorageKey(leagueId));
    else sessionStorage.setItem(getSessionStorageKey(leagueId), JSON.stringify(sess));
  } catch (_) {}
}

function parseGwNumFromKey(gwKey) {
  const m = String(gwKey || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 15;
}

class MinigameAdminController {
  constructor() {
    this.app = null;
    this.leagueId = '';
    this.apiBase = '';
    this.apiEnabled = false;
    this.gameType = 'bramann_prediction';
    this.allowedGames = [];
    this.session = null;
    this.viewMode = 'editor'; // 'editor' | 'history' | 'password'
    this.inputMode = 'visual'; // 'visual' | 'paste'
    this.selectedGwKey = '';
    this.draft = null;
    this.baselineDraft = null;
    this.expectedVersion = null;
    this.isDirty = false;
    this.conflictInfo = null;
    this.previewExpanded = false;
    this.showPassword = false;
    this.pasteText = '';
    this.pasteParseResult = null;
    this.revisions = [];
    this.revisionsLoading = false;
    this.saveNote = '';
    this.newGwPickerOpen = false;
    this.newGwNumInput = 15;
    this.newGwIsCommu = false;
    this.pendingConfirm = null; // { type: 'delete-gw' | 'restore-rev' | 'close' | 'pull-fixtures', id?: any, label?: string }
    this.busy = false;
    this.feedback = null; // { type: 'ok' | 'err', msg: '' }
    this._onKeyDown = (e) => {
      if (e.key === 'Escape') {
        const root = document.getElementById(MODAL_ID);
        if (!root) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        this.close();
      }
    };
  }

  isEn() {
    return Boolean(this.app && this.app.currentLang === 'en');
  }

  t(th, en) {
    return this.isEn() ? en : th;
  }

  getLeagueTeams() {
    const lid = this.leagueId;
    const lData = (this.app && this.app.multiData && this.app.multiData.leagues && this.app.multiData.leagues[lid])
      || (this.app && this.app.data)
      || {};
    return Array.isArray(lData.teams) ? lData.teams : [];
  }

  getLeagueData() {
    const lid = this.leagueId;
    return (this.app && this.app.multiData && this.app.multiData.leagues && this.app.multiData.leagues[lid])
      || (this.app && this.app.data)
      || {};
  }

  getAllowedGamesForActiveLeague() {
    const cfg = (this.app && this.app.configs && this.app.configs[this.leagueId]) || {};
    const feat = cfg.features || {};
    const games = [];
    if (feat.has_bramann_prediction || feat.prize_model === 'bramann_dual_prize') games.push('bramann_prediction');
    if (feat.has_bramann_challenge || feat.prize_model === 'bramann_dual_prize') games.push('bramann_challenge');
    if (feat.has_shi62_special) games.push('shi62_special');
    if (games.length === 0) {
      if (this.leagueId === '5349') return ['bramann_prediction', 'bramann_challenge'];
      if (this.leagueId === '187827') return ['shi62_special'];
    }
    return games;
  }

  async open(app, initialGameType) {
    this.app = app;
    this.leagueId = String((app && app.activeLeagueId) || '').trim();
    const apiCfg = (app && typeof app.resolveMinigameApiConfig === 'function')
      ? app.resolveMinigameApiConfig()
      : { enabled: false, base: '' };
    this.apiEnabled = Boolean(apiCfg && apiCfg.enabled && apiCfg.base);
    this.apiBase = (apiCfg && apiCfg.base) || '';
    this.allowedGames = this.getAllowedGamesForActiveLeague();
    this.gameType = this.allowedGames.includes(initialGameType)
      ? initialGameType
      : (this.allowedGames[0] || 'bramann_prediction');
    this.session = loadStoredSession(this.leagueId);
    this.viewMode = 'editor';
    this.inputMode = 'visual';
    this.feedback = null;
    this.conflictInfo = null;
    this.pasteParseResult = null;
    this.newGwPickerOpen = false;
    this.pendingConfirm = null;
    this.isDirty = false;

    const hadRoot = Boolean(document.getElementById(MODAL_ID));
    this.ensureModalRoot();
    if (!hadRoot && app && typeof app.lockBodyScroll === 'function') app.lockBodyScroll();
    document.addEventListener('keydown', this._onKeyDown);

    if (this.session && this.apiEnabled) {
      this.busy = true;
      this.render();
      await this.verifyAndRefreshSession();
    } else {
      this.loadSelectedGwFromApp();
      this.render();
    }
  }

  close(force = false) {
    if (!force && this.isDirty && this.session) {
      if (!this.pendingConfirm || this.pendingConfirm.type !== 'close') {
        this.pendingConfirm = { type: 'close' };
        this.render();
        return;
      }
    }
    this.pendingConfirm = null;
    document.removeEventListener('keydown', this._onKeyDown);
    const root = document.getElementById(MODAL_ID);
    if (root) {
      root.remove();
      if (this.app && typeof this.app.unlockBodyScroll === 'function') this.app.unlockBodyScroll();
    }
  }

  ensureModalRoot() {
    let root = document.getElementById(MODAL_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = MODAL_ID;
      root.className = 'fixed inset-0 z-[80] flex items-end sm:items-center justify-center bg-slate-950/70 backdrop-blur-xs p-0 sm:p-4 overflow-hidden';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.addEventListener('click', (e) => {
        if (e.target === root) this.close();
        else this.handleClick(e);
      });
      root.addEventListener('input', (e) => this.handleInput(e));
      root.addEventListener('change', (e) => this.handleChange(e));
      root.addEventListener('submit', (e) => this.handleSubmit(e));
      document.body.appendChild(root);
    }
    return root;
  }

  async apiFetch(path, opts = {}) {
    if (!this.apiEnabled || !this.apiBase) {
      throw new Error(this.t(
        'โหมดออฟไลน์/Local ต้องเปิดด้วย ?api=local เพื่อเชื่อมต่อ Local Staging Worker',
        'Local preview requires ?api=local to connect to staging Worker'
      ));
    }
    const headers = { ...(opts.headers || {}) };
    if (this.session && this.session.token) {
      headers['Authorization'] = `Bearer ${this.session.token}`;
    }
    if (opts.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(`${this.apiBase}${path}`, {
      ...opts,
      headers,
      cache: 'no-store',
    });
    const data = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, data };
  }

  async verifyAndRefreshSession() {
    try {
      const res = await this.apiFetch(`/api/league-admin/session?league=${encodeURIComponent(this.leagueId)}`);
      if (!res.ok || !res.data || !res.data.authenticated) {
        this.session = null;
        saveStoredSession(this.leagueId, null);
        this.feedback = {
          type: 'err',
          msg: (res.data && res.data.error) || this.t('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่', 'Session expired, please sign in again'),
        };
      } else {
        if (res.data.snapshot && window.FPLMinigameRuntime) {
          window.FPLMinigameRuntime.applyOverridesToApp(this.app, this.leagueId, res.data.snapshot, this.app._fixturesResultsJson);
        }
        this.loadSelectedGwFromApp();
      }
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Network error' };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  getAvailableGwsForGame() {
    let list = [];
    if (this.gameType === 'bramann_prediction') {
      list = (this.app && this.app.bramannPredData && this.app.bramannPredData.gameweeks) || [];
    } else if (this.gameType === 'bramann_challenge') {
      list = (this.app && this.app.bramannChalData && this.app.bramannChalData.gameweeks) || [];
    } else if (this.gameType === 'shi62_special') {
      list = (this.app && this.app.shi62Data && this.app.shi62Data.gameweeks) || [];
    }
    return list;
  }

  getD1OverrideRow(gameType, gwKey) {
    const pub = this.app && this.app._minigamePublicPayloads && this.app._minigamePublicPayloads[this.leagueId];
    const rows = (pub && pub.overrides && pub.overrides[gameType]) || [];
    return rows.find(r => r && r.gw_key === gwKey) || null;
  }

  loadSelectedGwFromApp(preferKey = '', allowNew = false) {
    const gws = this.getAvailableGwsForGame();
    let targetKey = preferKey || this.selectedGwKey;
    if (!targetKey || (!allowNew && !gws.some(g => g.name === targetKey))) {
      if (this.gameType === 'bramann_prediction') {
        targetKey = (this.app && this.app.activeBramannPredGW) || (gws.length ? gws[gws.length - 1].name : 'GW15');
      } else if (this.gameType === 'bramann_challenge') {
        targetKey = (this.app && this.app.activeBramannChalGW) || (gws.length ? gws[gws.length - 1].name : 'GW15');
      } else {
        targetKey = (this.app && this.app.activeShi62GW) || (gws.length ? gws[0].name : 'GW15');
      }
    }
    this.selectedGwKey = targetKey;
    const found = gws.find(g => g.name === targetKey);
    const d1Row = this.getD1OverrideRow(this.gameType, targetKey);
    this.expectedVersion = (d1Row && Number(d1Row.is_deleted) === 0) ? Number(d1Row.version) : 0;
    this.conflictInfo = null;
    this.isDirty = false;
    this.saveNote = '';

    if (d1Row && Number(d1Row.is_deleted) === 0 && d1Row.payload_json) {
      try {
        const parsed = JSON.parse(d1Row.payload_json);
        this.draft = parsed;
        this.baselineDraft = null;
        return;
      } catch (_) {}
    }

    if (found) {
      const exported = exportGwToEditableDraft(this.gameType, found);
      this.draft = exported;
      this.baselineDraft = JSON.parse(JSON.stringify(exported));
    } else {
      const gwNum = parseGwNumFromKey(targetKey);
      this.draft = this.createEmptyGwDraft(targetKey, gwNum);
      this.baselineDraft = null;
    }
  }

  resolveChallengeDisplayName(entryId) {
    const teams = this.getLeagueTeams();
    const roster = getRosterForGame('bramann_challenge', teams);
    const hit = roster.find(r => Number(r.entry_id) === Number(entryId));
    if (hit && hit.display_name) return hit.display_name;
    const tObj = teams.find(t => Number(t.entry_id) === Number(entryId));
    return tObj ? String(tObj.entry_name || tObj.team_name || tObj.player_name || '') : '';
  }

  createEmptyGwDraft(gwKey, gwNum) {
    if (this.gameType === 'bramann_challenge') {
      const teams = this.getLeagueTeams();
      const t1 = teams[0] || { entry_id: 1, entry_name: 'Team 1', player_name: 'Manager 1' };
      const t2 = teams[1] || { entry_id: 2, entry_name: 'Team 2', player_name: 'Manager 2' };
      const t1Name = String(t1.entry_name || t1.team_name || 'Team 1');
      const t2Name = String(t2.entry_name || t2.team_name || 'Team 2');
      const m1Name = this.resolveChallengeDisplayName(t1.entry_id);
      const m2Name = this.resolveChallengeDisplayName(t2.entry_id);
      return {
        gw_key: gwKey,
        gw_num: gwNum,
        sort_order: 1,
        matches: [{
          id: `gw${gwNum}_m1`,
          title: `${t1Name} vs ${t2Name}`,
          team1_id: Number(t1.entry_id),
          team2_id: Number(t2.entry_id),
          team1_name: t1Name,
          team2_name: t2Name,
          count_hits: true,
          count_chips: true,
          stake_per_leg: 100,
          note: '',
          side1_bets: m1Name ? [{ name: m1Name, legs: 1 }] : [],
          side2_bets: m2Name ? [{ name: m2Name, legs: 1 }] : [],
        }],
      };
    }
    return {
      gw_key: gwKey,
      gw_num: gwNum,
      sort_order: gwKey.includes('Commu') ? 0 : 1,
      matches: [this.createEmptyMatchDraft()],
    };
  }

  createEmptyMatchDraft(s1 = 'ARS', s2 = 'CHE') {
    if (this.gameType === 'bramann_prediction') {
      return {
        title: `${s1} vs ${s2}`,
        side1_label: s1,
        side2_label: s2,
        side1_code: s1,
        side2_code: s2,
        side1_handicap: '',
        side2_handicap: '',
        side1_bets: [],
        side2_bets: [],
        result_mode: (this.draft && this.draft.gw_num >= 13) ? 'auto' : 'push',
      };
    }
    if (this.gameType === 'shi62_special') {
      return {
        title: `${s1} vs ${s2}`,
        raw_title: `${s1} vs ${s2}`,
        tournament: '',
        side1_code: s1,
        side2_code: s2,
        side1_handicap: '',
        side2_handicap: '',
        options: [
          { label: s1, raw_label: s1, names: [] },
          { label: 'draw', raw_label: 'd', names: [] },
          { label: s2, raw_label: s2, names: [] },
        ],
        result_mode: (this.draft && this.draft.gw_num >= 13) ? 'auto' : 'void',
      };
    }
    const teams = this.getLeagueTeams();
    const t1 = teams[0] || { entry_id: 1, entry_name: 'Team 1' };
    const t2 = teams[1] || { entry_id: 2, entry_name: 'Team 2' };
    const t1Name = String(t1.entry_name || t1.team_name || 'Team 1');
    const t2Name = String(t2.entry_name || t2.team_name || 'Team 2');
    const m1Name = this.resolveChallengeDisplayName(t1.entry_id);
    const m2Name = this.resolveChallengeDisplayName(t2.entry_id);
    return {
      id: `gw${(this.draft && this.draft.gw_num) || 15}_m${((this.draft && this.draft.matches && this.draft.matches.length) || 0) + 1}`,
      title: `${t1Name} vs ${t2Name}`,
      team1_id: Number(t1.entry_id),
      team2_id: Number(t2.entry_id),
      team1_name: t1Name,
      team2_name: t2Name,
      count_hits: true,
      count_chips: true,
      stake_per_leg: 100,
      note: '',
      side1_bets: m1Name ? [{ name: m1Name, legs: 1 }] : [],
      side2_bets: m2Name ? [{ name: m2Name, legs: 1 }] : [],
    };
  }

  computeLivePreview() {
    if (!this.draft) return null;
    const extraTeams = this.getLeagueTeams();
    const pub = (this.app && this.app._minigamePublicPayloads && this.app._minigamePublicPayloads[this.leagueId]) || {};
    const fxIdx = buildFixturesIndex(this.app && this.app._fixturesResultsJson, pub.fixtures_live || null);
    const overrideRow = [{
      game_type: this.gameType,
      gw_key: this.draft.gw_key,
      gw_num: this.draft.gw_num,
      sort_order: this.draft.sort_order || 1,
      is_deleted: 0,
      payload: this.draft,
    }];

    if (this.gameType === 'bramann_prediction') {
      const base = (this.app && this.app._baseBramannPredData) || { league_id: Number(this.leagueId) || 5349, gameweeks: [] };
      const computed = computeBramannPredictionData(base, overrideRow, fxIdx, extraTeams);
      const gwObj = computed.gameweeks.find(g => g.name === this.draft.gw_key);
      const playerNet = new Map();
      let pool = 0;
      for (const m of (gwObj && gwObj.matches) || []) {
        pool += Number(m.pool) || 0;
        for (const [pn, pi] of Object.entries(m.payouts || {})) {
          playerNet.set(pn, (playerNet.get(pn) || 0) + (Number(pi.net) || 0));
        }
      }
      const sumCheck = Array.from(playerNet.values()).reduce((a, b) => a + b, 0);
      return {
        pool,
        matches: (gwObj && gwObj.matches) || [],
        summary: Array.from(playerNet.entries()).map(([name, net]) => ({ name, net })).sort((a, b) => b.net - a.net),
        zeroSumOk: sumCheck === 0,
      };
    }

    if (this.gameType === 'shi62_special') {
      const base = (this.app && this.app._baseShi62Data) || { league_id: Number(this.leagueId) || 187827, gameweeks: [] };
      const computed = computeShi62SpecialData(base, overrideRow, fxIdx, extraTeams);
      const gwObj = computed.gameweeks.find(g => g.name === this.draft.gw_key);
      const sumCheck = ((gwObj && gwObj.summary) || []).reduce((s, r) => s + (Number(r.net) || 0), 0);
      return {
        pool: (gwObj && gwObj.total_pool) || 0,
        matches: (gwObj && gwObj.matches) || [],
        summary: ((gwObj && gwObj.summary) || []).map(r => ({ name: r.player.display_name, net: r.net })),
        zeroSumOk: sumCheck === 0,
      };
    }

    if (this.gameType === 'bramann_challenge') {
      const base = (this.app && this.app._baseBramannChalData) || { league_id: Number(this.leagueId) || 5349, gameweeks: [] };
      const computed = computeBramannChallengeData(base, overrideRow, this.getLeagueData(), extraTeams);
      const gwObj = computed.gameweeks.find(g => g.name === this.draft.gw_key);
      const playerNet = new Map();
      let pool = 0;
      for (const m of (gwObj && gwObj.matches) || []) {
        pool += Number(m.pool) || 0;
        for (const [pn, pi] of Object.entries(m.payouts || {})) {
          playerNet.set(pn, (playerNet.get(pn) || 0) + (Number(pi.net) || 0));
        }
      }
      const sumCheck = Array.from(playerNet.values()).reduce((a, b) => a + b, 0);
      return {
        pool,
        matches: (gwObj && gwObj.matches) || [],
        summary: Array.from(playerNet.entries()).map(([name, net]) => ({ name, net })).sort((a, b) => b.net - a.net),
        zeroSumOk: sumCheck === 0,
      };
    }
    return null;
  }

  pullPremierLeagueFixtures(confirmed = false) {
    if (!this.draft) return;
    const fxEvents = this.app && this.app._fixturesResultsJson && this.app._fixturesResultsJson.events;
    const gwList = fxEvents && fxEvents[String(this.draft.gw_num)];
    if (!Array.isArray(gwList) || gwList.length === 0) {
      this.feedback = {
        type: 'err',
        msg: this.t(`ไม่พบโปรแกรมพรีเมียร์ลีกสำหรับ ${this.draft.gw_key}`, `No Premier League fixtures found for ${this.draft.gw_key}`),
      };
      this.render();
      return;
    }
    const activeFx = gwList.filter(f => !f.postponed);
    if (this.draft.matches.length > 0 && !confirmed) {
      const existingEmpty = this.draft.matches.every(m => {
        if (this.gameType === 'bramann_prediction') return !m.side1_bets.length && !m.side2_bets.length;
        if (this.gameType === 'shi62_special') return (m.options || []).every(o => !o.names.length);
        return false;
      });
      if (!existingEmpty) {
        this.pendingConfirm = { type: 'pull-fixtures', count: activeFx.length };
        this.render();
        return;
      }
    }
    this.pendingConfirm = null;
    this.draft.matches = activeFx.map((f) => {
      const h = normalizeTeamCode(f.home);
      const a = normalizeTeamCode(f.away);
      return this.createEmptyMatchDraft(h, a);
    });
    this.isDirty = true;
    this.feedback = {
      type: 'ok',
      msg: this.t(`ดึงโปรแกรมพรีเมียร์ลีก ${activeFx.length} คู่เรียบร้อยแล้ว`, `Loaded ${activeFx.length} Premier League fixtures`),
    };
    this.render();
  }

  runPasteParse() {
    const raw = this.pasteText || '';
    const extraTeams = this.getLeagueTeams();
    const defaultGw = (this.draft && this.draft.gw_num) || 15;
    if (!raw.trim()) {
      this.feedback = { type: 'err', msg: this.t('กรุณาวางข้อความจาก LINE ก่อนแปลง', 'Please paste LINE text first') };
      this.render();
      return;
    }
    this.pasteParseResult = this.gameType === 'shi62_special'
      ? parseShi62PredictionText(raw, { extraTeams, defaultGwNum: defaultGw })
      : parseBramannPredictionText(raw, { extraTeams, defaultGwNum: defaultGw });
    this.render();
  }

  applyParsedPasteToDraft() {
    if (!this.pasteParseResult || !this.pasteParseResult.gameweeks || !this.pasteParseResult.gameweeks.length) {
      this.feedback = { type: 'err', msg: this.t('ไม่พบคู่แข่งขันในข้อความที่วาง', 'No matches detected in pasted text') };
      this.render();
      return;
    }
    const targetGw = this.pasteParseResult.gameweeks[0];
    this.selectedGwKey = targetGw.gw_key;
    const d1Row = this.getD1OverrideRow(this.gameType, targetGw.gw_key);
    this.expectedVersion = (d1Row && Number(d1Row.is_deleted) === 0) ? Number(d1Row.version) : 0;
    this.draft = JSON.parse(JSON.stringify(targetGw));
    this.inputMode = 'visual';
    this.isDirty = true;
    this.feedback = {
      type: 'ok',
      msg: this.t(
        `นำเข้า ${targetGw.gw_key} (${targetGw.matches.length} คู่) เข้าสู่ฟอร์มตรวจสอบแล้ว`,
        `Imported ${targetGw.gw_key} (${targetGw.matches.length} matches) into Visual Editor`
      ),
    };
    this.render();
  }

  async saveDraft(forceOverwrite = false) {
    if (!this.draft || this.busy) return;
    this.busy = true;
    this.feedback = null;
    this.render();
    try {
      const payload = {
        league_id: this.leagueId,
        game_type: this.gameType,
        gw_key: this.draft.gw_key,
        gw_num: this.draft.gw_num,
        sort_order: this.draft.sort_order || 1,
        matches: this.draft.matches,
        expected_version: this.expectedVersion,
        force_overwrite: Boolean(forceOverwrite),
        note: this.saveNote || '',
        ...(this.baselineDraft ? { baseline_draft: this.baselineDraft } : {}),
      };
      const res = await this.apiFetch('/api/league-admin/gw', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      if (res.status === 409 && res.data && res.data.error === 'version_conflict') {
        this.conflictInfo = res.data;
        this.feedback = {
          type: 'err',
          msg: res.data.message || this.t('ข้อมูลถูกแก้ไขโดยแอดมินอื่นก่อนหน้านี้', 'Conflict: modified by another admin'),
        };
        return;
      }
      if (!res.ok || !res.data || !res.data.success) {
        if (res.status === 401 || res.status === 403) {
          if (res.status === 401) {
            this.session = null;
            saveStoredSession(this.leagueId, null);
          }
        }
        throw new Error((res.data && res.data.error) || `HTTP ${res.status}`);
      }
      this.expectedVersion = Number(res.data.version) || 1;
      this.conflictInfo = null;
      this.baselineDraft = null;
      this.isDirty = false;
      this.saveNote = '';
      if (res.data.snapshot && window.FPLMinigameRuntime) {
        window.FPLMinigameRuntime.applyOverridesToApp(this.app, this.leagueId, res.data.snapshot, this.app._fixturesResultsJson);
      }
      // Keep active tab focused on saved GW
      if (this.gameType === 'bramann_prediction') this.app.activeBramannPredGW = this.draft.gw_key;
      else if (this.gameType === 'bramann_challenge') this.app.activeBramannChalGW = this.draft.gw_key;
      else if (this.gameType === 'shi62_special') this.app.activeShi62GW = this.draft.gw_key;
      if (typeof this.app.renderAll === 'function') this.app.renderAll();

      this.feedback = {
        type: 'ok',
        msg: this.t(
          `บันทึก ${this.draft.gw_key} (v${this.expectedVersion}) ขึ้นเว็บทันทีแล้ว!`,
          `Saved ${this.draft.gw_key} (v${this.expectedVersion}) live!`
        ),
      };
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Save failed' };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async deleteCurrentGw(confirmed = false) {
    if (!this.draft || this.busy) return;
    const gwKey = this.draft.gw_key;
    if (!confirmed) {
      this.pendingConfirm = { type: 'delete-gw', label: gwKey };
      this.render();
      return;
    }
    this.pendingConfirm = null;
    this.busy = true;
    this.feedback = null;
    this.render();
    try {
      const res = await this.apiFetch('/api/league-admin/gw', {
        method: 'DELETE',
        body: JSON.stringify({
          league_id: this.leagueId,
          game_type: this.gameType,
          gw_key: gwKey,
          gw_num: this.draft.gw_num,
          expected_version: this.expectedVersion,
          note: `ลบ ${gwKey}`,
        }),
      });
      if (res.status === 409 && res.data && res.data.error === 'version_conflict') {
        this.conflictInfo = res.data;
        this.feedback = {
          type: 'err',
          msg: res.data.message || this.t('ข้อมูลถูกแก้ไขโดยแอดมินอื่นก่อนหน้านี้', 'Conflict: modified by another admin'),
        };
        return;
      }
      if (!res.ok || !res.data || !res.data.success) {
        throw new Error((res.data && res.data.error) || `HTTP ${res.status}`);
      }
      if (res.data.snapshot && window.FPLMinigameRuntime) {
        window.FPLMinigameRuntime.applyOverridesToApp(this.app, this.leagueId, res.data.snapshot, this.app._fixturesResultsJson);
      }
      this.loadSelectedGwFromApp();
      this.feedback = {
        type: 'ok',
        msg: this.t(`ลบ ${gwKey} เรียบร้อยแล้ว (กู้คืนได้ในประวัติ)`, `Deleted ${gwKey} (recoverable in History)`),
      };
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Delete failed' };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async loadRevisions() {
    if (!this.session || !this.apiEnabled) return;
    this.revisionsLoading = true;
    this.render();
    try {
      const res = await this.apiFetch(`/api/league-admin/revisions?league=${encodeURIComponent(this.leagueId)}&game_type=${encodeURIComponent(this.gameType)}`);
      if (res.ok && res.data && res.data.success) {
        this.revisions = Array.isArray(res.data.revisions) ? res.data.revisions : [];
      }
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Failed to load revisions' };
    } finally {
      this.revisionsLoading = false;
      this.render();
    }
  }

  async restoreRevision(revId, confirmed = false) {
    if (!revId || this.busy) return;
    if (!confirmed) {
      this.pendingConfirm = { type: 'restore-rev', id: revId };
      this.render();
      return;
    }
    this.pendingConfirm = null;
    this.busy = true;
    this.feedback = null;
    this.render();
    try {
      const res = await this.apiFetch('/api/league-admin/restore', {
        method: 'POST',
        body: JSON.stringify({ league_id: this.leagueId, revision_id: revId }),
      });
      if (!res.ok || !res.data || !res.data.success) {
        throw new Error((res.data && res.data.error) || `HTTP ${res.status}`);
      }
      if (res.data.snapshot && window.FPLMinigameRuntime) {
        window.FPLMinigameRuntime.applyOverridesToApp(this.app, this.leagueId, res.data.snapshot, this.app._fixturesResultsJson);
      }
      this.viewMode = 'editor';
      this.loadSelectedGwFromApp(res.data.gw_key || '');
      this.feedback = {
        type: 'ok',
        msg: this.t(`กู้คืน ${res.data.gw_key} สำเร็จแล้ว!`, `Restored ${res.data.gw_key} successfully!`),
      };
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Restore failed' };
    } finally {
      this.busy = false;
      this.render();
    }
  }

  async handleSubmit(e) {
    e.preventDefault();
    const form = e.target;
    if (form && form.id === 'mg-login-form') {
      const uEl = form.querySelector('[name="username"]');
      const pEl = form.querySelector('[name="password"]');
      const username = String((uEl && uEl.value) || '').trim().toLowerCase();
      const password = String((pEl && pEl.value) || '');
      if (!username || !password) {
        this.feedback = { type: 'err', msg: this.t('กรุณากรอก Username และ Password', 'Please enter Username and Password') };
        this.render();
        return;
      }
      this.busy = true;
      this.feedback = null;
      this.render();
      try {
        const res = await this.apiFetch('/api/league-admin/login', {
          method: 'POST',
          body: JSON.stringify({ league_id: this.leagueId, username, password }),
        });
        if (!res.ok || !res.data || !res.data.success) {
          throw new Error((res.data && res.data.error) || this.t('เข้าสู่ระบบไม่สำเร็จ', 'Login failed'));
        }
        this.session = {
          token: res.data.token,
          expires_at: res.data.expires_at,
          league_id: res.data.league_id,
          username: res.data.username,
          display_name: res.data.display_name,
          allowed_games: res.data.allowed_games || this.allowedGames,
        };
        saveStoredSession(this.leagueId, this.session);
        this.feedback = null;
        await this.verifyAndRefreshSession();
      } catch (err) {
        this.feedback = { type: 'err', msg: err.message || 'Login failed' };
        this.busy = false;
        this.render();
      }
      return;
    }

    if (form && form.id === 'mg-changepw-form') {
      const curPw = String((form.querySelector('[name="current_password"]') || {}).value || '');
      const newPw = String((form.querySelector('[name="new_password"]') || {}).value || '');
      const confPw = String((form.querySelector('[name="confirm_password"]') || {}).value || '');
      if (newPw.length < 8) {
        this.feedback = { type: 'err', msg: this.t('รหัสผ่านใหม่ต้องมีอย่างน้อย 8 ตัวอักษร', 'New password must be at least 8 characters') };
        this.render();
        return;
      }
      if (newPw !== confPw) {
        this.feedback = { type: 'err', msg: this.t('รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน', 'New passwords do not match') };
        this.render();
        return;
      }
      this.busy = true;
      this.feedback = null;
      this.render();
      try {
        const res = await this.apiFetch('/api/league-admin/change-password', {
          method: 'POST',
          body: JSON.stringify({
            league_id: this.leagueId,
            current_password: curPw,
            new_password: newPw,
          }),
        });
        if (!res.ok || !res.data || !res.data.success) {
          throw new Error((res.data && res.data.error) || 'Failed');
        }
        this.session.token = res.data.token;
        this.session.expires_at = res.data.expires_at;
        saveStoredSession(this.leagueId, this.session);
        this.viewMode = 'editor';
        this.feedback = { type: 'ok', msg: this.t('เปลี่ยนรหัสผ่านเรียบร้อยแล้ว', 'Password updated successfully') };
      } catch (err) {
        this.feedback = { type: 'err', msg: err.message || 'Failed' };
      } finally {
        this.busy = false;
        this.render();
      }
    }
  }

  handleInput(e) {
    const el = e.target;
    if (!el || !el.dataset) return;
    if (el.id === 'mg-new-gw-num') {
      this.newGwNumInput = Math.max(1, Math.min(38, parseInt(el.value || '15', 10) || 15));
      return;
    }
    if (el.id === 'mg-paste-textarea') {
      this.pasteText = el.value;
      return;
    }
    if (el.id === 'mg-save-note') {
      this.saveNote = el.value;
      return;
    }
    const mi = Number(el.dataset.matchIdx);
    const field = el.dataset.field;
    if (!Number.isInteger(mi) || !field || !this.draft || !this.draft.matches[mi]) return;
    const m = this.draft.matches[mi];
    if (field === 'side1_handicap' || field === 'side2_handicap') {
      m[field] = el.value.trim();
      m.title = this.gameType === 'shi62_special'
        ? buildShi62MatchTitle(m.tournament, m.side1_code, m.side1_handicap, m.side2_code, m.side2_handicap)
        : buildBramannMatchTitle(m.side1_label || m.side1_code, m.side1_handicap, m.side2_label || m.side2_code, m.side2_handicap);
      this.isDirty = true;
      this.updateLivePreviewDomOnly();
    } else if (field === 'stake_per_leg') {
      m.stake_per_leg = Math.max(10, Math.min(10000, parseInt(el.value || '100', 10) || 100));
      this.isDirty = true;
      this.updateLivePreviewDomOnly();
    } else if (field === 'note') {
      m.note = el.value;
      this.isDirty = true;
    }
  }

  handleChange(e) {
    const el = e.target;
    if (!el || !el.dataset) return;

    if (el.id === 'mg-gw-select') {
      if (this.isDirty && el.value !== this.selectedGwKey) {
        this.pendingConfirm = { type: 'switch-gw', gwKey: el.value };
        this.render({ resetScroll: true });
        return;
      }
      this.pendingConfirm = null;
      this.newGwPickerOpen = false;
      this.loadSelectedGwFromApp(el.value);
      this.render({ resetScroll: true });
      return;
    }
    if (el.id === 'mg-new-gw-commu') {
      this.newGwIsCommu = Boolean(el.checked);
      return;
    }

    const mi = Number(el.dataset.matchIdx);
    const field = el.dataset.field;
    if (!Number.isInteger(mi) || !field || !this.draft || !this.draft.matches[mi]) return;
    const m = this.draft.matches[mi];

    if (this.gameType === 'bramann_challenge') {
      if (field === 'team1_id' || field === 'team2_id') {
        const teams = this.getLeagueTeams();
        const newId = Number(el.value);
        const tObj = teams.find(t => Number(t.entry_id) === newId);
        const autoName = this.resolveChallengeDisplayName(newId);
        if (field === 'team1_id') {
          m.team1_id = newId;
          m.team1_name = tObj ? String(tObj.entry_name || tObj.team_name || '') : '';
          if (autoName && !(m.side1_bets || []).some(b => String(b.name).toLowerCase() === autoName.toLowerCase())) {
            m.side1_bets = [{ name: autoName, legs: 1 }, ...(m.side1_bets || [])];
          }
        } else {
          m.team2_id = newId;
          m.team2_name = tObj ? String(tObj.entry_name || tObj.team_name || '') : '';
          if (autoName && !(m.side2_bets || []).some(b => String(b.name).toLowerCase() === autoName.toLowerCase())) {
            m.side2_bets = [{ name: autoName, legs: 1 }, ...(m.side2_bets || [])];
          }
        }
        m.title = `${m.team1_name} vs ${m.team2_name}`;
        this.isDirty = true;
        this.render();
      } else if (field === 'count_hits' || field === 'count_chips') {
        m[field] = Boolean(el.checked);
        this.isDirty = true;
        this.render();
      }
      return;
    }

    if (field === 'tournament') {
      m.tournament = el.value;
      m.title = buildShi62MatchTitle(m.tournament, m.side1_code, m.side1_handicap, m.side2_code, m.side2_handicap);
      this.isDirty = true;
      this.render();
    } else if (field === 'side1_code' || field === 'side2_code') {
      const code = el.value.toUpperCase();
      m[field] = code;
      if (this.gameType === 'bramann_prediction') {
        if (field === 'side1_code') m.side1_label = code;
        else m.side2_label = code;
        m.title = buildBramannMatchTitle(m.side1_label, m.side1_handicap, m.side2_label, m.side2_handicap);
      } else {
        if (field === 'side1_code' && m.options[0]) m.options[0].label = code;
        if (field === 'side2_code' && m.options.length >= 2) m.options[m.options.length - 1].label = code;
        m.title = buildShi62MatchTitle(m.tournament, m.side1_code, m.side1_handicap, m.side2_code, m.side2_handicap);
      }
      this.isDirty = true;
      this.render();
    } else if (field === 'result_mode') {
      m.result_mode = el.value;
      this.isDirty = true;
      this.render();
    }
  }

  async handleClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'close') { this.close(); return; }
    if (act === 'confirm-yes') {
      const pc = this.pendingConfirm;
      if (!pc) return;
      if (pc.type === 'close') { this.close(true); return; }
      if (pc.type === 'switch-gw') {
        this.pendingConfirm = null;
        this.newGwPickerOpen = false;
        this.loadSelectedGwFromApp(pc.gwKey);
        this.render({ resetScroll: true });
        return;
      }
      if (pc.type === 'switch-game') {
        this.gameType = pc.game;
        this.viewMode = 'editor';
        this.inputMode = 'visual';
        this.pasteParseResult = null;
        this.newGwPickerOpen = false;
        this.pendingConfirm = null;
        this.selectedGwKey = '';
        this.loadSelectedGwFromApp();
        this.render({ resetScroll: true });
        return;
      }
      if (pc.type === 'delete-gw') { await this.deleteCurrentGw(true); return; }
      if (pc.type === 'restore-rev') { await this.restoreRevision(pc.id, true); return; }
      if (pc.type === 'pull-fixtures') { this.pullPremierLeagueFixtures(true); return; }
      return;
    }
    if (act === 'confirm-no') {
      this.pendingConfirm = null;
      this.render();
      return;
    }
    if (act === 'toggle-show-pw') {
      this.showPassword = !this.showPassword;
      const modalRoot = document.getElementById(MODAL_ID) || this.root;
      const pwInput = modalRoot ? modalRoot.querySelector('#mg-login-form input[name="password"]') : null;
      if (pwInput) {
        pwInput.type = this.showPassword ? 'text' : 'password';
        btn.textContent = this.showPassword ? this.t('ซ่อน', 'Hide') : this.t('ดู', 'Show');
      }
      return;
    }
    if (act === 'logout') {
      try { await this.apiFetch('/api/league-admin/logout', { method: 'POST', body: '{}' }); } catch (_) {}
      this.session = null;
      saveStoredSession(this.leagueId, null);
      this.viewMode = 'editor';
      this.pendingConfirm = null;
      this.feedback = { type: 'ok', msg: this.t('ออกจากระบบเรียบร้อยแล้ว', 'Signed out') };
      this.render();
      return;
    }
    if (act === 'switch-game') {
      const nextGame = btn.dataset.game;
      if (!nextGame || nextGame === this.gameType) return;
      if (this.isDirty) {
        this.pendingConfirm = { type: 'switch-game', game: nextGame };
        this.render({ resetScroll: true });
        return;
      }
      this.gameType = nextGame;
      this.viewMode = 'editor';
      this.inputMode = 'visual';
      this.pasteParseResult = null;
      this.newGwPickerOpen = false;
      this.pendingConfirm = null;
      this.selectedGwKey = '';
      this.loadSelectedGwFromApp();
      this.render({ resetScroll: true });
      return;
    }
    if (act === 'set-view') {
      this.viewMode = btn.dataset.view || 'editor';
      this.pendingConfirm = null;
      this.feedback = null;
      if (this.viewMode === 'history') await this.loadRevisions();
      else this.render();
      return;
    }
    if (act === 'set-input-mode') {
      this.inputMode = btn.dataset.mode || 'visual';
      this.render();
      return;
    }
    if (act === 'new-gw') {
      const gws = this.getAvailableGwsForGame();
      const maxNum = gws.reduce((mx, g) => Math.max(mx, Number(g.gw || parseGwNumFromKey(g.name)) || 0), 0);
      this.newGwNumInput = Math.min(38, Math.max(1, maxNum + 1));
      this.newGwIsCommu = false;
      this.newGwPickerOpen = !this.newGwPickerOpen;
      this.render();
      return;
    }
    if (act === 'confirm-new-gw') {
      const num = Number(this.newGwNumInput);
      if (!Number.isInteger(num) || num < 1 || num > 38) {
        this.feedback = { type: 'err', msg: this.t('เลข Gameweek ต้องอยู่ระหว่าง 1 ถึง 38', 'Gameweek must be 1 to 38') };
        this.render();
        return;
      }
      const key = (this.gameType === 'shi62_special' && num === 1 && this.newGwIsCommu) ? 'GW1 (Commu)' : `GW${num}`;
      this.newGwPickerOpen = false;
      this.loadSelectedGwFromApp(key, true);
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'cancel-new-gw') {
      this.newGwPickerOpen = false;
      this.render();
      return;
    }
    if (act === 'delete-gw') { await this.deleteCurrentGw(false); return; }
    if (act === 'pull-fixtures') { this.pullPremierLeagueFixtures(false); return; }
    if (act === 'add-match') {
      if (!this.draft) return;
      if (this.draft.matches.length >= 30) return;
      this.draft.matches.push(this.createEmptyMatchDraft());
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'del-match') {
      const mi = Number(btn.dataset.matchIdx);
      if (!this.draft || !this.draft.matches[mi]) return;
      this.draft.matches.splice(mi, 1);
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'move-match') {
      const mi = Number(btn.dataset.matchIdx);
      const dir = Number(btn.dataset.dir);
      const to = mi + dir;
      if (!this.draft || to < 0 || to >= this.draft.matches.length) return;
      const tmp = this.draft.matches[mi];
      this.draft.matches[mi] = this.draft.matches[to];
      this.draft.matches[to] = tmp;
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'set-hdc') {
      const mi = Number(btn.dataset.matchIdx);
      const side = Number(btn.dataset.side);
      const val = btn.dataset.val || '';
      const m = this.draft && this.draft.matches[mi];
      if (!m) return;
      if (side === 1) {
        m.side1_handicap = val;
        if (val) m.side2_handicap = '';
      } else {
        m.side2_handicap = val;
        if (val) m.side1_handicap = '';
      }
      m.title = this.gameType === 'shi62_special'
        ? buildShi62MatchTitle(m.tournament, m.side1_code, m.side1_handicap, m.side2_code, m.side2_handicap)
        : buildBramannMatchTitle(m.side1_label || m.side1_code, m.side1_handicap, m.side2_label || m.side2_code, m.side2_handicap);
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'toggle-shi62-draw') {
      const mi = Number(btn.dataset.matchIdx);
      const m = this.draft && this.draft.matches[mi];
      if (!m || !Array.isArray(m.options)) return;
      const drawIdx = m.options.findIndex(o => o.label === 'draw');
      if (drawIdx >= 0) {
        m.options.splice(drawIdx, 1);
        if (m.result_mode === 'opt_1') m.result_mode = 'auto';
        else if (m.result_mode === 'opt_2') m.result_mode = 'opt_1';
      } else {
        m.options.splice(1, 0, { label: 'draw', raw_label: 'd', names: [] });
        if (m.result_mode === 'opt_1') m.result_mode = 'opt_2';
      }
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'toggle-bettor') {
      const mi = Number(btn.dataset.matchIdx);
      const sideIdx = Number(btn.dataset.side);
      const name = btn.dataset.name;
      const m = this.draft && this.draft.matches[mi];
      if (!m || !name) return;

      if (this.gameType === 'shi62_special') {
        const opt = m.options && m.options[sideIdx];
        if (!opt) return;
        const idx = opt.names.findIndex(n => n.toLowerCase() === name.toLowerCase());
        if (idx >= 0) opt.names.splice(idx, 1);
        else {
          // Remove from other options on same match to prevent duplicate picks across boxes
          m.options.forEach((o, oi) => {
            if (oi !== sideIdx) o.names = o.names.filter(n => n.toLowerCase() !== name.toLowerCase());
          });
          opt.names.push(name);
        }
      } else {
        const key = sideIdx === 1 ? 'side1_bets' : 'side2_bets';
        const list = m[key] || [];
        const existingIdx = list.findIndex(b => String(b.name).toLowerCase() === name.toLowerCase());
        if (existingIdx >= 0) list.splice(existingIdx, 1);
        else list.push({ name, legs: 1 });
        m[key] = list;
      }
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'cycle-legs') {
      const mi = Number(btn.dataset.matchIdx);
      const sideIdx = Number(btn.dataset.side);
      const name = btn.dataset.name;
      const m = this.draft && this.draft.matches[mi];
      if (!m) return;
      const key = sideIdx === 1 ? 'side1_bets' : 'side2_bets';
      const bet = (m[key] || []).find(b => String(b.name).toLowerCase() === String(name).toLowerCase());
      if (bet) {
        bet.legs = (Number(bet.legs) || 1) >= 5 ? 1 : (Number(bet.legs) || 1) + 1;
        this.isDirty = true;
        this.render();
      }
      return;
    }
    if (act === 'add-guest') {
      const mi = Number(btn.dataset.matchIdx);
      const sideIdx = Number(btn.dataset.side);
      const m = this.draft && this.draft.matches[mi];
      if (!m) return;
      const inp = document.querySelector(`input[data-guest-input="${mi}-${sideIdx}"]`);
      const raw = String((inp && inp.value) || '').trim();
      if (!raw) return;
      if (this.gameType === 'shi62_special') {
        const opt = m.options && m.options[sideIdx];
        if (opt && !opt.names.some(n => n.toLowerCase() === raw.toLowerCase())) opt.names.push(raw);
      } else {
        const key = sideIdx === 1 ? 'side1_bets' : 'side2_bets';
        m[key] = m[key] || [];
        if (!m[key].some(b => String(b.name).toLowerCase() === raw.toLowerCase())) {
          m[key].push({ name: raw, legs: 1 });
        }
      }
      this.isDirty = true;
      this.render();
      return;
    }
    if (act === 'parse-paste') { this.runPasteParse(); return; }
    if (act === 'apply-paste') { this.applyParsedPasteToDraft(); return; }
    if (act === 'fix-typo') {
      const rawTok = btn.dataset.raw;
      const sug = btn.dataset.sug;
      if (rawTok && sug && this.pasteText) {
        const escaped = rawTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        this.pasteText = this.pasteText.replace(new RegExp(`(^|\\s|,)${escaped}(?=\\s|,|$|x\\d|\\*\\d|✅)`, 'gi'), `$1${sug}`);
        this.runPasteParse();
      }
      return;
    }
    if (act === 'toggle-preview') { this.previewExpanded = !this.previewExpanded; this.render(); return; }
    if (act === 'save-draft') { await this.saveDraft(false); return; }
    if (act === 'force-overwrite') { await this.saveDraft(true); return; }
    if (act === 'reload-latest') {
      this.busy = true;
      this.render();
      await this.verifyAndRefreshSession();
      return;
    }
    if (act === 'restore-rev') {
      const revId = Number(btn.dataset.revId);
      await this.restoreRevision(revId);
    }
  }

  updateLivePreviewDomOnly() {
    const el = document.getElementById('mg-live-preview-strip');
    if (!el) return;
    const prev = this.computeLivePreview();
    if (!prev) return;
    const poolEl = el.querySelector('[data-prev-pool]');
    const zEl = el.querySelector('[data-prev-zerosum]');
    if (poolEl) poolEl.textContent = `${Number(prev.pool || 0).toLocaleString()} THB`;
    if (zEl) zEl.textContent = prev.zeroSumOk ? this.t('สมดุล 0 THB ✓', 'Zero-Sum 0 THB ✓') : this.t('ตรวจสมดุล!', 'Check balance');
  }

  render(opts = {}) {
    const root = document.getElementById(MODAL_ID);
    if (!root) return;
    const prevBody = root.querySelector('#mg-studio-body');
    const savedScroll = (!opts.resetScroll && prevBody) ? prevBody.scrollTop : 0;
    const cfg = (this.app && this.app.configs && this.app.configs[this.leagueId]) || {};
    const leagueName = cfg.name || `League ${this.leagueId}`;

    if (!this.session) {
      root.innerHTML = this.renderLoginModal(leagueName);
      return;
    }
    root.innerHTML = this.renderStudioModal(leagueName);
    const nextBody = root.querySelector('#mg-studio-body');
    if (nextBody && savedScroll > 0) {
      nextBody.scrollTop = savedScroll;
    }
  }

  renderLoginModal(leagueName) {
    return `
      <div class="w-full max-w-md bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between px-5 py-4 border-b border-slate-200/80 dark:border-slate-800">
          <div>
            <div class="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 font-display">${this.t('เข้าสู่ระบบแอดมินประจำลีก', 'League Admin Access')}</div>
            <h3 class="text-base font-bold text-slate-900 dark:text-white font-display mt-0.5">${esc(leagueName)} (${esc(this.leagueId)})</h3>
          </div>
          <button type="button" data-act="close" aria-label="Close" class="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center cursor-pointer">✕</button>
        </div>

        <form id="mg-login-form" class="p-5 space-y-4">
          ${!this.apiEnabled ? `
            <div class="p-3 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300">
              ${this.t('กำลังเปิดในโหมดเครื่อง Local — กรุณาเปิดด้วย ?api=local เพื่อเชื่อมต่อ Local Staging Worker', 'Local mode detected — open with ?api=local to test against Local Staging Worker')}
            </div>
          ` : ''}
          ${this.feedback ? `
            <div class="p-3 rounded-xl border text-xs font-medium ${this.feedback.type === 'err' ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'}">
              ${esc(this.feedback.msg)}
            </div>
          ` : ''}

          <div class="space-y-1.5">
            <label class="block text-xs font-semibold text-slate-700 dark:text-slate-300">Username</label>
            <input type="text" name="username" required autocomplete="username" placeholder="username"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          </div>

          <div class="space-y-1.5">
            <label class="block text-xs font-semibold text-slate-700 dark:text-slate-300">Password</label>
            <div class="flex gap-2">
              <input type="${this.showPassword ? 'text' : 'password'}" name="password" required autocomplete="current-password" placeholder="password"
                class="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500" />
              <button type="button" data-act="toggle-show-pw" class="min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap cursor-pointer">
                ${this.showPassword ? this.t('ซ่อน', 'Hide') : this.t('ดู', 'Show')}
              </button>
            </div>
          </div>

          <button type="submit" ${this.busy ? 'disabled' : ''} class="w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-sm font-bold transition-colors cursor-pointer disabled:opacity-50">
            ${this.busy ? this.t('กำลังตรวจสอบ...', 'Signing in...') : this.t('เข้าสู่ระบบจัดการทายผล & ท้าชน', 'Sign In to League Studio')}
          </button>

          <p class="text-[11px] text-center text-slate-500 dark:text-slate-400">
            ${this.t('บัญชีนี้แก้ไขได้เฉพาะลีกนี้เท่านั้น • หากลืมรหัสติดต่อแอดมินเว็บหลัก', 'Scoped strictly to this league only • Contact site admin if you forgot your password')}
          </p>
        </form>
      </div>
    `;
  }

  renderStudioModal(leagueName) {
    const gameLabels = {
      bramann_prediction: this.t('ทายผล', 'Prediction'),
      bramann_challenge: this.t('ท้าชน', 'Challenge'),
      shi62_special: this.t("ทายผล Shi'62", "Shi'62 Prediction"),
    };
    const gws = this.getAvailableGwsForGame();
    const gwOptions = new Set(gws.map(g => g.name));
    if (this.selectedGwKey) gwOptions.add(this.selectedGwKey);
    const sortedGwKeys = Array.from(gwOptions).sort((a, b) => parseGwNumFromKey(b) - parseGwNumFromKey(a));
    const preview = this.viewMode === 'editor' ? this.computeLivePreview() : null;

    return `
      <div class="w-full max-w-4xl max-h-[94dvh] sm:max-h-[90vh] bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden">
        <!-- Sticky Top Header -->
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50/90 dark:bg-slate-900 shrink-0">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <h3 class="text-sm sm:text-base font-bold text-slate-900 dark:text-white font-display truncate">${esc(leagueName)}</h3>
              <span class="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border border-emerald-500/30">
                ${esc(this.session.display_name || this.session.username)} (@${esc(this.session.username)})
              </span>
            </div>
          </div>
          <div class="flex items-center gap-1.5 flex-wrap">
            <button type="button" data-act="set-view" data-view="${this.viewMode === 'history' ? 'editor' : 'history'}" class="min-h-[38px] px-3 py-1 rounded-xl border text-xs font-semibold cursor-pointer ${this.viewMode === 'history' ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 border-transparent' : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'}">
              ${this.viewMode === 'history' ? this.t('← กลับหน้าแก้ไข', '← Back to Editor') : this.t('ประวัติ / ย้อนกลับ', 'History / Undo')}
            </button>
            <button type="button" data-act="set-view" data-view="${this.viewMode === 'password' ? 'editor' : 'password'}" class="min-h-[38px] px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
              ${this.t('เปลี่ยนรหัส', 'Password')}
            </button>
            <button type="button" data-act="logout" class="min-h-[38px] px-2.5 py-1 rounded-xl border border-rose-500/35 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/10 cursor-pointer">
              ${this.t('ออก', 'Logout')}
            </button>
            <button type="button" data-act="close" aria-label="Close" class="min-w-[38px] min-h-[38px] rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center cursor-pointer">✕</button>
          </div>
        </div>

        <!-- Game Switcher & GW Bar -->
        ${this.viewMode === 'editor' ? `
          <div class="px-4 py-2.5 border-b border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div class="flex items-center gap-1.5 flex-wrap">
              ${this.allowedGames.map(gt => `
                <button type="button" data-act="switch-game" data-game="${gt}" class="min-h-[38px] px-3 py-1 rounded-xl text-xs font-bold cursor-pointer transition-colors ${this.gameType === gt ? 'bg-slate-900 text-white dark:bg-emerald-600 dark:text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'}">
                  ${esc(gameLabels[gt] || gt)}
                </button>
              `).join('')}
            </div>

            <div class="flex items-center gap-1.5 flex-wrap">
              <select id="mg-gw-select" aria-label="Select Gameweek" class="min-h-[38px] px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-900 dark:text-white">
                ${sortedGwKeys.map(k => {
                  const hasD1 = Boolean(this.getD1OverrideRow(this.gameType, k));
                  return `<option value="${esc(k)}" ${k === this.selectedGwKey ? 'selected' : ''}>${esc(k)}${hasD1 ? ' ★' : ''}</option>`;
                }).join('')}
              </select>
              <button type="button" data-act="new-gw" class="min-h-[38px] px-3 py-1 rounded-xl border border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/20 text-xs font-bold cursor-pointer whitespace-nowrap">
                + ${this.t('เพิ่ม GW ใหม่', 'New GW')}
              </button>
              <button type="button" data-act="delete-gw" class="min-h-[38px] px-2.5 py-1 rounded-xl border border-rose-500/35 text-rose-700 dark:text-rose-300 hover:bg-rose-500/10 text-xs font-medium cursor-pointer whitespace-nowrap">
                ${this.t('ลบ GW นี้', 'Delete GW')}
              </button>
            </div>
          </div>
          ${this.newGwPickerOpen ? `
            <div class="px-4 py-2.5 border-b border-emerald-500/30 bg-emerald-500/10 flex flex-wrap items-center gap-2 shrink-0">
              <label class="text-xs font-bold text-emerald-900 dark:text-emerald-200">${this.t('สร้างสัปดาห์ใหม่ GW:', 'Create New GW:')}</label>
              <input id="mg-new-gw-num" type="number" min="1" max="38" value="${Number(this.newGwNumInput) || 15}" class="w-20 min-h-[36px] px-2.5 py-1 rounded-lg border border-emerald-500/40 bg-white dark:bg-slate-900 text-xs font-mono font-bold text-slate-900 dark:text-white" />
              ${this.gameType === 'shi62_special' ? `
                <label class="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input id="mg-new-gw-commu" type="checkbox" ${this.newGwIsCommu ? 'checked' : ''} class="w-4 h-4 accent-emerald-600" />
                  <span>Commu</span>
                </label>
              ` : ''}
              <button type="button" data-act="confirm-new-gw" class="min-h-[36px] px-3 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold cursor-pointer">${this.t('สร้าง GW', 'Create')}</button>
              <button type="button" data-act="cancel-new-gw" class="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs cursor-pointer">${this.t('ยกเลิก', 'Cancel')}</button>
            </div>
          ` : ''}
        ` : ''}

        <!-- Scrollable Body -->
        <div id="mg-studio-body" class="flex-1 overflow-y-auto p-4 space-y-4">
          ${this.pendingConfirm ? `
            <div class="p-3.5 rounded-xl border border-amber-500/50 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2">
              <div class="text-xs font-bold text-amber-900 dark:text-amber-200">
                ${this.pendingConfirm.type === 'delete-gw'
                  ? this.t(`ยืนยันลบ ${esc(this.pendingConfirm.label)} ออกจากหน้าเว็บ? (กู้คืนได้ในประวัติ)`, `Confirm removing ${esc(this.pendingConfirm.label)}? (Recoverable in History)`)
                  : (this.pendingConfirm.type === 'restore-rev'
                    ? this.t(`ยืนยันกู้คืนข้อมูลกลับไปยังเวอร์ชัน #${Number(this.pendingConfirm.id)}?`, `Confirm restoring to revision #${Number(this.pendingConfirm.id)}?`)
                    : (this.pendingConfirm.type === 'pull-fixtures'
                      ? this.t(`แทนที่คู่เดิมด้วยโปรแกรมพรีเมียร์ลีก ${Number(this.pendingConfirm.count)} คู่?`, `Replace current matches with ${Number(this.pendingConfirm.count)} EPL fixtures?`)
                      : (this.pendingConfirm.type === 'switch-gw'
                        ? this.t(`มีการแก้ไขที่ยังไม่ได้บันทึก ยืนยันสลับไป ${esc(this.pendingConfirm.gwKey)}? (ค่าที่แก้ไว้จะหาย)`, `Unsaved changes will be lost. Switch to ${esc(this.pendingConfirm.gwKey)}?`)
                        : (this.pendingConfirm.type === 'switch-game'
                          ? this.t('มีการแก้ไขที่ยังไม่ได้บันทึก ยืนยันสลับไปแก้ไขเกมอื่น? (ค่าที่แก้ไว้จะหาย)', 'Unsaved changes will be lost. Switch game tab?')
                          : this.t('มีการแก้ไขที่ยังไม่ได้บันทึก ยืนยันปิดหน้าต่าง?', 'You have unsaved changes. Close anyway?')))))}
              </div>
              <div class="flex items-center gap-2">
                <button type="button" data-act="confirm-yes" class="min-h-[36px] px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer">${this.t('ยืนยัน', 'Confirm')}</button>
                <button type="button" data-act="confirm-no" class="min-h-[36px] px-3 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium cursor-pointer">${this.t('ยกเลิก', 'Cancel')}</button>
              </div>
            </div>
          ` : ''}
          ${this.feedback ? `
            <div class="p-3 rounded-xl border text-xs font-medium ${this.feedback.type === 'err' ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'}">
              ${esc(this.feedback.msg)}
            </div>
          ` : ''}

          ${this.conflictInfo ? `
            <div class="p-3.5 rounded-xl border border-amber-500/50 bg-amber-500/10 space-y-2">
              <div class="text-xs font-bold text-amber-900 dark:text-amber-200">${esc(this.conflictInfo.message || this.t('ตรวจพบการแก้ไขชนกัน', 'Version conflict detected'))}</div>
              <div class="flex flex-wrap gap-2">
                <button type="button" data-act="reload-latest" class="min-h-[38px] px-3 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-xs font-semibold cursor-pointer">${this.t('โหลดเวอร์ชันล่าสุดมาดู', 'Reload Latest')}</button>
                <button type="button" data-act="force-overwrite" class="min-h-[38px] px-3 py-1 rounded-lg bg-amber-600 text-white text-xs font-semibold cursor-pointer">${this.t('ยืนยันบันทึกทับของเดิม', 'Force Overwrite')}</button>
              </div>
            </div>
          ` : ''}

          ${this.viewMode === 'password' ? this.renderChangePasswordView()
            : (this.viewMode === 'history' ? this.renderHistoryView()
              : this.renderEditorView())}
        </div>

        <!-- Sticky Bottom Live Preview & Save Bar -->
        ${this.viewMode === 'editor' && this.draft ? `
          <div id="mg-live-preview-strip" class="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/95 dark:bg-slate-900/95 space-y-2.5 shrink-0">
            ${this.previewExpanded && preview ? `
              <div class="max-h-36 overflow-y-auto p-2.5 rounded-xl bg-white dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex flex-wrap gap-1.5">
                ${preview.summary.length > 0 ? preview.summary.map(s => `
                  <span class="text-[11px] px-2 py-0.5 rounded-md border font-mono ${s.net > 0 ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800' : (s.net < 0 ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800' : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700')}">
                    ${esc(s.name)}: <strong>${s.net > 0 ? '+' : ''}${s.net.toLocaleString()}</strong>
                  </span>
                `).join('') : `<span class="text-xs text-slate-500">${this.t('ยังไม่มีรายการคิดเงิน (หรือกำลังรอผลแข่ง)', 'No settled payouts yet')}</span>`}
              </div>
            ` : ''}

            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 flex-wrap text-xs">
                <span class="font-bold text-slate-800 dark:text-slate-200">${esc(this.draft.gw_key)} (${this.draft.matches.length} ${this.t('คู่', 'matches')})</span>
                <span class="px-2 py-0.5 rounded-md bg-slate-200/80 dark:bg-slate-800 font-mono font-bold text-slate-900 dark:text-white" data-prev-pool>
                  ${Number((preview && preview.pool) || 0).toLocaleString()} THB
                </span>
                <span class="px-2 py-0.5 rounded-md font-mono text-[11px] ${preview && preview.zeroSumOk ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300' : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'}" data-prev-zerosum>
                  ${preview && preview.zeroSumOk ? this.t('สมดุล 0 THB ✓', 'Zero-Sum 0 THB ✓') : this.t('ตรวจสมดุล!', 'Check balance')}
                </span>
                <button type="button" data-act="toggle-preview" class="text-xs font-semibold text-blue-700 dark:text-blue-400 underline cursor-pointer">
                  ${this.previewExpanded ? this.t('ซ่อนสรุปยอดรายคน', 'Hide breakdown') : this.t('ดูสรุปยอดรายคน', 'Preview payouts')}
                </button>
              </div>

              <div class="flex items-center gap-2 w-full sm:w-auto">
                <input id="mg-save-note" type="text" maxlength="120" value="${esc(this.saveNote)}" placeholder="${this.t('หมายเหตุ (เช่น แก้ขาของ Oak)', 'Save note (optional)')}"
                  class="flex-1 sm:w-44 min-h-[40px] px-2.5 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-slate-900 dark:text-white" />
                <button type="button" data-act="save-draft" ${this.busy ? 'disabled' : ''} class="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold whitespace-nowrap cursor-pointer disabled:opacity-50">
                  ${this.busy ? this.t('กำลังบันทึก...', 'Saving...') : this.t('บันทึกขึ้นเว็บทันที', 'Save Live Now')}
                </button>
              </div>
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }

  renderChangePasswordView() {
    return `
      <form id="mg-changepw-form" class="max-w-md mx-auto p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 space-y-3">
        <h4 class="text-sm font-bold text-slate-900 dark:text-white">${this.t('เปลี่ยนรหัสผ่านบัญชีแอดมินลีก', 'Change League Admin Password')}</h4>
        <div class="space-y-1">
          <label class="block text-xs font-medium text-slate-700 dark:text-slate-300">${this.t('รหัสผ่านปัจจุบัน', 'Current Password')}</label>
          <input type="password" name="current_password" required class="w-full min-h-[42px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white" />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-medium text-slate-700 dark:text-slate-300">${this.t('รหัสผ่านใหม่ (อย่างน้อย 8 ตัว)', 'New Password (min 8 chars)')}</label>
          <input type="password" name="new_password" required minlength="8" class="w-full min-h-[42px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white" />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-medium text-slate-700 dark:text-slate-300">${this.t('ยืนยันรหัสผ่านใหม่', 'Confirm New Password')}</label>
          <input type="password" name="confirm_password" required minlength="8" class="w-full min-h-[42px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white" />
        </div>
        <button type="submit" ${this.busy ? 'disabled' : ''} class="w-full min-h-[42px] rounded-xl bg-slate-900 dark:bg-emerald-600 text-white text-xs font-bold cursor-pointer">
          ${this.t('บันทึกรหัสผ่านใหม่', 'Update Password')}
        </button>
      </form>
    `;
  }

  renderHistoryView() {
    if (this.revisionsLoading) {
      return `<div class="py-10 text-center text-xs text-slate-500">${this.t('กำลังโหลดประวัติการแก้ไข...', 'Loading revision history...')}</div>`;
    }
    if (!this.revisions || this.revisions.length === 0) {
      return `<div class="py-10 text-center text-xs text-slate-500">${this.t('ยังไม่มีประวัติการแก้ไขในเกมนี้', 'No revision history recorded for this game yet')}</div>`;
    }
    const actLabels = {
      save: this.t('บันทึก', 'Save'),
      delete: this.t('ลบ', 'Delete'),
      restore: this.t('กู้คืน', 'Restore'),
      baseline: this.t('ข้อมูลต้นฉบับ', 'Baseline'),
    };
    return `
      <div class="space-y-2.5">
        <p class="text-xs text-slate-600 dark:text-slate-400">
          ${this.t('หากอัปเดตหรือลบข้อมูลผิดพลาด สามารถกด "กู้คืนเวอร์ชันนี้" เพื่อย้อนกลับได้ทันที', 'Restore any previous snapshot in 1 click if a mistake was saved.')}
        </p>
        ${this.revisions.map(r => `
          <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/40 flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0 space-y-0.5">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="font-bold text-xs text-slate-900 dark:text-white">${esc(r.gw_key)}</span>
                <span class="px-2 py-0.5 rounded text-[11px] font-mono bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200">${esc(actLabels[r.action] || r.action)} v${Number(r.version)}</span>
                <span class="text-[11px] text-slate-500 dark:text-slate-400">${r.is_baseline ? this.t('ต้นฉบับก่อนแก้ไข', 'Original baseline') : `${Number(r.match_count || 0)} ${this.t('คู่', 'matches')}`}</span>
              </div>
              <div class="text-[11px] text-slate-600 dark:text-slate-400">
                ${this.t('โดย', 'By')} <strong>${esc(r.actor_name || r.actor_username)}</strong> (@${esc(r.actor_username)}) · ${esc(String(r.created_at || '').slice(0, 16).replace('T', ' '))}
              </div>
              ${r.note ? `<div class="text-[11px] text-slate-500 dark:text-slate-400">${esc(r.note)}</div>` : ''}
            </div>
            ${r.action !== 'delete' ? `
              <button type="button" data-act="restore-rev" data-rev-id="${Number(r.id)}" ${this.busy ? 'disabled' : ''} class="min-h-[38px] px-3 py-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-500/20 text-xs font-bold cursor-pointer whitespace-nowrap">
                ${this.t('กู้คืนเวอร์ชันนี้', 'Restore Version')}
              </button>
            ` : ''}
          </div>
        `).join('')}
      </div>
    `;
  }

  renderEditorView() {
    if (!this.draft) return '';
    if (this.gameType === 'bramann_challenge') {
      return this.renderChallengeEditor();
    }
    return `
      <div class="space-y-4">
        <!-- Input Mode Switcher (Visual Form vs LINE Quick Paste) -->
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="inline-flex p-1 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700">
            <button type="button" data-act="set-input-mode" data-mode="visual" class="min-h-[36px] px-3 py-1 rounded-lg text-xs font-bold cursor-pointer ${this.inputMode === 'visual' ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-2xs' : 'text-slate-600 dark:text-slate-400'}">
              ${this.t('ฟอร์มแก้ไขทีละคู่', 'Visual Editor')}
            </button>
            <button type="button" data-act="set-input-mode" data-mode="paste" class="min-h-[36px] px-3 py-1 rounded-lg text-xs font-bold cursor-pointer ${this.inputMode === 'paste' ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-2xs' : 'text-slate-600 dark:text-slate-400'}">
              ${this.t('วางข้อความจาก LINE', 'Paste from LINE')}
            </button>
          </div>

          ${this.inputMode === 'visual' ? `
            <div class="flex items-center gap-2 flex-wrap">
              <button type="button" data-act="pull-fixtures" class="min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer whitespace-nowrap">
                ${this.t(`ดึงโปรแกรมพรีเมียร์ลีก ${esc(this.draft.gw_key)}`, `Load EPL ${esc(this.draft.gw_key)} Fixtures`)}
              </button>
              <button type="button" data-act="add-match" class="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-slate-700 text-white text-xs font-bold cursor-pointer whitespace-nowrap">
                + ${this.t('เพิ่มคู่เอง', 'Add Match')}
              </button>
            </div>
          ` : ''}
        </div>

        ${this.inputMode === 'paste' ? this.renderPastePanel() : this.renderPredictionVisualCards()}
      </div>
    `;
  }

  renderPastePanel() {
    const example = this.gameType === 'shi62_special'
      ? `GW15\nARS -0.5 v BOU\nARS / Dow Oo\nd / Totti\nBOU / Sia\n\nMCI -1 v CHE\nMCI / Oo Boy\nCHE / Dow ✅`
      : `GW15\nARS -0.5 vs BOU\nARS Oakx5 Oo Bx5\nBOU Dotmanx5 jrj ✅\n\nMCI -1 vs CHE\nMCI Oo 4OURx5\nCHE Hongx5`;

    const res = this.pasteParseResult;
    return `
      <div class="space-y-3">
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300">
          ${this.t(
            'วางข้อความสรุปทายผลจากกลุ่ม LINE ด้านล่าง แล้วกด "แปลงข้อความ" เพื่อตรวจสอบชื่อสะกดผิดและพรีวิวก่อนบันทึกจริง (รองรับทั้งใส่ ✅ เอง และไม่ใส่ ✅ เพื่อให้ระบบคิดผลอัตโนมัติจากผลบอลจริง)',
            'Paste LINE prediction text below, then click "Parse & Check" to review typo warnings and live payouts before saving.'
          )}
        </div>

        <textarea id="mg-paste-textarea" rows="10" placeholder="${esc(example)}"
          class="w-full p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500">${esc(this.pasteText)}</textarea>

        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-act="parse-paste" class="min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-emerald-600 text-white text-xs font-bold cursor-pointer">
            ${this.t('แปลงข้อความ & ตรวจความถูกต้อง', 'Parse & Validate')}
          </button>
          ${res && res.gameweeks && res.gameweeks.length > 0 ? `
            <button type="button" data-act="apply-paste" class="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold cursor-pointer">
              ${this.t(`นำเข้า ${esc(res.gameweeks[0].gw_key)} (${res.gameweeks[0].matches.length} คู่) →`, `Import ${esc(res.gameweeks[0].gw_key)} (${res.gameweeks[0].matches.length} matches) →`)}
            </button>
          ` : ''}
        </div>

        ${res ? `
          <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 space-y-2">
            <div class="text-xs font-bold text-slate-900 dark:text-white">
              ${res.gameweeks.length > 0
                ? this.t(`ตรวจพบ ${esc(res.gameweeks[0].gw_key)} จำนวน ${res.gameweeks[0].matches.length} คู่`, `Detected ${esc(res.gameweeks[0].gw_key)}: ${res.gameweeks[0].matches.length} matches`)
                : this.t('ไม่พบรูปแบบคู่แข่งขัน (ต้องมี vs หรือ v คั่นชื่อทีม)', 'No valid match lines found')}
            </div>
            ${res.warnings && res.warnings.length > 0 ? `
              <div class="space-y-1.5">
                <div class="text-[11px] font-bold text-amber-800 dark:text-amber-300">${this.t('คำเตือนชื่อผู้ทายผล (ตรวจสอบก่อนนำเข้า):', 'Player Name Warnings:')}</div>
                ${res.warnings.map(w => `
                  <div class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs">
                    <span>${this.t(`บรรทัด ${w.line}: ไม่พบ "${esc(w.raw_name)}"`, `Line ${w.line}: Unknown "${esc(w.raw_name)}"`)}${w.suggestion ? ` — ${this.t('หมายถึง', 'Did you mean')} <strong>${esc(w.suggestion)}</strong>?` : ` (${this.t('จะนับเป็น Guest', 'treated as Guest')})`}</span>
                    ${w.suggestion ? `<button type="button" data-act="fix-typo" data-raw="${esc(w.raw_name)}" data-sug="${esc(w.suggestion)}" class="min-h-[32px] px-2.5 py-0.5 rounded-md bg-amber-600 text-white text-[11px] font-bold cursor-pointer">${this.t(`แก้เป็น ${esc(w.suggestion)}`, `Fix → ${esc(w.suggestion)}`)}</button>` : ''}
                  </div>
                `).join('')}
              </div>
            ` : `<div class="text-xs text-emerald-700 dark:text-emerald-400 font-medium">${this.t('✓ รายชื่อผู้ทายผลทั้งหมดตรงกับสมาชิกในระบบ', '✓ All player names matched')}</div>`}
          </div>
        ` : ''}
      </div>
    `;
  }

  renderPredictionVisualCards() {
    const roster = getRosterForGame(this.gameType, this.getLeagueTeams());
    const isShi62 = this.gameType === 'shi62_special';
    const matches = this.draft.matches || [];

    if (matches.length === 0) {
      return `<div class="py-8 text-center text-xs text-slate-500">${this.t('ยังไม่มีคู่แข่งขัน กด "+ เพิ่มคู่เอง" หรือ "ดึงโปรแกรมพรีเมียร์ลีก" ด้านบน', 'No matches yet. Click "+ Add Match" or "Load EPL Fixtures" above.')}</div>`;
    }

    return matches.map((m, mi) => {
      const s1Code = String(m.side1_code || m.side1_label || 'ARS').toUpperCase();
      const s2Code = String(m.side2_code || m.side2_label || 'CHE').toUpperCase();
      const clubChoices = Array.from(new Set([...CLUB_OPTIONS, s1Code, s2Code].filter(Boolean)));
      const hasDrawOpt = isShi62 && (m.options || []).some(o => o.label === 'draw');

      const renderMemberChips = (sideIdx, selectedList, isBramann) => {
        const selectedMap = new Map();
        if (isBramann) {
          (selectedList || []).forEach(b => selectedMap.set(String(b.name).toLowerCase(), Number(b.legs) || 1));
        } else {
          (selectedList || []).forEach(n => selectedMap.set(String(n).toLowerCase(), 1));
        }
        const extraGuests = [];
        selectedMap.forEach((legs, k) => {
          if (!roster.some(r => r.display_name.toLowerCase() === k)) {
            const origName = isBramann
              ? ((selectedList || []).find(b => String(b.name).toLowerCase() === k) || {}).name
              : (selectedList || []).find(n => String(n).toLowerCase() === k);
            if (origName) extraGuests.push({ display_name: origName, legs });
          }
        });

        return `
          <div class="flex flex-wrap gap-1.5">
            ${roster.map(r => {
              const legs = selectedMap.get(r.display_name.toLowerCase()) || 0;
              const active = legs > 0;
              return `
                <div class="inline-flex items-center rounded-lg border text-xs overflow-hidden ${active ? 'bg-emerald-600 text-white border-emerald-600 font-bold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'}">
                  <button type="button" data-act="toggle-bettor" data-match-idx="${mi}" data-side="${sideIdx}" data-name="${esc(r.display_name)}" class="min-h-[34px] px-2 py-1 cursor-pointer">
                    ${esc(r.display_name)}
                  </button>
                  ${active && isBramann ? `
                    <button type="button" data-act="cycle-legs" data-match-idx="${mi}" data-side="${sideIdx}" data-name="${esc(r.display_name)}" title="${this.t('แตะเพื่อเปลี่ยนจำนวนขา (x1-x5)', 'Tap to cycle legs (x1-x5)')}" class="min-h-[34px] px-1.5 py-1 bg-emerald-800/60 hover:bg-emerald-900 text-[11px] font-mono font-extrabold cursor-pointer">
                      x${legs}
                    </button>
                  ` : ''}
                </div>
              `;
            }).join('')}
            ${extraGuests.map(g => `
              <div class="inline-flex items-center rounded-lg border bg-blue-600 text-white border-blue-600 text-xs font-bold overflow-hidden">
                <button type="button" data-act="toggle-bettor" data-match-idx="${mi}" data-side="${sideIdx}" data-name="${esc(g.display_name)}" class="min-h-[34px] px-2 py-1 cursor-pointer">${esc(g.display_name)} ×</button>
                ${isBramann ? `<button type="button" data-act="cycle-legs" data-match-idx="${mi}" data-side="${sideIdx}" data-name="${esc(g.display_name)}" class="min-h-[34px] px-1.5 py-1 bg-blue-800/60 text-[11px] font-mono cursor-pointer">x${g.legs}</button>` : ''}
              </div>
            `).join('')}
          </div>
          <div class="flex gap-1.5 mt-2">
            <input type="text" data-guest-input="${mi}-${sideIdx}" maxlength="32" placeholder="${this.t('+ ชื่อ Guest', '+ Guest name')}" class="flex-1 min-h-[34px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white" />
            <button type="button" data-act="add-guest" data-match-idx="${mi}" data-side="${sideIdx}" class="min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-xs font-semibold cursor-pointer">+</button>
          </div>
        `;
      };

      return `
        <div class="p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/35 space-y-3">
          <!-- Match Card Header -->
          <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200/70 dark:border-slate-700/70">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="px-2 py-0.5 rounded-md bg-slate-900 text-white dark:bg-slate-700 text-xs font-mono font-bold">#${mi + 1}</span>
              ${isShi62 ? `
                <select data-match-idx="${mi}" data-field="tournament" aria-label="Tournament" class="min-h-[34px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-800 dark:text-slate-200">
                  <option value="" ${!m.tournament ? 'selected' : ''}>EPL</option>
                  <option value="UCL" ${m.tournament === 'UCL' ? 'selected' : ''}>UCL</option>
                  <option value="FA CUP" ${m.tournament === 'FA CUP' ? 'selected' : ''}>FA CUP</option>
                  <option value="CARABAO" ${m.tournament === 'CARABAO' ? 'selected' : ''}>CARABAO</option>
                </select>
                <button type="button" data-act="toggle-shi62-draw" data-match-idx="${mi}" class="min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-semibold cursor-pointer ${hasDrawOpt ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}">
                  ${hasDrawOpt ? this.t('3 ช่อง (มีเสมอ ✓)', '3-Way (Draw ON)') : this.t('2 ช่อง (+เปิดเสมอ)', '2-Way (+Draw)')}
                </button>
              ` : ''}
            </div>

            <div class="flex items-center gap-1.5 flex-wrap">
              <select data-match-idx="${mi}" data-field="result_mode" aria-label="Result Settlement Mode" class="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-800 dark:text-slate-200">
                <option value="auto" ${m.result_mode === 'auto' ? 'selected' : ''}>${this.t('ผลบอลจริง (Auto)', 'Auto (FPL Result)')}</option>
                ${isShi62 ? (m.options || []).map((o, oi) => `
                  <option value="opt_${oi}" ${m.result_mode === `opt_${oi}` ? 'selected' : ''}>${this.t('ชนะ', 'Win')}: ${esc(o.label === 'draw' ? this.t('เสมอ', 'Draw') : o.label)}</option>
                `).join('') : `
                  <option value="side1" ${m.result_mode === 'side1' ? 'selected' : ''}>${this.t('ชนะฝั่ง 1', 'Side 1 Win')}: ${esc(s1Code)}</option>
                  <option value="side2" ${m.result_mode === 'side2' ? 'selected' : ''}>${this.t('ชนะฝั่ง 2', 'Side 2 Win')}: ${esc(s2Code)}</option>
                `}
                <option value="${isShi62 ? 'void' : 'push'}" ${(m.result_mode === 'push' || m.result_mode === 'void') ? 'selected' : ''}>${this.t('เสมอ / ยก (Push)', 'Push / Void')}</option>
                <option value="postponed" ${m.result_mode === 'postponed' ? 'selected' : ''}>${this.t('เลื่อนแข่ง', 'Postponed')}</option>
                <option value="pending" ${m.result_mode === 'pending' ? 'selected' : ''}>${this.t('รอผลแข่ง', 'Pending')}</option>
              </select>
              <button type="button" data-act="move-match" data-match-idx="${mi}" data-dir="-1" class="min-w-[34px] min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 text-xs cursor-pointer" title="Up">↑</button>
              <button type="button" data-act="move-match" data-match-idx="${mi}" data-dir="1" class="min-w-[34px] min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 text-xs cursor-pointer" title="Down">↓</button>
              <button type="button" data-act="del-match" data-match-idx="${mi}" class="min-h-[34px] px-2.5 rounded-lg border border-rose-500/35 text-rose-700 dark:text-rose-300 text-xs font-semibold cursor-pointer">${this.t('ลบ', 'Del')}</button>
            </div>
          </div>

          <!-- Teams & Handicaps Row -->
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-2">
              <div class="flex items-center gap-2">
                <span class="text-[11px] font-bold text-slate-500 uppercase">${this.t('ทีม 1', 'Side 1')}</span>
                <select data-match-idx="${mi}" data-field="side1_code" class="flex-1 min-h-[36px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-900 dark:text-white">
                  ${clubChoices.map(c => `<option value="${esc(c)}" ${c === s1Code ? 'selected' : ''}>${esc(c)}${LIVESCORE_TEAMS[c] ? ` (${esc(LIVESCORE_TEAMS[c].name)})` : ''}</option>`).join('')}
                </select>
                <input type="text" data-match-idx="${mi}" data-field="side1_handicap" value="${esc(m.side1_handicap || '')}" placeholder="${this.t('ต่อ', 'Hcp')}" class="w-16 min-h-[36px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-mono text-center text-slate-900 dark:text-white" />
              </div>
              <div class="flex flex-wrap gap-1">
                ${QUICK_HANDICAPS.map(h => `<button type="button" data-act="set-hdc" data-match-idx="${mi}" data-side="1" data-val="${esc(h)}" class="min-h-[28px] px-2 rounded text-[11px] font-mono cursor-pointer ${(m.side1_handicap || '') === h ? 'bg-amber-500 text-white font-bold' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${h || '0'}</button>`).join('')}
              </div>
            </div>

            <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-2">
              <div class="flex items-center gap-2">
                <span class="text-[11px] font-bold text-slate-500 uppercase">${this.t('ทีม 2', 'Side 2')}</span>
                <select data-match-idx="${mi}" data-field="side2_code" class="flex-1 min-h-[36px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-bold text-slate-900 dark:text-white">
                  ${clubChoices.map(c => `<option value="${esc(c)}" ${c === s2Code ? 'selected' : ''}>${esc(c)}${LIVESCORE_TEAMS[c] ? ` (${esc(LIVESCORE_TEAMS[c].name)})` : ''}</option>`).join('')}
                </select>
                <input type="text" data-match-idx="${mi}" data-field="side2_handicap" value="${esc(m.side2_handicap || '')}" placeholder="${this.t('ต่อ', 'Hcp')}" class="w-16 min-h-[36px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs font-mono text-center text-slate-900 dark:text-white" />
              </div>
              <div class="flex flex-wrap gap-1">
                ${QUICK_HANDICAPS.map(h => `<button type="button" data-act="set-hdc" data-match-idx="${mi}" data-side="2" data-val="${esc(h)}" class="min-h-[28px] px-2 rounded text-[11px] font-mono cursor-pointer ${(m.side2_handicap || '') === h ? 'bg-amber-500 text-white font-bold' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${h || '0'}</button>`).join('')}
              </div>
            </div>
          </div>

          <!-- Bettor Picker Grids -->
          ${isShi62 ? `
            <div class="grid grid-cols-1 ${(m.options || []).length === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2'} gap-2.5">
              ${(m.options || []).map((opt, oi) => `
                <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800">
                  <div class="text-xs font-bold text-slate-800 dark:text-slate-200 mb-2">
                    ${opt.label === 'draw' ? this.t('เสมอ (Draw)', 'Draw') : esc(opt.label)} (${(opt.names || []).length} ${this.t('ขา', 'picks')})
                  </div>
                  ${renderMemberChips(oi, opt.names || [], false)}
                </div>
              `).join('')}
            </div>
          ` : `
            <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800">
                <div class="text-xs font-bold text-slate-800 dark:text-slate-200 mb-2">
                  ${esc(s1Code)} (${(m.side1_bets || []).reduce((s, b) => s + (Number(b.legs) || 1), 0)} ${this.t('ขา', 'legs')})
                </div>
                ${renderMemberChips(1, m.side1_bets || [], true)}
              </div>
              <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800">
                <div class="text-xs font-bold text-slate-800 dark:text-slate-200 mb-2">
                  ${esc(s2Code)} (${(m.side2_bets || []).reduce((s, b) => s + (Number(b.legs) || 1), 0)} ${this.t('ขา', 'legs')})
                </div>
                ${renderMemberChips(2, m.side2_bets || [], true)}
              </div>
            </div>
          `}
        </div>
      `;
    }).join('');
  }

  renderChallengeEditor() {
    const teams = this.getLeagueTeams();
    const roster = getRosterForGame('bramann_challenge', teams);
    const matches = (this.draft && this.draft.matches) || [];

    return `
      <div class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-xs text-slate-600 dark:text-slate-400">
            ${this.t('เลือก 2 ทีมดวลคะแนนแฟนตาซี พร้อมตั้งกติกาหักลบ/ชิป และขาเชียร์ทั้ง 2 ฝั่ง (ระบบคำนวณคะแนนและ Tie-Breaker อัตโนมัติ)', 'Pick 2 fantasy teams to duel, configure hits/chips rules, and select supporters.')}
          </p>
          <button type="button" data-act="add-match" class="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-emerald-600 text-white text-xs font-bold cursor-pointer whitespace-nowrap">
            + ${this.t('เพิ่มคู่ท้าชน', 'Add Challenge')}
          </button>
        </div>

        ${matches.map((m, mi) => {
          const renderSupporters = (sideIdx, bets) => {
            const selMap = new Map((bets || []).map(b => [String(b.name).toLowerCase(), Number(b.legs) || 1]));
            return `
              <div class="flex flex-wrap gap-1.5">
                ${roster.map(r => {
                  const legs = selMap.get(r.display_name.toLowerCase()) || 0;
                  const active = legs > 0;
                  return `
                    <div class="inline-flex items-center rounded-lg border text-xs overflow-hidden ${active ? 'bg-emerald-600 text-white border-emerald-600 font-bold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'}">
                      <button type="button" data-act="toggle-bettor" data-match-idx="${mi}" data-side="${sideIdx}" data-name="${esc(r.display_name)}" class="min-h-[34px] px-2 py-1 cursor-pointer">${esc(r.display_name)}</button>
                      ${active ? `<button type="button" data-act="cycle-legs" data-match-idx="${mi}" data-side="${sideIdx}" data-name="${esc(r.display_name)}" class="min-h-[34px] px-1.5 py-1 bg-emerald-800/60 text-[11px] font-mono font-extrabold cursor-pointer">x${legs}</button>` : ''}
                    </div>
                  `;
                }).join('')}
              </div>
            `;
          };

          return `
            <div class="p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/35 space-y-3">
              <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-200/70 dark:border-slate-700/70">
                <span class="px-2 py-0.5 rounded-md bg-slate-900 text-white dark:bg-slate-700 text-xs font-mono font-bold">CHALLENGE #${mi + 1}</span>
                <button type="button" data-act="del-match" data-match-idx="${mi}" class="min-h-[34px] px-2.5 rounded-lg border border-rose-500/35 text-rose-700 dark:text-rose-300 text-xs font-semibold cursor-pointer">${this.t('ลบคู่', 'Remove')}</button>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div class="space-y-1">
                  <label class="block text-[11px] font-bold text-slate-600 dark:text-slate-400">${this.t('ทีมฝั่งที่ 1', 'Side 1 Team')}</label>
                  <select data-match-idx="${mi}" data-field="team1_id" class="w-full min-h-[40px] px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-900 dark:text-white">
                    ${teams.map(t => `<option value="${Number(t.entry_id)}" ${Number(t.entry_id) === Number(m.team1_id) ? 'selected' : ''}>${esc(t.entry_name || t.team_name)} (${esc(t.player_name)})</option>`).join('')}
                  </select>
                </div>
                <div class="space-y-1">
                  <label class="block text-[11px] font-bold text-slate-600 dark:text-slate-400">${this.t('ทีมฝั่งที่ 2', 'Side 2 Team')}</label>
                  <select data-match-idx="${mi}" data-field="team2_id" class="w-full min-h-[40px] px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-bold text-slate-900 dark:text-white">
                    ${teams.map(t => `<option value="${Number(t.entry_id)}" ${Number(t.entry_id) === Number(m.team2_id) ? 'selected' : ''}>${esc(t.entry_name || t.team_name)} (${esc(t.player_name)})</option>`).join('')}
                  </select>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-4 text-xs">
                <label class="inline-flex items-center gap-2 min-h-[36px] cursor-pointer">
                  <input type="checkbox" data-match-idx="${mi}" data-field="count_hits" ${m.count_hits !== false ? 'checked' : ''} class="w-4 h-4 accent-emerald-600" />
                  <span class="font-medium text-slate-800 dark:text-slate-200">${this.t('หักแต้มย้ายตัว (Hits)', 'Deduct Hits')}</span>
                </label>
                <label class="inline-flex items-center gap-2 min-h-[36px] cursor-pointer">
                  <input type="checkbox" data-match-idx="${mi}" data-field="count_chips" ${m.count_chips ? 'checked' : ''} class="w-4 h-4 accent-emerald-600" />
                  <span class="font-medium text-slate-800 dark:text-slate-200">${this.t('นับคะแนนชิป (BB / 3xC)', 'Count Chips')}</span>
                </label>
                <label class="inline-flex items-center gap-2">
                  <span class="font-medium text-slate-600 dark:text-slate-400">${this.t('ขาละ (THB):', 'Stake/Leg:')}</span>
                  <input type="number" min="10" max="10000" step="10" data-match-idx="${mi}" data-field="stake_per_leg" value="${Number(m.stake_per_leg) || 100}" class="w-20 min-h-[36px] px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white" />
                </label>
              </div>

              <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-2">
                  <div class="text-xs font-bold text-slate-800 dark:text-slate-200">${this.t('ขาเชียร์ฝั่ง 1', 'Backing Side 1')}: ${esc(m.team1_name)}</div>
                  ${renderSupporters(1, m.side1_bets)}
                </div>
                <div class="p-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 space-y-2">
                  <div class="text-xs font-bold text-slate-800 dark:text-slate-200">${this.t('ขาเชียร์ฝั่ง 2', 'Backing Side 2')}: ${esc(m.team2_name)}</div>
                  ${renderSupporters(2, m.side2_bets)}
                </div>
              </div>

              <input type="text" data-match-idx="${mi}" data-field="note" value="${esc(m.note || '')}" placeholder="${this.t('หมายเหตุเพิ่มเติม (ถ้ามี)', 'Optional note')}"
                class="w-full min-h-[36px] px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white" />
            </div>
          `;
        }).join('')}
      </div>
    `;
  }
}

const controller = new MinigameAdminController();

if (typeof window !== 'undefined') {
  window.FPLMinigameAdmin = {
    open(app, initialGameType) {
      return controller.open(app, initialGameType);
    },
    close() {
      return controller.close(true);
    },
  };
}
