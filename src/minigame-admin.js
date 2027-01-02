import {
  AUTO_SETTLE_MIN_GW,
  BRAMANN_PLAYER_MAPPING,
  LIVESCORE_TEAMS,
  SHI62_PLAYER_MAPPING,
  buildBramannMatchTitle,
  buildFixturesIndex,
  buildPlayerResolver,
  buildShi62MatchTitle,
  computeBramannChallengeData,
  computeBramannPredictionData,
  computeShi62SpecialData,
  exportGwToEditableDraft,
  getRosterForGame,
  isKnownPlayerToken,
  normalizeTeamCode,
  parseBramannPredictionText,
  parseNumericHandicap,
  parseShi62PredictionText,
  resolveFixtureForMatch,
  stripInvisibleChars,
} from '../workers/minigame-engine.js';
import { getMinigameBase } from './minigame-runtime.js';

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

function parseGwNumFromKey(gwKey, fallbackGw = 1) {
  const m = String(gwKey || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : fallbackGw;
}

const BRAMANN_ONLY_ALIASES = new Set(
  Object.keys(BRAMANN_PLAYER_MAPPING).filter(k => !Object.prototype.hasOwnProperty.call(SHI62_PLAYER_MAPPING, k))
);
const SHI62_ONLY_ALIASES = new Set(
  Object.keys(SHI62_PLAYER_MAPPING).filter(k => !Object.prototype.hasOwnProperty.call(BRAMANN_PLAYER_MAPPING, k))
);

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
    this.pasteSelectedGwIdx = 0;
    this.pasteStale = false;
    this.pasteMeta = null;
    this.pasteError = null;
    this.pasteParseSeq = 0;
    this._pasteFlashTimer = null;
    this.revisions = [];
    this.revisionsLoading = false;
    this.saveNote = '';
    this.newGwPickerOpen = false;
    this.newGwNumInput = 1;
    this.newGwIsCommu = false;
    this.pendingConfirm = null; // { type: 'delete-gw' | 'restore-rev' | 'close' | 'pull-fixtures' | 'apply-paste' | 'switch-gw' | 'switch-game', id?: any, label?: string }
    this.busy = false;
    this.writing = false; // a save, delete, restore or password change is on its way to the server
    this.openSeq = 0; // goes up on every open and close, so a late answer knows its window is gone
    this.feedback = null; // { type: 'ok' | 'warn' | 'err', msg: '' }
    this.sessionVerifyError = null;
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

  getDefaultGwNum() {
    const gws = this.getAvailableGwsForGame();
    let maxGw = 0;
    for (const g of gws) {
      const n = Number(g && (g.gw || parseGwNumFromKey(g.name, 0))) || 0;
      if (n > maxGw) maxGw = n;
    }
    const lData = this.getLeagueData();
    const latestGw = Number(lData && lData.latest_gw) || 0;
    const appGw = Number(this.app && this.app.selectedGW) || 0;
    const best = maxGw || latestGw || appGw || 1;
    return Math.max(1, Math.min(38, best));
  }

  getLeagueBadgeInfo() {
    const lid = String(this.leagueId || '').trim();
    if (lid === '5349') {
      return {
        code: '#5349',
        tag: 'BRAMANN',
        cls: 'bg-indigo-500/15 text-indigo-800 dark:text-indigo-300 border-indigo-500/35',
      };
    }
    if (lid === '187827') {
      return {
        code: '#187827',
        tag: "SHI'62",
        cls: 'bg-amber-500/15 text-amber-900 dark:text-amber-300 border-amber-500/40',
      };
    }
    return {
      code: `#${lid}`,
      tag: 'LEAGUE',
      cls: 'bg-slate-200/80 text-slate-800 dark:bg-slate-800 dark:text-slate-200 border-slate-300 dark:border-slate-700',
    };
  }

  clearPasteState() {
    if (this._pasteFlashTimer) {
      clearTimeout(this._pasteFlashTimer);
      this._pasteFlashTimer = null;
    }
    this.pasteText = '';
    this.pasteParseResult = null;
    this.pasteSelectedGwIdx = 0;
    this.pasteStale = false;
    this.pasteMeta = null;
    this.pasteError = null;
    this.pasteParseSeq = 0;
  }

  resetTransientState() {
    this.selectedGwKey = '';
    this.draft = null;
    this.baselineDraft = null;
    this.expectedVersion = null;
    this.isDirty = false;
    this.conflictInfo = null;
    this.previewExpanded = false;
    this.showPassword = false;
    this.clearPasteState();
    this.revisions = [];
    this.revisionsLoading = false;
    this.saveNote = '';
    this.newGwPickerOpen = false;
    this.newGwNumInput = this.getDefaultGwNum();
    this.newGwIsCommu = false;
    this.pendingConfirm = null;
    this.feedback = null;
    this.sessionVerifyError = null;
  }

  async open(app, initialGameType) {
    if (this.writing) return;
    this.openSeq += 1;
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
    this.resetTransientState();
    this.session = loadStoredSession(this.leagueId);
    this.viewMode = 'editor';
    this.inputMode = 'visual';

    const hadRoot = Boolean(document.getElementById(MODAL_ID));
    if (!hadRoot) {
      this._prevFocusedEl = (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement)
        ? document.activeElement
        : null;
    }
    this.ensureModalRoot();
    if (!hadRoot && app && typeof app.lockBodyScroll === 'function') app.lockBodyScroll();
    document.addEventListener('keydown', this._onKeyDown);

    if (this.session && this.apiEnabled) {
      this.busy = true;
      this.render({ resetScroll: true, focusInitial: !hadRoot });
      await this.verifyAndRefreshSession();
    } else {
      this.loadSelectedGwFromApp();
      this.render({ resetScroll: true, focusInitial: !hadRoot });
    }
  }

  close(force = false) {
    // Closing now would hide whether the change was saved. Every request ends by itself within 20 seconds.
    if (this.writing) return;
    if (!force && this.isDirty && this.session) {
      if (!this.pendingConfirm || this.pendingConfirm.type !== 'close') {
        this.pendingConfirm = { type: 'close' };
        this.render({ resetScroll: true });
        return;
      }
    }
    const prevEl = this._prevFocusedEl;
    this._prevFocusedEl = null;
    this.resetTransientState();
    this.busy = false;
    this.openSeq += 1;
    document.removeEventListener('keydown', this._onKeyDown);
    const root = document.getElementById(MODAL_ID);
    if (root) {
      root.remove();
      if (this.app && typeof this.app.unlockBodyScroll === 'function') this.app.unlockBodyScroll();
    }
    if (prevEl && typeof prevEl.focus === 'function' && document.contains(prevEl)) {
      try { prevEl.focus(); } catch (_) {}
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
      root.setAttribute('aria-labelledby', 'mg-modal-title');
      root.addEventListener('mousedown', (e) => {
        const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
        const btn = targetEl && targetEl.closest ? targetEl.closest('[data-act="parse-paste"]') : null;
        if (btn) e.preventDefault();
      });
      root.addEventListener('click', (e) => {
        if (e.target === root) this.close();
        else this.handleClick(e);
      });
      root.addEventListener('input', (e) => this.handleInput(e));
      root.addEventListener('change', (e) => this.handleChange(e));
      root.addEventListener('paste', (e) => {
        if (e.target && e.target.id === 'mg-paste-textarea') {
          setTimeout(() => this.syncPasteTextareaFromDom(), 0);
        }
      });
      root.addEventListener('submit', (e) => this.handleSubmit(e));
      root.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target && e.target.dataset && e.target.dataset.guestInput) {
          e.preventDefault();
          const parts = String(e.target.dataset.guestInput).split('-');
          const mi = Number(parts[0]);
          const sideIdx = Number(parts[1]);
          if (Number.isInteger(mi) && Number.isInteger(sideIdx)) {
            this.addGuestFromInput(mi, sideIdx, e.target.value);
          }
        }
      });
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
    const leagueId = this.leagueId;
    const session = this.session;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let resp;
    let data;
    try {
      resp = await fetch(`${this.apiBase}${path}`, {
        ...opts,
        headers,
        cache: 'no-store',
        signal: ctrl.signal,
      });
      data = await resp.json().catch((err) => {
        if (ctrl.signal.aborted) throw err;
        return {};
      });
    } catch (err) {
      if (!ctrl.signal.aborted) throw err;
      throw new Error(opts.method && opts.method !== 'GET'
        ? this.t('เซิร์ฟเวอร์ไม่ตอบใน 20 วินาที ข้อมูลอาจบันทึกไปแล้ว ให้ตรวจที่ประวัติก่อนกดซ้ำ', 'No answer within 20 seconds. The change may already be saved: check History before trying again.')
        : this.t('เซิร์ฟเวอร์ไม่ตอบใน 20 วินาที กรุณาลองใหม่', 'No answer within 20 seconds. Please try again.'));
    } finally {
      clearTimeout(timer);
    }
    if (resp.status === 401 && session && !String(path).includes('/login')) {
      if (this.session === session) this.session = null;
      saveStoredSession(leagueId, null);
    }
    return { ok: resp.ok, status: resp.status, data };
  }

  async verifyAndRefreshSession() {
    this.sessionVerifyError = null;
    const seq = this.openSeq;
    try {
      const res = await this.apiFetch(`/api/league-admin/session?league=${encodeURIComponent(this.leagueId)}`);
      if (seq !== this.openSeq) return;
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
      if (seq !== this.openSeq) return;
      this.draft = null;
      this.sessionVerifyError = err.message || 'Network error';
      this.feedback = { type: 'err', msg: this.sessionVerifyError };
    } finally {
      if (seq === this.openSeq) {
        this.busy = false;
        this.render();
      }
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
    const fallbackKey = `GW${this.getDefaultGwNum()}`;
    if (!targetKey || (!allowNew && !gws.some(g => g.name === targetKey))) {
      if (this.gameType === 'bramann_prediction') {
        targetKey = (this.app && this.app.activeBramannPredGW) || (gws.length ? gws[gws.length - 1].name : fallbackKey);
      } else if (this.gameType === 'bramann_challenge') {
        targetKey = (this.app && this.app.activeBramannChalGW) || (gws.length ? gws[gws.length - 1].name : fallbackKey);
      } else {
        targetKey = (this.app && this.app.activeShi62GW) || (gws.length ? gws[0].name : fallbackKey);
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
      const gwNum = parseGwNumFromKey(targetKey, this.getDefaultGwNum());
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
        result_mode: (this.draft && this.draft.gw_num >= 13) ? 'auto' : 'pending',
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
        result_mode: (this.draft && this.draft.gw_num >= 13) ? 'auto' : 'pending',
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
      id: `gw${(this.draft && this.draft.gw_num) || this.getDefaultGwNum()}_m${((this.draft && this.draft.matches && this.draft.matches.length) || 0) + 1}`,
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
    const fxIdx = this.currentFixturesIndex();
    const overrideRow = [{
      game_type: this.gameType,
      gw_key: this.draft.gw_key,
      gw_num: this.draft.gw_num,
      sort_order: this.draft.sort_order || 1,
      is_deleted: 0,
      payload: this.draft,
    }];

    if (this.gameType === 'bramann_prediction') {
      const base = getMinigameBase(this.app, this.gameType, this.leagueId);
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
      const base = getMinigameBase(this.app, this.gameType, this.leagueId);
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
      const base = getMinigameBase(this.app, this.gameType, this.leagueId);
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
      this.render({ resetScroll: true });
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
        this.render({ resetScroll: true });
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
    this.render({ resetScroll: true });
  }

  /** Feedback after a change reached D1. Warns when visitors may still see the previous results. */
  publishedFeedback(data, msg) {
    if (!data || !data.public_delayed) return { type: 'ok', msg };
    return {
      type: 'warn',
      msg: `${msg} ${this.t(
        '⚠ ข้อมูลบันทึกแล้ว แต่อัปเดตหน้าเว็บไม่สำเร็จ สมาชิกอาจเห็นผลเดิมได้นานถึง 10 นาที',
        '⚠ Your change is stored, but the public page could not be refreshed. Members may see the old results for up to 10 minutes.'
      )}`,
    };
  }

  /** Problems in the pasted text that concern one Gameweek, as readable lines. */
  getPasteProblems(gwKey) {
    const res = this.pasteParseResult || {};
    const concerns = (x) => !x.gw_key || x.gw_key === gwKey;
    return [
      ...(res.issues || []).filter(concerns).map(x => ({
        line: x.line,
        text: this.t(`บรรทัด ${x.line}: ${x.message_th}`, `Line ${x.line}: ${x.message_en}`),
      })),
      ...(res.warnings || []).filter(concerns).map(w => ({
        line: w.line,
        text: this.t(
          `บรรทัด ${w.line}: ไม่รู้จักชื่อ "${w.raw_name}"${w.suggestion ? ` (อาจหมายถึง ${w.suggestion})` : ''} ระบบจะคิดเงินให้เป็นแขกรับเชิญ`,
          `Line ${w.line}: unknown name "${w.raw_name}"${w.suggestion ? ` (maybe ${w.suggestion})` : ''} will be settled as a guest`
        ),
      })),
    ].sort((a, b) => a.line - b.line).map(x => x.text);
  }

  detectPasteGuards(rawText, parseResult) {
    const raw = stripInvisibleChars(rawText);
    const hasExplicitGwHeader = /^\s*(?:(?:GW|W)\s*\d+|COMMU)\s*$/im.test(raw);
    const hasBramannLegs = /(?:^|[\s,])[A-Za-z0-9ก-๙]+[xX*][2-5](?=$|[\s,✅])/m.test(raw);
    const hasShi62DrawLine = /^\s*(?:d|draw|เสมอ)\s*[\.\:\/]/im.test(raw);
    const shi62OptionLines = raw.match(/^\s*[A-Za-z]{1,4}\s*[\.\:\/]\s+\S+/gm) || [];

    let bramannOnlyHits = 0;
    let shi62OnlyHits = 0;
    const tokens = raw.split(/[\s,]+/);
    for (const tok of tokens) {
      const cleaned = tok.replace(/✅/g, '').replace(/[xX*]\d+$/, '').replace(/^[\.\:\/]+|[\.\:\/]+$/g, '').toLowerCase();
      if (!cleaned || cleaned.length < 2) continue;
      if (BRAMANN_ONLY_ALIASES.has(cleaned)) bramannOnlyHits += 1;
      if (SHI62_ONLY_ALIASES.has(cleaned)) shi62OnlyHits += 1;
    }

    const gws = (parseResult && Array.isArray(parseResult.gameweeks)) ? parseResult.gameweeks : [];
    let formatMismatch = null;
    if (this.gameType === 'bramann_prediction') {
      if ((hasShi62DrawLine || (shi62OptionLines.length >= 3 && shi62OnlyHits >= 2)) && !hasBramannLegs && bramannOnlyHits === 0) {
        formatMismatch = 'shi62';
      }
    } else if (this.gameType === 'shi62_special') {
      const totalNames = gws.reduce((s, g) => s + (g.matches || []).reduce((ms, m) => ms + (m.options || []).reduce((os, o) => os + (o.names ? o.names.length : 0), 0), 0), 0);
      if (hasBramannLegs || (gws.length > 0 && totalNames === 0) || (bramannOnlyHits >= 2 && bramannOnlyHits > shi62OnlyHits)) {
        formatMismatch = 'bramann';
      }
    }

    return {
      hasExplicitGwHeader,
      formatMismatch,
      multiGwCount: gws.length,
    };
  }

  runPasteParse() {
    const ta = document.getElementById('mg-paste-textarea');
    if (ta && typeof ta.value === 'string') {
      this.pasteText = ta.value;
    }
    if (ta && typeof ta.blur === 'function') {
      ta.blur();
    }
    const raw = stripInvisibleChars(this.pasteText || '');
    const extraTeams = this.getLeagueTeams();
    const defaultGw = (this.draft && this.draft.gw_num) || this.getDefaultGwNum();
    if (!raw.trim()) {
      this.pasteError = this.t('กรุณาวางข้อความจาก LINE ก่อนกดแปลงข้อความ', 'Please paste LINE text before validating');
      this.pasteParseResult = null;
      this.pasteMeta = null;
      this.pasteStale = false;
      this.pendingConfirm = null;
      this.feedback = null;
      this.render({ scrollToPasteResult: true, flashPasteResult: true });
      return;
    }
    this.pasteError = null;
    this.feedback = null;
    this.pendingConfirm = null;
    this.pasteStale = false;
    this.pasteSelectedGwIdx = 0;
    this.pasteParseSeq = (Number(this.pasteParseSeq) || 0) + 1;
    this.pasteParseResult = this.gameType === 'shi62_special'
      ? parseShi62PredictionText(raw, { extraTeams, defaultGwNum: defaultGw })
      : parseBramannPredictionText(raw, { extraTeams, defaultGwNum: defaultGw });
    this.pasteMeta = this.detectPasteGuards(raw, this.pasteParseResult);
    this.render({ scrollToPasteResult: true, flashPasteResult: true });
  }

  applyParsedPasteToDraft(confirmed = false) {
    if (this.pasteStale || !this.pasteParseResult || !this.pasteParseResult.gameweeks || !this.pasteParseResult.gameweeks.length) {
      this.feedback = { type: 'err', msg: this.t('กรุณากด "แปลงข้อความ & ตรวจความถูกต้อง" ก่อนนำเข้า', 'Please click "Parse & Validate" before importing') };
      this.render();
      return;
    }
    const idx = Math.max(0, Math.min(this.pasteParseResult.gameweeks.length - 1, Number(this.pasteSelectedGwIdx) || 0));
    const targetGw = this.pasteParseResult.gameweeks[idx];
    const existingGws = this.getAvailableGwsForGame();
    const gwAlreadyExists = existingGws.some(g => g.name === targetGw.gw_key);
    const meta = this.pasteMeta || { hasExplicitGwHeader: true, formatMismatch: null };

    if (!confirmed) {
      const reasons = [];
      if (meta.formatMismatch === 'bramann') {
        reasons.push(this.t(
          'รูปแบบข้อความดูเหมือนของลีก Bramann (5349) ไม่ใช่ Shi\'62 (187827) — ตรวจสอบชื่อลีกก่อนนำเข้า',
          'Text format looks like Bramann (5349) rather than Shi\'62 (187827) — verify target league before importing'
        ));
      } else if (meta.formatMismatch === 'shi62') {
        reasons.push(this.t(
          'รูปแบบข้อความดูเหมือนของลีก Shi\'62 (187827) ไม่ใช่ Bramann (5349) — ตรวจสอบชื่อลีกก่อนนำเข้า',
          'Text format looks like Shi\'62 (187827) rather than Bramann (5349) — verify target league before importing'
        ));
      }
      if (gwAlreadyExists) {
        if (!meta.hasExplicitGwHeader) {
          reasons.push(this.t(
            `ไม่พบบรรทัดหัวข้อ GWxx ในข้อความ — การนำเข้าจะเขียนทับข้อมูลเดิมของ ${targetGw.gw_key}`,
            `No GWxx header line detected — importing will overwrite existing ${targetGw.gw_key}`
          ));
        } else {
          reasons.push(this.t(
            `${targetGw.gw_key} มีข้อมูลอยู่แล้ว — การนำเข้าจะแทนที่คู่แข่งขันเดิมทั้งหมดของ ${targetGw.gw_key}`,
            `${targetGw.gw_key} already exists — importing will replace all current matches in ${targetGw.gw_key}`
          ));
        }
      }
      const problems = this.getPasteProblems(targetGw.gw_key);
      reasons.push(...problems.slice(0, 12));
      if (problems.length > 12) {
        reasons.push(this.t(`และอีก ${problems.length - 12} จุด`, `and ${problems.length - 12} more`));
      }
      if (reasons.length > 0) {
        this.pendingConfirm = { type: 'apply-paste', gwKey: targetGw.gw_key, reasons };
        this.render({ resetScroll: true });
        return;
      }
    }

    this.pendingConfirm = null;
    this.selectedGwKey = targetGw.gw_key;
    const d1Row = this.getD1OverrideRow(this.gameType, targetGw.gw_key);
    this.expectedVersion = (d1Row && Number(d1Row.is_deleted) === 0) ? Number(d1Row.version) : 0;
    if (!d1Row || Number(d1Row.is_deleted) === 1) {
      const staticGw = (getMinigameBase(this.app, this.gameType, this.leagueId).gameweeks || []).find(g => g.name === targetGw.gw_key);
      this.baselineDraft = staticGw ? exportGwToEditableDraft(this.gameType, staticGw) : null;
    } else {
      this.baselineDraft = null;
    }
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
    this.render({ resetScroll: true });
  }

  async saveDraft(forceOverwrite = false) {
    if (!this.draft || this.busy) return;
    this.busy = true;
    this.writing = true;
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
        throw new Error((res.data && res.data.error) || `HTTP ${res.status}`);
      }
      this.expectedVersion = Number(res.data.version) || 1;
      this.conflictInfo = null;
      this.baselineDraft = null;
      this.isDirty = false;
      this.saveNote = '';
      this.clearPasteState();
      // Keep active tab focused on saved GW (and mark user-picked so background sync doesn't snap back)
      if (this.app) {
        if (this.gameType === 'bramann_prediction') {
          this.app.activeBramannPredGW = this.draft.gw_key;
          this.app._userPickedBramannPredGW = true;
        } else if (this.gameType === 'bramann_challenge') {
          this.app.activeBramannChalGW = this.draft.gw_key;
          this.app._userPickedBramannChalGW = true;
        } else if (this.gameType === 'shi62_special') {
          this.app.activeShi62GW = this.draft.gw_key;
          this.app._userPickedShi62GW = true;
        }
      }
      if (res.data.snapshot && window.FPLMinigameRuntime) {
        window.FPLMinigameRuntime.applyOverridesToApp(this.app, this.leagueId, res.data.snapshot, this.app._fixturesResultsJson);
      } else if (this.app && typeof this.app.renderAll === 'function') {
        this.app.renderAll();
      }

      this.feedback = this.publishedFeedback(res.data, res.data.public_delayed
        ? this.t(`บันทึก ${this.draft.gw_key} (v${this.expectedVersion}) แล้ว`, `Saved ${this.draft.gw_key} (v${this.expectedVersion})`)
        : this.t(
          `บันทึก ${this.draft.gw_key} (v${this.expectedVersion}) ขึ้นเว็บทันทีแล้ว!`,
          `Saved ${this.draft.gw_key} (v${this.expectedVersion}) live!`
        ));
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Save failed' };
    } finally {
      this.busy = false;
      this.writing = false;
      this.render({ resetScroll: true });
    }
  }

  async deleteCurrentGw(confirmed = false) {
    if (!this.draft || this.busy) return;
    const gwKey = this.draft.gw_key;
    if (!confirmed) {
      this.pendingConfirm = { type: 'delete-gw', label: gwKey };
      this.render({ resetScroll: true });
      return;
    }
    this.pendingConfirm = null;
    this.busy = true;
    this.writing = true;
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
      this.clearPasteState();
      this.loadSelectedGwFromApp();
      this.feedback = this.publishedFeedback(
        res.data,
        this.t(`ลบ ${gwKey} เรียบร้อยแล้ว (กู้คืนได้ในประวัติ)`, `Deleted ${gwKey} (recoverable in History)`)
      );
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Delete failed' };
    } finally {
      this.busy = false;
      this.writing = false;
      this.render({ resetScroll: true });
    }
  }

  async loadRevisions() {
    if (!this.session || !this.apiEnabled) return;
    const seq = this.openSeq;
    const gameType = this.gameType;
    const isCurrent = () => seq === this.openSeq && gameType === this.gameType;
    this.revisionsLoading = true;
    this.render();
    try {
      const res = await this.apiFetch(`/api/league-admin/revisions?league=${encodeURIComponent(this.leagueId)}&game_type=${encodeURIComponent(gameType)}`);
      if (!isCurrent()) return;
      if (res.ok && res.data && res.data.success) {
        this.revisions = Array.isArray(res.data.revisions) ? res.data.revisions : [];
      } else {
        this.feedback = {
          type: 'err',
          msg: (res.data && res.data.error) || this.t(`โหลดประวัติการแก้ไขไม่สำเร็จ (HTTP ${res.status})`, `Failed to load revision history (HTTP ${res.status})`),
        };
      }
    } catch (err) {
      if (isCurrent()) this.feedback = { type: 'err', msg: err.message || 'Failed to load revisions' };
    } finally {
      if (isCurrent()) {
        this.revisionsLoading = false;
        this.render();
      }
    }
  }

  async restoreRevision(revId, confirmed = false) {
    if (!revId || this.busy) return;
    if (!confirmed) {
      this.pendingConfirm = { type: 'restore-rev', id: revId };
      this.render({ resetScroll: true });
      return;
    }
    this.pendingConfirm = null;
    this.busy = true;
    this.writing = true;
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
      this.clearPasteState();
      this.viewMode = 'editor';
      this.loadSelectedGwFromApp(res.data.gw_key || '');
      this.feedback = this.publishedFeedback(
        res.data,
        this.t(`กู้คืน ${res.data.gw_key} สำเร็จแล้ว!`, `Restored ${res.data.gw_key} successfully!`)
      );
    } catch (err) {
      this.feedback = { type: 'err', msg: err.message || 'Restore failed' };
    } finally {
      this.busy = false;
      this.writing = false;
      this.render({ resetScroll: true });
    }
  }

  async handleSubmit(e) {
    e.preventDefault();
    if (this.busy) return;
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
      this.writing = true;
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
        this.writing = false;
        this.render();
      }
    }
  }

  syncPasteTextareaFromDom() {
    const ta = document.getElementById('mg-paste-textarea');
    if (!ta) return;
    const nextVal = ta.value;
    const changed = nextVal !== this.pasteText;
    this.pasteText = nextVal;
    if (changed) {
      this.pasteError = null;
      if (this.pasteParseResult || this.pasteMeta || this.pasteStale) {
        this.pasteParseResult = null;
        this.pasteMeta = null;
        this.pasteSelectedGwIdx = 0;
        this.pasteStale = Boolean(nextVal.trim());
        this.pendingConfirm = null;
      }
    }
    this.updatePasteStaleDom();
  }

  updatePasteStaleDom() {
    if (!this.pendingConfirm) {
      const confirmBanner = document.getElementById('mg-pending-confirm-banner');
      if (confirmBanner) confirmBanner.remove();
    }
    const actionsEl = document.getElementById('mg-paste-actions');
    if (actionsEl) {
      const clearBtn = actionsEl.querySelector('[data-act="clear-paste"]');
      if (clearBtn) clearBtn.disabled = !this.pasteText;
      const applyBtn = actionsEl.querySelector('[data-act="apply-paste"]');
      if (applyBtn) applyBtn.remove();
      const parseBtn = actionsEl.querySelector('[data-act="parse-paste"]');
      if (parseBtn && (this.pasteStale || !this.pasteParseResult)) {
        parseBtn.textContent = this.t('แปลงข้อความ & ตรวจความถูกต้อง', 'Parse & Validate');
        parseBtn.className = 'min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer touch-manipulation active:scale-[0.98] transition-all';
      }
    }
    const resultEl = document.getElementById('mg-paste-result');
    if (resultEl) {
      if (this.pasteError) {
        resultEl.innerHTML = `<div class="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs text-rose-700 dark:text-rose-300 font-medium">${esc(this.pasteError)}</div>`;
      } else if (this.pasteStale) {
        resultEl.innerHTML = `<div class="p-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300 font-medium">${esc(this.t('ข้อความถูกแก้ไขแล้ว — กรุณากด "แปลงข้อความ & ตรวจความถูกต้อง" ใหม่อีกครั้งก่อนนำเข้า', 'Text edited — please click "Parse & Validate" again before importing'))}</div>`;
      } else {
        resultEl.innerHTML = '';
      }
    }
  }

  addGuestFromInput(mi, sideIdx, rawInput) {
    const m = this.draft && this.draft.matches && this.draft.matches[mi];
    if (!m) return;
    const raw = String(rawInput || '').trim();
    if (!raw) return;
    const teams = this.getLeagueTeams();
    const resolver = buildPlayerResolver(this.gameType, teams);
    const known = isKnownPlayerToken(raw, this.gameType, teams);
    const resolvedName = known ? resolver(raw).display_name : raw;

    if (this.gameType === 'shi62_special') {
      const opt = m.options && m.options[sideIdx];
      if (!opt) return;
      m.options.forEach((o, oi) => {
        if (oi !== sideIdx) o.names = (o.names || []).filter(n => n.toLowerCase() !== resolvedName.toLowerCase());
      });
      if (!opt.names.some(n => n.toLowerCase() === resolvedName.toLowerCase())) {
        opt.names.push(resolvedName);
      }
    } else {
      const key = sideIdx === 1 ? 'side1_bets' : 'side2_bets';
      m[key] = m[key] || [];
      if (!m[key].some(b => String(b.name).toLowerCase() === resolvedName.toLowerCase())) {
        m[key].push({ name: resolvedName, legs: 1 });
      }
    }
    this.isDirty = true;
    this.render();
  }

  handleInput(e) {
    const el = e.target;
    if (!el || !el.dataset || this.busy) return;
    if (el.id === 'mg-new-gw-num') {
      this.newGwNumInput = Math.max(1, Math.min(38, parseInt(el.value || String(this.getDefaultGwNum()), 10) || this.getDefaultGwNum()));
      return;
    }
    if (el.id === 'mg-paste-textarea') {
      this.syncPasteTextareaFromDom();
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
      const noteEl = document.querySelector(`#${MODAL_ID} [data-manual-result="${mi}"]`);
      if (noteEl) {
        const reason = this.manualResultReason(m);
        noteEl.textContent = reason;
        noteEl.classList.toggle('hidden', !reason);
      }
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
    if (!el || !el.dataset || this.busy) return;

    if (el.id === 'mg-paste-textarea') {
      this.syncPasteTextareaFromDom();
      return;
    }
    if (el.id === 'mg-gw-select') {
      if (this.isDirty && el.value !== this.selectedGwKey) {
        this.pendingConfirm = { type: 'switch-gw', gwKey: el.value };
        this.render({ resetScroll: true });
        return;
      }
      this.pendingConfirm = null;
      this.newGwPickerOpen = false;
      this.clearPasteState();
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
          const prevAutoName = this.resolveChallengeDisplayName(m.team1_id);
          m.team1_id = newId;
          m.team1_name = tObj ? String(tObj.entry_name || tObj.team_name || '') : '';
          let nextBets = [...(m.side1_bets || [])];
          if (prevAutoName && (!autoName || prevAutoName.toLowerCase() !== autoName.toLowerCase())) {
            nextBets = nextBets.filter(b => String(b.name).toLowerCase() !== prevAutoName.toLowerCase());
          }
          if (autoName && !nextBets.some(b => String(b.name).toLowerCase() === autoName.toLowerCase())) {
            nextBets = [{ name: autoName, legs: 1 }, ...nextBets];
          }
          m.side1_bets = nextBets;
        } else {
          const prevAutoName = this.resolveChallengeDisplayName(m.team2_id);
          m.team2_id = newId;
          m.team2_name = tObj ? String(tObj.entry_name || tObj.team_name || '') : '';
          let nextBets = [...(m.side2_bets || [])];
          if (prevAutoName && (!autoName || prevAutoName.toLowerCase() !== autoName.toLowerCase())) {
            nextBets = nextBets.filter(b => String(b.name).toLowerCase() !== prevAutoName.toLowerCase());
          }
          if (autoName && !nextBets.some(b => String(b.name).toLowerCase() === autoName.toLowerCase())) {
            nextBets = [{ name: autoName, legs: 1 }, ...nextBets];
          }
          m.side2_bets = nextBets;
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
    const targetEl = (e.target && e.target.nodeType === 1) ? e.target : (e.target && e.target.parentElement);
    const btn = targetEl && targetEl.closest ? targetEl.closest('[data-act]') : null;
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'close') { this.close(); return; }
    // What is on screen must stay what is being saved
    if (this.busy) return;
    if (act === 'confirm-yes') {
      const pc = this.pendingConfirm;
      if (!pc) return;
      if (pc.type === 'close') { this.close(true); return; }
      if (pc.type === 'switch-gw') {
        this.pendingConfirm = null;
        this.newGwPickerOpen = false;
        this.clearPasteState();
        this.loadSelectedGwFromApp(pc.gwKey);
        this.render({ resetScroll: true });
        return;
      }
      if (pc.type === 'switch-game') {
        this.gameType = pc.game;
        this.viewMode = 'editor';
        this.inputMode = 'visual';
        this.clearPasteState();
        this.newGwPickerOpen = false;
        this.pendingConfirm = null;
        this.selectedGwKey = '';
        this.loadSelectedGwFromApp();
        this.render({ resetScroll: true });
        return;
      }
      if (pc.type === 'apply-paste') { this.applyParsedPasteToDraft(true); return; }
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
      this.busy = true;
      this.writing = true;
      this.render();
      try { await this.apiFetch('/api/league-admin/logout', { method: 'POST', body: '{}' }); } catch (_) {}
      this.busy = false;
      this.writing = false;
      this.session = null;
      saveStoredSession(this.leagueId, null);
      this.resetTransientState();
      this.viewMode = 'editor';
      this.inputMode = 'visual';
      this.loadSelectedGwFromApp();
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
      this.clearPasteState();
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
      const maxNum = gws.reduce((mx, g) => Math.max(mx, Number(g.gw || parseGwNumFromKey(g.name, 0)) || 0), 0);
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
      const alreadyExists = this.getAvailableGwsForGame().some(g => g.name === key);
      this.newGwPickerOpen = false;
      this.clearPasteState();
      if (alreadyExists) {
        this.loadSelectedGwFromApp(key, false);
        this.isDirty = false;
        this.feedback = {
          type: 'ok',
          msg: this.t(`${key} มีข้อมูลอยู่แล้ว — เปิดขึ้นมาแก้ไขให้แล้ว`, `${key} already exists — opened for editing`),
        };
      } else {
        this.loadSelectedGwFromApp(key, true);
        this.isDirty = true;
      }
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
      const inp = document.querySelector(`input[data-guest-input="${mi}-${sideIdx}"]`);
      this.addGuestFromInput(mi, sideIdx, inp && inp.value);
      return;
    }
    if (act === 'clear-paste') {
      this.clearPasteState();
      this.pendingConfirm = null;
      this.feedback = null;
      this.render();
      return;
    }
    if (act === 'select-paste-gw') {
      const idx = Number(btn.dataset.gwIdx);
      if (Number.isInteger(idx) && this.pasteParseResult && this.pasteParseResult.gameweeks && this.pasteParseResult.gameweeks[idx]) {
        this.pasteSelectedGwIdx = idx;
        this.pendingConfirm = null;
        this.render();
      }
      return;
    }
    if (act === 'parse-paste') { this.runPasteParse(); return; }
    if (act === 'apply-paste') { this.applyParsedPasteToDraft(false); return; }
    if (act === 'fix-typo') {
      const rawTok = btn.dataset.raw;
      const sug = btn.dataset.sug;
      const ta = document.getElementById('mg-paste-textarea');
      if (ta && typeof ta.value === 'string') {
        this.pasteText = ta.value;
      }
      if (rawTok && sug && this.pasteText) {
        const escaped = rawTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nextText = stripInvisibleChars(this.pasteText).replace(new RegExp(`(^|\\s|,)${escaped}(?=\\s|,|$|[x*×✕✖]\\d|✅)`, 'gi'), `$1${sug}`);
        this.pasteText = nextText;
        if (ta) ta.value = nextText;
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

  /** No typing or switching while a request runs: the next render would throw it away. */
  lockWhileBusy(root) {
    root.setAttribute('aria-busy', this.busy ? 'true' : 'false');
    if (!this.busy) return;
    root.querySelectorAll('input, select, textarea, button').forEach((el) => {
      if (el.dataset.act !== 'close' || this.writing) el.disabled = true;
    });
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
      this.lockWhileBusy(root);
      if (opts.focusInitial) {
        const firstInput = root.querySelector('#mg-login-username, button[data-act="close"]');
        if (firstInput && typeof firstInput.focus === 'function') {
          try { firstInput.focus(); } catch (_) {}
        }
      }
      return;
    }
    root.innerHTML = this.renderStudioModal(leagueName);
    this.lockWhileBusy(root);
    if (opts.focusInitial) {
      const closeBtn = root.querySelector('button[data-act="close"]');
      if (closeBtn && typeof closeBtn.focus === 'function') {
        try { closeBtn.focus(); } catch (_) {}
      }
    }
    const nextBody = root.querySelector('#mg-studio-body');
    if (nextBody && savedScroll > 0) {
      nextBody.scrollTop = savedScroll;
    }
    if (opts.scrollToPasteResult && nextBody) {
      const actionsEl = nextBody.querySelector('#mg-paste-actions');
      const resultEl = nextBody.querySelector('#mg-paste-result');
      if (resultEl) {
        const bRect = nextBody.getBoundingClientRect();
        const rRect = resultEl.getBoundingClientRect();
        const aRect = actionsEl ? actionsEl.getBoundingClientRect() : rRect;
        if (rRect.bottom > bRect.bottom - 8 || rRect.top < bRect.top) {
          const maxScrollForActions = nextBody.scrollTop + (aRect.top - bRect.top) - 10;
          const neededForResult = nextBody.scrollTop + (rRect.bottom - bRect.bottom) + 16;
          nextBody.scrollTop = Math.max(0, Math.min(maxScrollForActions, neededForResult));
        }
      }
    }
    if (opts.flashPasteResult && nextBody) {
      const card = nextBody.querySelector('#mg-paste-result > div');
      if (card) {
        card.classList.add('ring-2', 'ring-emerald-500/70');
        if (this._pasteFlashTimer) clearTimeout(this._pasteFlashTimer);
        this._pasteFlashTimer = setTimeout(() => {
          card.classList.remove('ring-2', 'ring-emerald-500/70');
          this._pasteFlashTimer = null;
        }, 650);
      }
    }
  }

  renderLoginModal(leagueName) {
    const badge = this.getLeagueBadgeInfo();
    return `
      <div class="w-full max-w-md bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden">
        <div class="flex items-center justify-between px-5 py-4 border-b border-slate-200/80 dark:border-slate-800">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="px-2 py-0.5 rounded-md text-[11px] font-mono font-bold border ${badge.cls}">${esc(badge.tag)} ${esc(badge.code)}</span>
              <span class="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 font-display">${this.t('เข้าสู่ระบบแอดมินประจำลีก', 'League Admin Access')}</span>
            </div>
            <h3 id="mg-modal-title" class="text-base font-bold text-slate-900 dark:text-white font-display mt-1 truncate">${esc(leagueName)} (${esc(this.leagueId)})</h3>
          </div>
          <button type="button" data-act="close" aria-label="Close" class="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center cursor-pointer shrink-0">✕</button>
        </div>

        <form id="mg-login-form" class="p-5 space-y-4">
          ${!this.apiEnabled ? `
            <div class="p-3 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300">
              ${this.t('กำลังเปิดในโหมดเครื่อง Local — กรุณาเปิดด้วย ?api=local เพื่อเชื่อมต่อ Local Staging Worker', 'Local mode detected — open with ?api=local to test against Local Staging Worker')}
            </div>
          ` : ''}
          ${this.feedback ? `
            <div class="p-3 rounded-xl border text-xs font-medium ${this.feedback.type === 'err' ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300' : this.feedback.type === 'warn' ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'}">
              ${esc(this.feedback.msg)}
            </div>
          ` : ''}

          <div class="space-y-1.5">
            <label for="mg-login-username" class="block text-xs font-semibold text-slate-700 dark:text-slate-300">Username</label>
            <input id="mg-login-username" type="text" name="username" required autocomplete="username" placeholder="username"
              class="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          </div>

          <div class="space-y-1.5">
            <label for="mg-login-password" class="block text-xs font-semibold text-slate-700 dark:text-slate-300">Password</label>
            <div class="flex gap-2">
              <input id="mg-login-password" type="${this.showPassword ? 'text' : 'password'}" name="password" required autocomplete="current-password" placeholder="password"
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
    const badge = this.getLeagueBadgeInfo();
    const gws = this.getAvailableGwsForGame();
    const gwOptions = new Set(gws.map(g => g.name));
    if (this.selectedGwKey) gwOptions.add(this.selectedGwKey);
    const sortedGwKeys = Array.from(gwOptions).sort((a, b) => parseGwNumFromKey(b, 0) - parseGwNumFromKey(a, 0));
    const preview = this.viewMode === 'editor' ? this.computeLivePreview() : null;
    const matchCount = (this.draft && Array.isArray(this.draft.matches)) ? this.draft.matches.length : 0;

    return `
      <div class="w-full max-w-4xl max-h-[94dvh] sm:max-h-[90vh] bg-white dark:bg-slate-900 rounded-t-2xl sm:rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col overflow-hidden">
        <!-- Sticky Top Header -->
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50/90 dark:bg-slate-900 shrink-0">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="px-2 py-0.5 rounded-md text-[11px] font-mono font-bold border ${badge.cls}">${esc(badge.tag)} ${esc(badge.code)}</span>
              <h3 id="mg-modal-title" class="text-sm sm:text-base font-bold text-slate-900 dark:text-white font-display truncate">${esc(leagueName)}</h3>
              <span class="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border border-emerald-500/30">
                ${esc(this.session.display_name || this.session.username)} (@${esc(this.session.username)})
              </span>
              ${this.isDirty ? `
                <span class="px-2 py-0.5 rounded-md text-[11px] font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35">
                  ● ${this.t('ยังไม่บันทึก', 'Unsaved')}
                </span>
              ` : ''}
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
              <input id="mg-new-gw-num" type="number" min="1" max="38" value="${Number(this.newGwNumInput) || this.getDefaultGwNum()}" class="w-20 min-h-[36px] px-2.5 py-1 rounded-lg border border-emerald-500/40 bg-white dark:bg-slate-900 text-xs font-mono font-bold text-slate-900 dark:text-white" />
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
            <div id="mg-pending-confirm-banner" class="p-3.5 rounded-xl border border-amber-500/50 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2">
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
                          : (this.pendingConfirm.type === 'apply-paste'
                            ? `<div class="space-y-1"><div>${this.t(`คำเตือนก่อนนำเข้า ${esc(this.pendingConfirm.gwKey)}:`, `Confirm import into ${esc(this.pendingConfirm.gwKey)}:`)}</div>${(this.pendingConfirm.reasons || []).map(r => `<div class="font-medium">• ${esc(r)}</div>`).join('')}</div>`
                            : this.t('มีการแก้ไขที่ยังไม่ได้บันทึก ยืนยันปิดหน้าต่าง?', 'You have unsaved changes. Close anyway?'))))))}
              </div>
              <div class="flex items-center gap-2">
                <button type="button" data-act="confirm-yes" class="min-h-[36px] px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer">${this.t('ยืนยัน', 'Confirm')}</button>
                <button type="button" data-act="confirm-no" class="min-h-[36px] px-3 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium cursor-pointer">${this.t('ยกเลิก', 'Cancel')}</button>
              </div>
            </div>
          ` : ''}
          ${this.feedback ? `
            <div class="p-3 rounded-xl border text-xs font-medium ${this.feedback.type === 'err' ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300' : this.feedback.type === 'warn' ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'}">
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
              : (this.busy && !this.draft ? `
                  <div class="py-12 text-center text-xs text-slate-500 dark:text-slate-400">${this.t('กำลังโหลดข้อมูลล่าสุดของลีก...', 'Loading latest league data...')}</div>
                ` : (this.sessionVerifyError && !this.draft ? `
                  <div class="py-8 text-center space-y-3">
                    <div class="text-xs text-rose-700 dark:text-rose-300 font-medium">${this.t('ไม่สามารถโหลดข้อมูลล่าสุดจากเซิร์ฟเวอร์ได้', 'Could not load latest data from server')}</div>
                    <button type="button" data-act="reload-latest" class="min-h-[40px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-emerald-600 text-white text-xs font-bold cursor-pointer">${this.t('ลองเชื่อมต่อใหม่', 'Retry Connection')}</button>
                  </div>
                ` : this.renderEditorView())))}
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
                <span class="font-bold text-slate-800 dark:text-slate-200">${esc(this.draft.gw_key)} (${matchCount} ${this.t('คู่', 'matches')})</span>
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
                <button type="button" data-act="save-draft" ${this.busy || matchCount === 0 ? 'disabled' : ''} class="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed">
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
    const gws = (res && Array.isArray(res.gameweeks)) ? res.gameweeks : [];
    const selIdx = Math.max(0, Math.min(Math.max(0, gws.length - 1), Number(this.pasteSelectedGwIdx) || 0));
    const selGw = gws.length > 0 ? gws[selIdx] : null;
    const meta = this.pasteMeta || {};
    const isParsedFresh = Boolean(!this.pasteStale && selGw);
    const parseSeq = Number(this.pasteParseSeq) || 0;
    const issues = (res && res.issues) || [];
    const warningCount = issues.length + ((res && res.warnings) || []).length;
    const hasWarnings = warningCount > 0;

    return `
      <div class="space-y-3">
        <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300">
          ${this.t(
            'วางข้อความสรุปทายผลจากกลุ่ม LINE ด้านล่าง แล้วกด "แปลงข้อความ" เพื่อตรวจสอบชื่อสะกดผิดและพรีวิวก่อนบันทึกจริง (รองรับทั้งใส่ ✅ เอง และไม่ใส่ ✅ เพื่อให้ระบบคิดผลอัตโนมัติจากผลบอลจริง)',
            'Paste LINE prediction text below, then click "Parse & Check" to review typo warnings and live payouts before saving.'
          )}
        </div>

        <textarea id="mg-paste-textarea" rows="6" placeholder="${esc(example)}"
          class="w-full p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-base sm:text-xs min-h-[132px] sm:min-h-[184px] max-h-[36vh] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500">${esc(this.pasteText)}</textarea>

        <div id="mg-paste-actions" class="flex flex-wrap items-center gap-2">
          <button type="button" data-act="parse-paste" data-parse-seq="${parseSeq}" class="${isParsedFresh ? 'min-h-[42px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 dark:bg-emerald-700 dark:hover:bg-emerald-600 text-white text-xs font-bold cursor-pointer touch-manipulation active:scale-[0.98] transition-all' : 'min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer touch-manipulation active:scale-[0.98] transition-all'}">
            ${isParsedFresh ? this.t('✓ แปลงแล้ว • ตรวจซ้ำ', '✓ Parsed • Re-check') : this.t('แปลงข้อความ & ตรวจความถูกต้อง', 'Parse & Validate')}
          </button>
          <button type="button" data-act="clear-paste" ${!this.pasteText ? 'disabled' : ''} class="min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold cursor-pointer touch-manipulation active:scale-[0.98] transition-all disabled:opacity-40 disabled:cursor-not-allowed">
            ${this.t('ล้างข้อความ', 'Clear')}
          </button>
          ${isParsedFresh ? `
            <button type="button" data-act="apply-paste" class="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-bold cursor-pointer touch-manipulation active:scale-[0.98] transition-all shadow-xs">
              ${this.t(`นำเข้า ${esc(selGw.gw_key)} (${selGw.matches.length} คู่) →`, `Import ${esc(selGw.gw_key)} (${selGw.matches.length} matches) →`)}
            </button>
          ` : ''}
        </div>

        <div id="mg-paste-result">
          ${this.pasteError ? `
            <div class="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-xs text-rose-700 dark:text-rose-300 font-medium">
              ${esc(this.pasteError)}
            </div>
          ` : (this.pasteStale ? `
            <div class="p-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300 font-medium">
              ${this.t('ข้อความถูกแก้ไขแล้ว — กรุณากด "แปลงข้อความ & ตรวจความถูกต้อง" ใหม่อีกครั้งก่อนนำเข้า', 'Text edited — please click "Parse & Validate" again before importing')}
            </div>
          ` : (res ? `
            <div data-parse-seq="${parseSeq}" class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 space-y-2.5 transition-shadow">
              ${meta.formatMismatch ? `
                <div class="p-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-xs font-bold text-rose-700 dark:text-rose-300">
                  ${meta.formatMismatch === 'bramann'
                    ? this.t('⚠ รูปแบบข้อความนี้ดูเหมือนของลีก Bramann (5349) แต่คุณกำลังเปิดหน้าต่างของ Shi\'62 (187827) อยู่', '⚠ Text format looks like Bramann (5349), but you are editing Shi\'62 (187827)')
                    : this.t('⚠ รูปแบบข้อความนี้ดูเหมือนของลีก Shi\'62 (187827) แต่คุณกำลังเปิดหน้าต่างของ Bramann (5349) อยู่', '⚠ Text format looks like Shi\'62 (187827), but you are editing Bramann (5349)')}
                </div>
              ` : ''}

              ${gws.length > 1 ? `
                <div class="p-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 space-y-1.5">
                  <div class="text-xs font-bold text-amber-900 dark:text-amber-200">
                    ${this.t(`พบหลายสัปดาห์ในข้อความ (${gws.length} สัปดาห์) — เลือกสัปดาห์ที่ต้องการนำเข้า:`, `Multiple Gameweeks detected (${gws.length}) — select which one to import:`)}
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    ${gws.map((g, gi) => `
                      <button type="button" data-act="select-paste-gw" data-gw-idx="${gi}" class="min-h-[32px] px-2.5 py-1 rounded-lg border text-xs font-bold cursor-pointer ${gi === selIdx ? 'bg-slate-900 text-white dark:bg-emerald-600 border-transparent' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 border-slate-300 dark:border-slate-700'}">
                        ${esc(g.gw_key)} (${g.matches.length})
                      </button>
                    `).join('')}
                  </div>
                </div>
              ` : ''}

              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="px-2 py-0.5 rounded-md text-[11px] font-bold border ${!selGw ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/35' : (hasWarnings ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/35' : 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/35')}">
                    ${!selGw ? this.t('✕ ไม่พบคู่แข่ง', '✕ No matches') : (hasWarnings ? this.t(`⚠ พบคำเตือน ${warningCount} จุด`, `⚠ ${warningCount} warning(s)`) : this.t('✓ ตรวจแล้ว', '✓ Validated'))}
                  </span>
                  <div class="text-xs font-bold text-slate-900 dark:text-white">
                    ${selGw
                      ? this.t(`ตรวจพบ ${esc(selGw.gw_key)} จำนวน ${selGw.matches.length} คู่`, `Detected ${esc(selGw.gw_key)}: ${selGw.matches.length} matches`)
                      : this.t('ไม่พบรูปแบบคู่แข่งขัน (ต้องมี vs หรือ v คั่นชื่อทีม)', 'No valid match lines found')}
                  </div>
                </div>
                ${selGw && !meta.hasExplicitGwHeader ? `
                  <span class="px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35">
                    ${this.t(`ไม่พบหัวข้อ GWxx (จะลง ${esc(selGw.gw_key)})`, `No GW header (targets ${esc(selGw.gw_key)})`)}
                  </span>
                ` : ''}
              </div>

              ${selGw && selGw.matches.length > 0 ? `
                <div class="max-h-48 overflow-y-auto space-y-1.5 pr-0.5">
                  ${selGw.matches.map((pm, pmi) => {
                    const summaryTxt = this.gameType === 'shi62_special'
                      ? (pm.options || []).map(o => `${o.label === 'draw' ? 'D' : o.label}:${(o.names || []).length}`).join(' · ')
                      : `${pm.side1_code || pm.side1_label} (${(pm.side1_bets || []).reduce((s, b) => s + (Number(b.legs) || 1), 0)}) vs ${pm.side2_code || pm.side2_label} (${(pm.side2_bets || []).reduce((s, b) => s + (Number(b.legs) || 1), 0)})`;
                    return `
                      <div class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 text-[11px]">
                        <span class="font-bold text-slate-800 dark:text-slate-200">#${pmi + 1} ${esc(pm.title)}</span>
                        <span class="font-mono text-slate-600 dark:text-slate-400">${esc(summaryTxt)}</span>
                      </div>
                    `;
                  }).join('')}
                </div>
              ` : ''}

              ${issues.length > 0 ? `
                <div data-paste-issues="1" class="space-y-1.5">
                  <div class="text-[11px] font-bold text-rose-700 dark:text-rose-300">${this.t('จุดที่อาจทำให้คิดเงินผิด (แก้ข้อความ หรือกดยืนยันตอนนำเข้า):', 'May settle money the wrong way (fix the text, or confirm when importing):')}</div>
                  ${issues.map(x => `
                    <div class="px-2.5 py-1.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-800 dark:text-rose-200 break-words">
                      ${x.gw_key ? `<strong>${esc(x.gw_key)}</strong> · ` : ''}${esc(this.t(`บรรทัด ${x.line}: ${x.message_th}`, `Line ${x.line}: ${x.message_en}`))}
                    </div>
                  `).join('')}
                </div>
              ` : ''}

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
          ` : ''))}
        </div>
      </div>
    `;
  }

  /** Scores and dates known to this page for the league being edited. */
  currentFixturesIndex() {
    const pub = (this.app && this.app._minigamePublicPayloads && this.app._minigamePublicPayloads[this.leagueId]) || {};
    return buildFixturesIndex(this.app && this.app._fixturesResultsJson, pub.fixtures_live || null);
  }

  /** Why "Auto" will never settle this match, or '' when it will. */
  manualResultReason(m, fixturesIndex = this.currentFixturesIndex()) {
    if (!m || (m.result_mode || 'auto') !== 'auto') return '';
    const split = [m.side1_handicap, m.side2_handicap].map(h => String(h || '').trim()).find(h => parseNumericHandicap(h) === null);
    if (split) {
      return this.t(
        `ระบบตัดสินราคา ${split} ให้ไม่ได้ ผลจะค้างที่ "รอผลแข่ง" หลังแข่งจบให้เลือกผลเองที่ช่องผลการแข่ง`,
        `Auto cannot settle a ${split} handicap, so this match stays Pending. After the game, choose the result yourself.`
      );
    }
    if (this.gameType === 'shi62_special' && m.tournament && m.tournament !== 'EPL') {
      return this.t(
        `ระบบดึงผล ${m.tournament} ให้ไม่ได้ หลังแข่งจบให้เลือกผลเองที่ช่องผลการแข่ง`,
        `${m.tournament} results are not loaded automatically. After the game, choose the result yourself.`
      );
    }
    const gwNum = Number(this.draft && this.draft.gw_num);
    const fx = gwNum >= AUTO_SETTLE_MIN_GW ? resolveFixtureForMatch(fixturesIndex, gwNum, m.side1_code || m.side1_label, m.side2_code || m.side2_label) : null;
    if (fx && fx.postponed) {
      return this.t(
        `FPL ย้ายคู่นี้ออกจาก GW${gwNum} แล้ว ระบบถือว่าเลื่อนแข่งและไม่คิดเงิน ถ้าต้องการคิดเงินจากผลวันแข่งใหม่ ให้เลือกผลเองที่ช่องผลการแข่ง`,
        `FPL moved this match out of GW${gwNum}. It counts as postponed and no money is settled. To use the result of the new date, choose the result yourself.`
      );
    }
    return '';
  }

  renderPredictionVisualCards() {
    const roster = getRosterForGame(this.gameType, this.getLeagueTeams());
    const isShi62 = this.gameType === 'shi62_special';
    const matches = this.draft.matches || [];

    if (matches.length === 0) {
      return `<div class="py-8 text-center text-xs text-slate-500">${this.t('ยังไม่มีคู่แข่งขัน กด "+ เพิ่มคู่เอง" หรือ "ดึงโปรแกรมพรีเมียร์ลีก" ด้านบน', 'No matches yet. Click "+ Add Match" or "Load EPL Fixtures" above.')}</div>`;
    }

    const fixturesIndex = this.currentFixturesIndex();
    return matches.map((m, mi) => {
      const manualReason = this.manualResultReason(m, fixturesIndex);
      const s1Code = String(m.side1_code || m.side1_label || 'ARS').toUpperCase();
      const s2Code = String(m.side2_code || m.side2_label || 'CHE').toUpperCase();
      const clubChoices = Array.from(new Set([...CLUB_OPTIONS, s1Code, s2Code].filter(Boolean)));
      const hasDrawOpt = isShi62 && (m.options || []).some(o => o.label === 'draw');

      let duplicateNames = [];
      let oneSidedHint = false;
      if (!isShi62) {
        const s1Map = new Map((m.side1_bets || []).map(b => [String(b.name).toLowerCase(), b.name]));
        const s2List = m.side2_bets || [];
        duplicateNames = s2List
          .filter(b => s1Map.has(String(b.name).toLowerCase()))
          .map(b => b.name);
        const s1Has = (m.side1_bets || []).length > 0;
        const s2Has = s2List.length > 0;
        oneSidedHint = (s1Has !== s2Has);
      } else {
        const activeOpts = (m.options || []).filter(o => (o.names || []).length > 0).length;
        oneSidedHint = (activeOpts === 1);
      }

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
              ${duplicateNames.length > 0 ? `
                <span data-dup-warning="1" class="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35 text-[11px] font-bold">
                  ${this.t(`พบชื่อซ้ำทั้ง 2 ฝั่ง: ${esc(duplicateNames.join(', '))}`, `Duplicate on both sides: ${esc(duplicateNames.join(', '))}`)}
                </span>
              ` : ''}
              ${oneSidedHint ? `
                <span class="px-2 py-0.5 rounded-md bg-slate-200/80 dark:bg-slate-700/80 text-slate-700 dark:text-slate-300 text-[11px] font-medium">
                  ${this.t('มีคนทายเพียงฝั่งเดียว (ผลจะเป็นยก/เสมอ)', 'Only 1 side picked (Push/Void)')}
                </span>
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

          <div data-manual-result="${mi}" role="status" class="p-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs font-medium text-amber-800 dark:text-amber-300 ${manualReason ? '' : 'hidden'}">${esc(manualReason)}</div>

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

          const s1Map = new Map((m.side1_bets || []).map(b => [String(b.name).toLowerCase(), b.name]));
          const duplicateNames = (m.side2_bets || [])
            .filter(b => s1Map.has(String(b.name).toLowerCase()))
            .map(b => b.name);

          return `
            <div class="p-3.5 sm:p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/35 space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200/70 dark:border-slate-700/70">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="px-2 py-0.5 rounded-md bg-slate-900 text-white dark:bg-slate-700 text-xs font-mono font-bold">CHALLENGE #${mi + 1}</span>
                  ${duplicateNames.length > 0 ? `
                    <span data-dup-warning="1" class="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35 text-[11px] font-bold">
                      ${this.t(`พบชื่อซ้ำทั้ง 2 ฝั่ง: ${esc(duplicateNames.join(', '))}`, `Duplicate on both sides: ${esc(duplicateNames.join(', '))}`)}
                    </span>
                  ` : ''}
                </div>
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
