/**
 * KifuDrill — Main Application Controller
 * Orchestrates:
 *   - Interactive Weiqi tactical drill loop with full legal Go rules & Kaya Goban rendering
 *   - FSRS-4.5 spaced-repetition queue, live interval previews, and telemetry
 *   - Batch drag-and-drop SGF / KataGo / LizzieYzy / KaTrain blunder & tsumego importer
 *   - Deck manager, 90-day SVG review heatmap, JSON export/import, bilingual UI
 */

import { GoBoard, BLACK, WHITE, xyToGtp } from './go-engine.js';
import {
  importSgfSmart,
  extractSgfFromClipboardText,
  parseClipboardSgf,
  DEFAULT_LIZZIEYZY_ENDPOINT,
  validateLizzieYzyEndpoint,
  fetchLizzieYzySgf,
  SAMPLE_KATAGO_SGF,
} from './sgf-katago.js';
import {
  RATING,
  CARD_STATE,
  createInitialCard,
  previewRatings,
  scheduleCard,
  formatInterval,
  isCardDue,
  computeRetrievability,
  computeDeckStats,
} from './fsrs.js';
import { createBuiltinDrills, DRILL_CATEGORIES, inferCategoryGroup } from './builtin-puzzles.js';
import {
  YOSE_EXERCISES,
  computeYoseMetrics,
  rankYoseOptions,
  yoseTypeLabel,
  formatSignedPts,
  renderMiniYoseSvg,
} from './yose-trainer.js';
import { StoneAudio } from './audio.js';
import { GobanRenderer } from './board-renderer.js';
import { I18N } from './i18n.js';

const STORAGE_DECK = 'kifudrill_deck_v1';
const STORAGE_LOG = 'kifudrill_log_v1';
const STORAGE_PREFS = 'kifudrill_prefs_v1';
const STORAGE_YOSE = 'kifudrill_yose_v1';

const state = {
  lang: 'zh',
  view: 'drill', // 'drill' | 'yose' | 'import' | 'deck'
  drills: [],
  reviewLog: [], // [{ ts, drillId, rating }]
  practiceMode: false, // true when drilling non-due cards freely
  currentDrillId: null,
  drillCategory: 'all',
  deckFilter: 'all',
  deckCategory: 'all',
  lizzieEndpoint: DEFAULT_LIZZIEYZY_ENDPOINT,

  // Active drill runtime state
  board: null,
  zoomMode: 'local', // 'local' | 'full'
  status: 'playing', // 'playing' | 'blunder' | 'wrong' | 'solved' | 'revealed'
  hintLevel: 0, // 0, 1, 2
  pvActive: false,
  pvStep: 0, // number of PV moves currently shown on board
  pvTimer: null,

  // Import staging state
  stagedDrills: [],
  stagedSelected: new Set(),

  // Yose Value Lab state
  yoseIndex: 0,
  yoseAnswers: {}, // { [id]: { chosenId, isCorrect, firstCorrect } }
};

const audio = new StoneAudio();
let renderer = null;
let toastTimer = null;

// ============================================================================
// Persistence Helpers
// ============================================================================
function loadState() {
  try {
    const rawPrefs = localStorage.getItem(STORAGE_PREFS);
    if (rawPrefs) {
      const prefs = JSON.parse(rawPrefs);
      if (prefs.lang === 'zh' || prefs.lang === 'en') state.lang = prefs.lang;
      if (typeof prefs.muted === 'boolean') audio.muted = prefs.muted;
      if (typeof prefs.lizzieEndpoint === 'string' && validateLizzieYzyEndpoint(prefs.lizzieEndpoint).ok) {
        state.lizzieEndpoint = prefs.lizzieEndpoint;
      }
    }
  } catch (_) {}

  const builtins = createBuiltinDrills();
  const builtinMap = new Map(builtins.map((b) => [b.id, b]));

  try {
    const rawDeck = localStorage.getItem(STORAGE_DECK);
    if (rawDeck) {
      const parsed = JSON.parse(rawDeck);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Backfill categoryGroup and refresh metadata on existing built-in drills without wiping FSRS progress
        state.drills = parsed.map((d) => {
          const b = builtinMap.get(d.id);
          return {
            ...d,
            categoryGroup: (b && b.categoryGroup) || d.categoryGroup || inferCategoryGroup(d),
          };
        });
        // Merge in any newly added built-in drills (e.g. v1.1 -> v2.0 12 -> 30 upgrade)
        const existingIds = new Set(state.drills.map((d) => d.id));
        for (const b of builtins) {
          if (!existingIds.has(b.id)) {
            state.drills.push(b);
          }
        }
      }
    }
  } catch (_) {}

  if (state.drills.length === 0) {
    state.drills = builtins;
  }

  try {
    const rawLog = localStorage.getItem(STORAGE_LOG);
    if (rawLog) {
      const parsed = JSON.parse(rawLog);
      if (Array.isArray(parsed)) state.reviewLog = parsed;
    }
  } catch (_) {}

  try {
    const rawYose = localStorage.getItem(STORAGE_YOSE);
    if (rawYose) {
      const parsed = JSON.parse(rawYose);
      if (parsed && typeof parsed === 'object') state.yoseAnswers = parsed;
    }
  } catch (_) {}
}

function saveDeck() {
  try {
    localStorage.setItem(STORAGE_DECK, JSON.stringify(state.drills));
  } catch (_) {}
}

function saveLog() {
  try {
    localStorage.setItem(STORAGE_LOG, JSON.stringify(state.reviewLog));
  } catch (_) {}
}

function savePrefs() {
  try {
    localStorage.setItem(
      STORAGE_PREFS,
      JSON.stringify({ lang: state.lang, muted: audio.muted, lizzieEndpoint: state.lizzieEndpoint })
    );
  } catch (_) {}
}

function saveYose() {
  try {
    localStorage.setItem(STORAGE_YOSE, JSON.stringify(state.yoseAnswers));
  } catch (_) {}
}

// ============================================================================
// Helpers & Formatting
// ============================================================================
function t() {
  return I18N[state.lang] || I18N.zh;
}

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('visible'), 2800);
}

function matchesCategory(drill, cat = 'all') {
  if (!cat || cat === 'all') return true;
  return inferCategoryGroup(drill) === cat;
}

function getDueDrills(now = Date.now(), cat = 'all') {
  return state.drills
    .filter((d) => matchesCategory(d, cat) && isCardDue(d.fsrs, now))
    .sort((a, b) => (a.fsrs?.due || 0) - (b.fsrs?.due || 0));
}

function updateDrillCategoryCounts() {
  for (const cat of DRILL_CATEGORIES) {
    const el = document.getElementById(`dcat-${cat.id}`);
    if (!el) continue;
    const count = state.drills.filter((d) => matchesCategory(d, cat.id)).length;
    el.textContent = String(count);
  }
}

function getCurrentDrill() {
  return state.drills.find((d) => d.id === state.currentDrillId) || null;
}

function drillTitle(d) {
  return state.lang === 'en' ? d.titleEn || d.title : d.title;
}

function drillCategory(d) {
  return state.lang === 'en' ? d.categoryEn || d.category : d.category;
}

function drillExplanation(d) {
  return state.lang === 'en' ? d.explanationEn || d.explanation : d.explanation;
}

function formatDueRelative(dueTs, now = Date.now()) {
  const diff = dueTs - now;
  if (diff <= 60_000) return t().dueNow;
  return formatInterval(diff, state.lang);
}

function buildInitialBoardForDrill(drill) {
  return GoBoard.fromPosition({
    size: drill.boardSize,
    setupBlack: drill.setupBlack,
    setupWhite: drill.setupWhite,
    toPlay: drill.toPlay,
    lastMove: drill.lastMove,
    koPoint: drill.koPoint || null,
  });
}

// ============================================================================
// Active Drill Loading & Board Rendering
// ============================================================================
function selectNextDrill(preferredId = null) {
  if (state.pvTimer) {
    clearTimeout(state.pvTimer);
    state.pvTimer = null;
  }

  let target = null;
  if (preferredId) {
    target = state.drills.find((d) => d.id === preferredId) || null;
  }

  if (!target) {
    const catDrills = state.drills.filter((d) => matchesCategory(d, state.drillCategory));
    const due = getDueDrills(Date.now(), state.drillCategory);
    if (due.length > 0) {
      target = due[0];
      state.practiceMode = false;
    } else if (state.practiceMode && catDrills.length > 0) {
      const idx = catDrills.findIndex((d) => d.id === state.currentDrillId);
      target = catDrills[(idx + 1) % catDrills.length];
    }
  }

  if (!target) {
    state.currentDrillId = null;
    renderDrillView();
    return;
  }

  state.currentDrillId = target.id;
  state.board = buildInitialBoardForDrill(target);
  state.zoomMode = target.defaultZoom === 'local' && target.boardSize > 9 ? 'local' : 'full';
  state.status = 'playing';
  state.hintLevel = 0;
  state.pvActive = false;
  state.pvStep = 0;

  renderDrillView();
}

function resetCurrentDrill() {
  const drill = getCurrentDrill();
  if (!drill) return;
  if (state.pvTimer) {
    clearTimeout(state.pvTimer);
    state.pvTimer = null;
  }
  state.board = buildInitialBoardForDrill(drill);
  state.status = 'playing';
  state.pvActive = false;
  state.pvStep = 0;
  renderDrillView();
}

function applyPvStep(stepCount) {
  const drill = getCurrentDrill();
  if (!drill || !drill.pv || drill.pv.length === 0) return;

  const clamped = Math.max(0, Math.min(drill.pv.length, stepCount));
  const b = buildInitialBoardForDrill(drill);
  const pvNumbers = [];
  for (let i = 0; i < clamped; i++) {
    const mv = drill.pv[i];
    const res = b.play(mv.x, mv.y, mv.color);
    if (!res.ok) break;
    pvNumbers.push({ x: mv.x, y: mv.y, num: i + 1, color: mv.color });
  }

  state.board = b;
  state.pvActive = clamped > 0;
  state.pvStep = clamped;
  renderBoardOnly(pvNumbers);
  renderPvControls();
}

function renderBoardOnly(pvNumbersOverride = null) {
  const drill = getCurrentDrill();
  if (!drill || !state.board || !renderer) return;

  let pvNumbers = pvNumbersOverride;
  if (pvNumbers === null && state.pvActive && state.pvStep > 0) {
    pvNumbers = [];
    for (let i = 0; i < Math.min(state.pvStep, drill.pv.length); i++) {
      const mv = drill.pv[i];
      pvNumbers.push({ x: mv.x, y: mv.y, num: i + 1, color: mv.color });
    }
  }

  const fullVp = { xMin: 0, yMin: 0, xMax: drill.boardSize - 1, yMax: drill.boardSize - 1 };
  const vp = state.zoomMode === 'local' && drill.viewport ? drill.viewport : fullVp;

  const solvedOrRevealed = state.status === 'solved' || state.status === 'revealed';
  const showBlunder =
    drill.blunderMove && (state.status === 'blunder' || solvedOrRevealed);
  const showBest = solvedOrRevealed && (!state.pvActive || state.pvStep === 0);

  renderer.setState({
    board: state.board,
    viewport: vp,
    overlays: {
      hintLevel: state.status === 'playing' ? state.hintLevel : 0,
      bestMove: drill.bestMove,
      showBestMarker: showBest,
      blunderMove: drill.blunderMove,
      showBlunderMarker: Boolean(showBlunder),
      pvNumbers: pvNumbers || [],
      interactive: state.status === 'playing',
    },
  });
}

// ============================================================================
// Board Interaction (Solving the Tactical Blunder)
// ============================================================================
function handleBoardClick(x, y) {
  const drill = getCurrentDrill();
  if (!drill || !state.board || state.status !== 'playing') return;

  const res = state.board.play(x, y, drill.toPlay);
  if (!res.ok) {
    showToast(t().promptIllegalMove(res.reason));
    return;
  }

  audio.playStone(res.captured.length > 0);
  const playedGtp = xyToGtp(x, y, drill.boardSize);

  const isAccepted =
    (drill.bestMove && drill.bestMove.x === x && drill.bestMove.y === y) ||
    (drill.acceptedMoves || []).some((m) => m.x === x && m.y === y);

  if (isAccepted) {
    state.status = 'solved';
    state.hintLevel = 0;
    audio.playSolved();

    // If matches PV[0] and PV has opponent response, animate opponent reply cleanly!
    const matchesPv0 = drill.pv && drill.pv.length >= 2 && drill.pv[0].x === x && drill.pv[0].y === y;
    if (matchesPv0) {
      state.pvActive = true;
      state.pvStep = 1;
      renderDrillView();
      state.pvTimer = setTimeout(() => {
        if (state.currentDrillId !== drill.id || state.status !== 'solved') return;
        const reply = drill.pv[1];
        const r2 = state.board.play(reply.x, reply.y, reply.color);
        if (r2.ok) {
          audio.playStone(r2.captured.length > 0);
          state.pvStep = 2;
          renderBoardOnly();
          renderPvControls();
        }
      }, 280);
    } else {
      state.pvActive = false;
      state.pvStep = 0;
      renderDrillView();
    }
    return;
  }

  // Check if user repeated their exact original game blunder!
  if (drill.blunderMove && drill.blunderMove.x === x && drill.blunderMove.y === y) {
    state.status = 'blunder';
    audio.playBlunder();
    renderDrillView();

    // If curNode's LZ tag recorded the opponent's punishment/refutation move, play it to demonstrate why it fails
    const ref = drill.refutationMove;
    if (ref && state.board.isLegalMove(ref.x, ref.y, ref.color).legal) {
      state.pvTimer = setTimeout(() => {
        if (state.currentDrillId !== drill.id || state.status !== 'blunder') return;
        const rRef = state.board.play(ref.x, ref.y, ref.color);
        if (rRef.ok) {
          audio.playStone(rRef.captured.length > 0);
          renderBoardOnly();
        }
      }, 240);
    }
    return;
  }

  // Other suboptimal move
  state.status = 'wrong';
  state.lastWrongGtp = playedGtp;
  renderDrillView();
}

function triggerHint() {
  const drill = getCurrentDrill();
  if (!drill || state.status !== 'playing') return;
  state.hintLevel = state.hintLevel < 2 ? state.hintLevel + 1 : 2;
  renderDrillView();
}

function revealSolution() {
  const drill = getCurrentDrill();
  if (!drill) return;
  state.status = 'revealed';
  state.hintLevel = 0;
  applyPvStep(Math.min(drill.pv.length, 3));
  renderDrillView();
}

function togglePvReplay() {
  const drill = getCurrentDrill();
  if (!drill || !drill.pv || drill.pv.length === 0) return;

  if (state.status === 'playing' || state.status === 'blunder' || state.status === 'wrong') {
    revealSolution();
    return;
  }
  if (state.pvActive && state.pvStep > 0) {
    applyPvStep(0);
  } else {
    applyPvStep(drill.pv.length);
  }
}

function toggleZoom() {
  const drill = getCurrentDrill();
  if (!drill) return;
  state.zoomMode = state.zoomMode === 'local' ? 'full' : 'local';
  renderBoardOnly();
  updateZoomButton();
}

// ============================================================================
// FSRS-4.5 Rating Submission
// ============================================================================
function submitRating(rating) {
  const drill = getCurrentDrill();
  if (!drill) return;

  const now = Date.now();
  const result = scheduleCard(drill.fsrs || createInitialCard(now), rating, now);
  drill.fsrs = result.card;

  state.reviewLog.push({
    ts: now,
    drillId: drill.id,
    rating,
  });

  saveDeck();
  saveLog();

  const labelMap = {
    [RATING.AGAIN]: t().fsrsAgain,
    [RATING.HARD]: t().fsrsHard,
    [RATING.GOOD]: t().fsrsGood,
    [RATING.EASY]: t().fsrsEasy,
  };
  showToast(
    `${labelMap[rating]} · ${formatInterval(result.intervalMs, state.lang)}`
  );

  updateTopBadge();
  selectNextDrill();
}

// ============================================================================
// UI Rendering: Drill View
// ============================================================================
function updateZoomButton() {
  const btn = document.getElementById('btn-zoom');
  const el = document.getElementById('zoom-label');
  if (!el || !btn) return;
  const drill = getCurrentDrill();
  const canZoom =
    drill &&
    drill.viewport &&
    !(
      drill.viewport.xMin === 0 &&
      drill.viewport.yMin === 0 &&
      drill.viewport.xMax === drill.boardSize - 1 &&
      drill.viewport.yMax === drill.boardSize - 1
    );
  btn.disabled = !canZoom;
  el.textContent = state.zoomMode === 'local' ? t().zoomFull : t().zoomLocal;
}

function renderPvControls() {
  const drill = getCurrentDrill();
  const seqEl = document.getElementById('pv-seq');
  const boxEl = document.getElementById('pv-box');
  if (!drill || !seqEl || !boxEl) return;

  if (!drill.pv || drill.pv.length === 0) {
    boxEl.style.display = 'none';
    return;
  }
  boxEl.style.display = 'flex';
  seqEl.innerHTML = '';

  drill.pv.forEach((mv, idx) => {
    const span = document.createElement('span');
    span.className = `pv-token${state.pvActive && state.pvStep === idx + 1 ? ' active' : ''}`;
    const prefix = mv.color === BLACK ? '●' : '○';
    span.textContent = `${idx + 1}.${prefix}${mv.gtp}`;
    span.addEventListener('click', () => {
      audio.playStone(false);
      applyPvStep(idx + 1);
    });
    seqEl.appendChild(span);
  });
}

function renderEvalCompare(drill) {
  const container = document.getElementById('eval-compare');
  if (!container) return;

  const bm = drill.bestMove;
  const bl = drill.blunderMove;
  if (!bm || !bl) {
    container.style.display = 'none';
    return;
  }

  const hasWr = bm.wrBefore != null && bl.wrAfter != null;
  const hasScore = bm.scoreBefore != null && bl.scoreAfter != null;
  if (!hasWr && !hasScore && !(bl.wrDrop > 0 || bl.scoreDrop > 0)) {
    container.style.display = 'none';
    return;
  }

  container.style.display = 'block';
  const bestWrPct = hasWr ? Math.max(4, Math.min(100, bm.wrBefore)) : 75;
  const blWrPct = hasWr ? Math.max(4, Math.min(100, bl.wrAfter)) : Math.max(8, 75 - (bl.wrDrop || 20));

  const formatScore = (val) => {
    if (val == null) return '';
    return `${val >= 0 ? '+' : ''}${val.toFixed(1)}${t().scoreUnit}`;
  };

  const bestText = [
    hasWr ? `${bm.wrBefore.toFixed(1)}%` : '',
    hasScore ? formatScore(bm.scoreBefore) : '',
  ]
    .filter(Boolean)
    .join(' · ') || t().bestLabel;

  const blText = [
    hasWr ? `${bl.wrAfter.toFixed(1)}%` : bl.wrDrop > 0 ? `-${bl.wrDrop.toFixed(1)}%` : '',
    hasScore ? formatScore(bl.scoreAfter) : bl.scoreDrop > 0 ? `-${bl.scoreDrop.toFixed(1)}${t().scoreUnit}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  container.innerHTML = `
    <div class="eval-compare-title">${t().compareTitle}</div>
    <div class="eval-row">
      <span class="eval-move-tag best">★ ${bm.gtp}</span>
      <div class="eval-bar-track"><div class="eval-bar-fill best" style="width:${bestWrPct}%"></div></div>
      <span class="eval-numbers">${bestText}</span>
    </div>
    <div class="eval-row">
      <span class="eval-move-tag blunder">✕ ${bl.gtp}</span>
      <div class="eval-bar-track"><div class="eval-bar-fill blunder" style="width:${blWrPct}%"></div></div>
      <span class="eval-numbers">${blText}</span>
    </div>
  `;
}

function renderFsrsDock(drill) {
  const now = Date.now();
  const card = drill.fsrs || createInitialCard(now);
  const previews = previewRatings(card, now);

  for (const r of [RATING.AGAIN, RATING.HARD, RATING.GOOD, RATING.EASY]) {
    const el = document.getElementById(`int-${r}`);
    if (el) el.textContent = formatInterval(previews[r].intervalMs, state.lang);
  }

  const sEl = document.getElementById('tele-s');
  const dEl = document.getElementById('tele-d');
  const rEl = document.getElementById('tele-r');
  const repsEl = document.getElementById('tele-reps');

  if (card.reps > 0 && card.stability > 0) {
    const elapsedDays = card.lastReview ? Math.max(0, (now - card.lastReview) / 86_400_000) : 0;
    const ret = computeRetrievability(elapsedDays, card.stability) * 100;
    sEl.textContent = `${card.stability.toFixed(1)}${t().daysUnit}`;
    dEl.textContent = card.difficulty.toFixed(1);
    rEl.textContent = `${ret.toFixed(0)}%`;
  } else {
    sEl.textContent = '—';
    dEl.textContent = '—';
    rEl.textContent = '—';
  }
  repsEl.textContent = String(card.reps || 0);

  const due = getDueDrills(now, state.drillCategory);
  const catPool = state.drills.filter((d) => matchesCategory(d, state.drillCategory));
  const qEl = document.getElementById('queue-progress');
  if (qEl) {
    if (due.length > 0) {
      qEl.textContent = `${t().statDue}: ${due.length}`;
    } else {
      const idx = Math.max(1, catPool.findIndex((d) => d.id === drill.id) + 1);
      qEl.textContent = `${idx} / ${catPool.length || state.drills.length}`;
    }
  }
}

function renderDrillView() {
  const drill = getCurrentDrill();
  const workspace = document.getElementById('drill-workspace');
  const caughtUp = document.getElementById('caught-up-panel');

  if (!drill) {
    workspace.style.display = 'none';
    caughtUp.style.display = 'block';
    return;
  }

  workspace.style.display = 'grid';
  caughtUp.style.display = 'none';

  // Header metadata
  document.getElementById('drill-category').textContent = drillCategory(drill);
  document.getElementById('drill-boardsize').textContent = `${drill.boardSize}×${drill.boardSize}`;
  document.getElementById('drill-move-num').textContent = t().moveLabel(drill.moveNumber || 1);

  const lossPill = document.getElementById('drill-loss-pill');
  if (drill.blunderMove && (drill.blunderMove.scoreDrop > 0 || drill.blunderMove.wrDrop > 0)) {
    const txt =
      drill.blunderMove.scoreDrop > 0
        ? `-${drill.blunderMove.scoreDrop.toFixed(1)}${t().scoreUnit}`
        : `-${drill.blunderMove.wrDrop.toFixed(1)}%`;
    lossPill.textContent = txt;
    lossPill.style.display = 'inline-flex';
  } else {
    lossPill.style.display = 'none';
  }

  const dot = document.getElementById('drill-turn-dot');
  dot.className = `stone-dot ${drill.toPlay === BLACK ? 'black' : 'white'}`;
  document.getElementById('drill-turn-text').textContent =
    drill.toPlay === BLACK ? t().blackToPlay : t().whiteToPlay;

  document.getElementById('drill-title').textContent = drillTitle(drill);

  const infoEl = document.getElementById('drill-game-info');
  if (drill.gameInfo) {
    const parts = [];
    if (drill.gameInfo.pb || drill.gameInfo.pw) {
      parts.push(`${drill.gameInfo.pb || 'Black'} vs ${drill.gameInfo.pw || 'White'}`);
    }
    if (drill.gameInfo.re) parts.push(drill.gameInfo.re);
    if (drill.gameInfo.source) parts.push(drill.gameInfo.source);
    infoEl.textContent = parts.join(' · ');
  } else {
    infoEl.textContent = '';
  }

  // Status banner
  const banner = document.getElementById('status-banner');
  const statusText = document.getElementById('status-text');
  const actionsEl = document.getElementById('banner-actions');
  actionsEl.innerHTML = '';

  banner.className = 'status-banner';

  if (state.status === 'playing') {
    if (state.hintLevel === 1) {
      banner.classList.add('hint');
      statusText.textContent = t().hintZoneText;
    } else if (state.hintLevel >= 2) {
      banner.classList.add('hint');
      statusText.textContent = t().hintExactText(drill.bestMove.gtp);
    } else {
      statusText.textContent = t().promptInitial;
    }
  } else if (state.status === 'blunder') {
    banner.classList.add('blunder');
    statusText.textContent = t().promptBlunderRepeated(
      drill.blunderMove.gtp,
      drill.blunderMove.scoreDrop || 0,
      drill.blunderMove.wrDrop || 0,
      drill.refutationMove ? drill.refutationMove.gtp : ''
    );
    const retryBtn = document.createElement('button');
    retryBtn.className = 'btn btn-primary';
    retryBtn.textContent = t().btnRetry;
    retryBtn.addEventListener('click', resetCurrentDrill);
    actionsEl.appendChild(retryBtn);

    const hintBtn = document.createElement('button');
    hintBtn.className = 'btn';
    hintBtn.textContent = t().btnHint;
    hintBtn.addEventListener('click', () => {
      resetCurrentDrill();
      triggerHint();
    });
    actionsEl.appendChild(hintBtn);
  } else if (state.status === 'wrong') {
    banner.classList.add('wrong');
    statusText.textContent = t().promptWrongMove(state.lastWrongGtp || '');
    const retryBtn = document.createElement('button');
    retryBtn.className = 'btn btn-primary';
    retryBtn.textContent = t().btnRetry;
    retryBtn.addEventListener('click', resetCurrentDrill);
    actionsEl.appendChild(retryBtn);

    const revBtn = document.createElement('button');
    revBtn.className = 'btn';
    revBtn.textContent = t().btnShowAnswer;
    revBtn.addEventListener('click', revealSolution);
    actionsEl.appendChild(revBtn);
  } else if (state.status === 'solved') {
    banner.classList.add('solved');
    statusText.textContent = t().promptSolved(drill.bestMove.gtp);
  } else if (state.status === 'revealed') {
    banner.classList.add('hint');
    statusText.textContent = t().promptRevealed(drill.bestMove.gtp);
  }

  // Analysis panel (visible once solved or revealed)
  const analysisPanel = document.getElementById('analysis-panel');
  if (state.status === 'solved' || state.status === 'revealed') {
    analysisPanel.style.display = 'block';
    renderEvalCompare(drill);
    document.getElementById('explanation-box').textContent = drillExplanation(drill);
    renderPvControls();
  } else {
    analysisPanel.style.display = 'none';
  }

  renderFsrsDock(drill);
  updateZoomButton();
  renderBoardOnly();
}

// ============================================================================
// UI Rendering: Import SGF View
// ============================================================================
function getImportOptions() {
  return {
    minWinrateDrop: parseFloat(document.getElementById('inp-wr-drop').value) || 8.0,
    minScoreDrop: parseFloat(document.getElementById('inp-score-drop').value) || 3.0,
    side: document.getElementById('sel-side').value || 'both',
    mode: document.getElementById('sel-mode').value || 'auto',
  };
}

function parseSgfBatch(items) {
  const opts = getImportOptions();
  const extracted = [];
  for (const item of items) {
    const res = importSgfSmart(item.content, {
      ...opts,
      sourceName: item.name || 'SGF',
    });
    extracted.push(...res.drills);
  }
  state.stagedDrills = extracted;
  state.stagedSelected = new Set(extracted.map((d) => d.id));
  renderImportPreview();

  if (extracted.length === 0) {
    showToast(t().importEmpty);
  } else {
    showToast(t().extractedCount(extracted.length));
  }
}

function handleSgfFiles(fileList) {
  const files = Array.from(fileList || []).filter(
    (f) => f.name.toLowerCase().endsWith('.sgf') || f.type === 'text/plain' || f.type === ''
  );
  if (files.length === 0) return;

  Promise.all(
    files.map(
      (file) =>
        new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve({ name: file.name, content: String(reader.result || '') });
          reader.onerror = () => resolve({ name: file.name, content: '' });
          reader.readAsText(file);
        })
    )
  ).then((items) => {
    switchView('import');
    parseSgfBatch(items);
  });
}

// ============================================================================
// LizzieYzy Localhost Live Fetch (Patch #4: GET /api/current.sgf)
// ============================================================================
function setLizzieFetchStatus(msg, tone = '') {
  const el = document.getElementById('lizzie-fetch-status');
  if (!el) return;
  el.className = `lizzie-fetch-status${msg ? ' visible' : ''}${tone ? ` ${tone}` : ''}`;
  el.textContent = msg || '';
}

async function triggerLizzieYzyFetch() {
  const inp = document.getElementById('inp-lizzie-url');
  const rawUrl = (inp ? inp.value : state.lizzieEndpoint).trim() || DEFAULT_LIZZIEYZY_ENDPOINT;

  const check = validateLizzieYzyEndpoint(rawUrl);
  if (!check.ok) {
    setLizzieFetchStatus(t().lizzieErrInvalidUrl, 'error');
    showToast(t().lizzieErrInvalidUrl);
    return;
  }

  state.lizzieEndpoint = check.url;
  if (inp) inp.value = check.url;
  savePrefs();

  const btn1 = document.getElementById('btn-fetch-lizzie');
  const btn2 = document.getElementById('btn-fetch-lizzie-inline');
  if (btn1) btn1.disabled = true;
  if (btn2) btn2.disabled = true;
  setLizzieFetchStatus(t().lizzieFetching, '');

  try {
    const res = await fetchLizzieYzySgf(check.url);
    if (!res.ok) {
      let msg;
      if (res.errorType === 'invalid_url') msg = t().lizzieErrInvalidUrl;
      else if (res.errorType === 'http_error') msg = t().lizzieErrHttp(res.status, check.url);
      else if (res.errorType === 'invalid_sgf') msg = t().lizzieErrInvalidSgf;
      else msg = t().lizzieErrNetwork(check.url);
      setLizzieFetchStatus(msg, 'error');
      return;
    }

    const pasteArea = document.getElementById('sgf-paste-area');
    if (pasteArea) pasteArea.value = res.sgf;

    const opts = getImportOptions();
    const parsed = importSgfSmart(res.sgf, { ...opts, sourceName: 'LizzieYzy-Live.sgf' });
    state.stagedDrills = parsed.drills;
    state.stagedSelected = new Set(parsed.drills.map((d) => d.id));
    renderImportPreview();

    if (parsed.drills.length === 0) {
      setLizzieFetchStatus(t().lizzieSuccessZero(check.url), '');
      showToast(t().importEmpty);
    } else {
      const okMsg = t().lizzieSuccessStatus(parsed.drills.length, check.url);
      setLizzieFetchStatus(okMsg, 'ok');
      showToast(okMsg);
    }
  } finally {
    if (btn1) btn1.disabled = false;
    if (btn2) btn2.disabled = false;
  }
}

// ============================================================================
// Seamless LizzieYzy Clipboard Paste & Manual Paste Modal
// ============================================================================
function setPasteModalStatus(message, tone = '') {
  const el = document.getElementById('paste-modal-status');
  if (!el) return;
  el.className = `paste-modal-status${message ? ' visible' : ''}${tone ? ` ${tone}` : ''}`;
  el.textContent = message || '';
}

function openPasteModal(noticeMessage = '', tone = '') {
  const modal = document.getElementById('paste-modal');
  const ta = document.getElementById('paste-modal-textarea');
  if (!modal || !ta) return;
  modal.classList.add('visible');
  setPasteModalStatus(noticeMessage, tone);
  setTimeout(() => ta.focus(), 20);
}

function closePasteModal() {
  const modal = document.getElementById('paste-modal');
  if (!modal) return;
  modal.classList.remove('visible');
}

function handleClipboardSgfText(rawText, { autoCommit = false } = {}) {
  const opts = getImportOptions();
  const res = parseClipboardSgf(rawText, {
    ...opts,
    sourceName: 'Clipboard.sgf',
  });
  if (!res.ok) return false;

  const pasteArea = document.getElementById('sgf-paste-area');
  if (pasteArea) pasteArea.value = res.sgf;

  state.stagedDrills = res.drills;
  state.stagedSelected = new Set(res.drills.map((d) => d.id));
  switchView('import');
  renderImportPreview();

  if (res.drills.length === 0) {
    showToast(t().importEmpty);
    return true;
  }

  if (autoCommit) {
    const count = res.drills.length;
    commitStagedImport();
    showToast(t().clipboardDirectImportedToast(count));
    return true;
  }

  showToast(t().clipboardImportedToast(res.drills.length));
  const commitBtn = document.getElementById('btn-commit-import');
  if (commitBtn && !commitBtn.disabled) {
    commitBtn.focus();
  }
  return true;
}

async function triggerClipboardPasteButton() {
  if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
    try {
      const text = await navigator.clipboard.readText();
      if (text && extractSgfFromClipboardText(text).ok) {
        handleClipboardSgfText(text, { autoCommit: false });
        return;
      }
      openPasteModal(t().clipboardEmptyFallback);
      return;
    } catch (_) {
      openPasteModal(t().pasteModalPermissionNote);
      return;
    }
  }
  openPasteModal(t().pasteModalPermissionNote);
}

function isEditableTarget(target) {
  if (!target) return false;
  const tag = (target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.isContentEditable);
}

function renderImportPreview() {
  const header = document.getElementById('extracted-header');
  const list = document.getElementById('import-preview-list');
  const commitBtn = document.getElementById('btn-commit-import');

  header.textContent = t().extractedCount(state.stagedDrills.length);
  commitBtn.textContent = t().btnAddSelected(state.stagedSelected.size);
  commitBtn.disabled = state.stagedSelected.size === 0;

  if (state.stagedDrills.length === 0) {
    list.innerHTML = `<div style="padding:28px 12px;text-align:center;color:var(--ink-muted);font-size:13px;">${t().importEmpty}</div>`;
    return;
  }

  list.innerHTML = '';
  for (const d of state.stagedDrills) {
    const row = document.createElement('label');
    row.className = 'preview-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.stagedSelected.has(d.id);
    cb.addEventListener('change', () => {
      if (cb.checked) state.stagedSelected.add(d.id);
      else state.stagedSelected.delete(d.id);
      commitBtn.textContent = t().btnAddSelected(state.stagedSelected.size);
      commitBtn.disabled = state.stagedSelected.size === 0;
    });

    const body = document.createElement('div');
    body.className = 'preview-item-body';
    const lossStr = d.blunderMove
      ? `${d.blunderMove.wrDrop > 0 ? `WR -${d.blunderMove.wrDrop.toFixed(1)}%` : ''} ${
          d.blunderMove.scoreDrop > 0 ? `-${d.blunderMove.scoreDrop.toFixed(1)}${t().scoreUnit}` : ''
        }`.trim()
      : '';
    body.innerHTML = `
      <div class="preview-item-title">${drillTitle(d)}</div>
      <div class="preview-item-meta">${d.boardSize}×${d.boardSize} · ${drillCategory(d)}${
        lossStr ? ` · ${lossStr}` : ''
      } · PV: ${(d.pv || []).slice(0, 4).map((p) => p.gtp).join('→')}</div>
    `;

    row.appendChild(cb);
    row.appendChild(body);
    list.appendChild(row);
  }
}

function commitStagedImport() {
  const chosen = state.stagedDrills.filter((d) => state.stagedSelected.has(d.id));
  if (chosen.length === 0) return;

  // Prepend new drills so user drills their freshly extracted blunders immediately
  state.drills = [...chosen, ...state.drills];
  saveDeck();
  updateTopBadge();
  showToast(t().importSuccess(chosen.length));

  state.stagedDrills = [];
  state.stagedSelected.clear();
  renderImportPreview();

  switchView('drill');
  selectNextDrill(chosen[0].id);
}

// ============================================================================
// UI Rendering: Deck & Stats View (KPIs + 90-Day SVG Heatmap + Table)
// ============================================================================
function renderHeatmap() {
  const container = document.getElementById('heatmap-container');
  if (!container) return;

  const days = 91; // 13 full weeks
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const countByDay = new Map();
  for (const entry of state.reviewLog) {
    const dt = new Date(entry.ts);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    countByDay.set(key, (countByDay.get(key) || 0) + 1);
  }

  const cell = 13;
  const gap = 3;
  const weeks = 13;
  const width = weeks * (cell + gap) + 10;
  const height = 7 * (cell + gap) + 10;

  let rects = '';
  for (let i = 0; i < days; i++) {
    const d = new Date(today.getTime() - (days - 1 - i) * 86_400_000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const cnt = countByDay.get(key) || 0;
    const col = Math.floor(i / 7);
    const row = i % 7;
    const x = 4 + col * (cell + gap);
    const y = 4 + row * (cell + gap);
    let fill = '#ECE4D4';
    if (cnt >= 8) fill = '#2F7A52';
    else if (cnt >= 4) fill = '#6DB88F';
    else if (cnt >= 1) fill = '#B9DFC8';

    rects += `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.5" fill="${fill}"><title>${key}: ${cnt}</title></rect>`;
  }

  container.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="90-day review heatmap">${rects}</svg>`;
}

function renderDeckView() {
  const now = Date.now();
  const stats = computeDeckStats(state.drills, state.reviewLog, now);

  document.getElementById('kpi-due').textContent = String(stats.dueCount);
  document.getElementById('kpi-retention').textContent =
    stats.totalReviews > 0 ? `${stats.empiricalRetention.toFixed(0)}%` : '—';
  document.getElementById('kpi-stability').textContent =
    stats.reviewedCount > 0 ? `${stats.avgStability.toFixed(1)}${t().daysUnit}` : '—';
  document.getElementById('kpi-loss-saved').textContent =
    `${stats.blunderLossSaved.toFixed(1)}${t().ptsUnit}`;

  renderHeatmap();

  const tbody = document.getElementById('deck-tbody');
  tbody.innerHTML = '';

  const filtered = state.drills.filter((d) => {
    if (!matchesCategory(d, state.deckCategory)) return false;
    if (state.deckFilter === 'due') return isCardDue(d.fsrs, now);
    if (state.deckFilter === 'custom') return d.origin !== 'builtin';
    if (state.deckFilter === 'builtin') return d.origin === 'builtin';
    return true;
  });

  const stateLabels = {
    [CARD_STATE.NEW]: t().stateNew,
    [CARD_STATE.LEARNING]: t().stateLearning,
    [CARD_STATE.REVIEW]: t().stateReview,
    [CARD_STATE.RELEARNING]: t().stateRelearning,
  };

  for (const d of filtered) {
    const tr = document.createElement('tr');
    const c = d.fsrs || createInitialCard(now);
    const st = c.state || CARD_STATE.NEW;
    const lossTxt =
      d.blunderMove && (d.blunderMove.scoreDrop > 0 || d.blunderMove.wrDrop > 0)
        ? `-${(d.blunderMove.scoreDrop || 0).toFixed(1)}${t().scoreUnit} / -${(d.blunderMove.wrDrop || 0).toFixed(0)}%`
        : '—';

    tr.innerHTML = `
      <td>
        <div style="font-weight:600;">${drillTitle(d)}</div>
        <div style="font-size:11.5px;color:var(--ink-muted);">${d.boardSize}×${d.boardSize} · ${d.gameInfo?.source || d.origin}</div>
      </td>
      <td><span class="pill category">${drillCategory(d)}</span></td>
      <td style="font-family:var(--font-mono);font-size:12px;color:var(--vermilion);">${lossTxt}</td>
      <td><span class="state-tag ${st}">${stateLabels[st] || st}</span></td>
      <td style="font-family:var(--font-mono);font-size:12px;">${formatDueRelative(c.due || 0, now)}</td>
      <td></td>
    `;

    const actionTd = tr.lastElementChild;
    const btnWrap = document.createElement('div');
    btnWrap.style.display = 'flex';
    btnWrap.style.gap = '6px';

    const playBtn = document.createElement('button');
    playBtn.className = 'btn';
    playBtn.style.padding = '4px 10px';
    playBtn.style.fontSize = '12px';
    playBtn.textContent = t().actionDrill;
    playBtn.addEventListener('click', () => {
      state.practiceMode = true;
      switchView('drill');
      selectNextDrill(d.id);
    });
    btnWrap.appendChild(playBtn);

    if (d.origin !== 'builtin') {
      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-danger-ghost';
      delBtn.style.padding = '4px 9px';
      delBtn.style.fontSize = '12px';
      delBtn.textContent = t().actionDelete;
      delBtn.addEventListener('click', () => {
        state.drills = state.drills.filter((x) => x.id !== d.id);
        saveDeck();
        updateTopBadge();
        renderDeckView();
      });
      btnWrap.appendChild(delBtn);
    }

    actionTd.appendChild(btnWrap);
    tbody.appendChild(tr);
  }
}

// ============================================================================
// JSON Deck Export / Import & Progress Reset
// ============================================================================
function exportDeckJson() {
  const payload = {
    format: 'kifudrill-deck-v1',
    exportedAt: new Date().toISOString(),
    drills: state.drills,
    reviewLog: state.reviewLog,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kifudrill-deck-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function importDeckJsonFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      const incoming = Array.isArray(parsed.drills) ? parsed.drills : Array.isArray(parsed) ? parsed : null;
      if (!incoming || incoming.length === 0) throw new Error('empty');

      const map = new Map(state.drills.map((d) => [d.id, d]));
      for (const item of incoming) {
        if (item && item.id && item.boardSize && item.bestMove) {
          map.set(item.id, item);
        }
      }
      state.drills = Array.from(map.values());
      if (Array.isArray(parsed.reviewLog)) {
        const logKeys = new Set(state.reviewLog.map((e) => `${e.ts}-${e.drillId}`));
        for (const e of parsed.reviewLog) {
          const k = `${e.ts}-${e.drillId}`;
          if (!logKeys.has(k)) {
            state.reviewLog.push(e);
            logKeys.add(k);
          }
        }
      }
      saveDeck();
      saveLog();
      updateTopBadge();
      renderDeckView();
      showToast(t().jsonImportSuccess(incoming.length));
    } catch (_) {
      showToast(t().jsonImportError);
    }
  };
  reader.readAsText(file);
}

// ============================================================================
// UI Rendering: Yose Value Lab (官子价值与先手/后手计算训练营)
// ============================================================================
function updateYoseBadge() {
  const solvedCount = YOSE_EXERCISES.filter((ex) => state.yoseAnswers[ex.id]?.isCorrect).length;
  const total = YOSE_EXERCISES.length;
  const badge = document.getElementById('yose-badge');
  if (badge) {
    badge.textContent = `${solvedCount}/${total}`;
    badge.classList.toggle('complete', solvedCount === total);
  }
}

function handleYoseAnswer(ex, chosenId) {
  const isPriority = ex.mode === 'priority';
  let isCorrect = false;
  if (isPriority) {
    const ranked = rankYoseOptions(ex.options);
    isCorrect = ranked[0].id === chosenId;
  } else {
    const chosen = (ex.choices || []).find((c) => c.id === chosenId);
    isCorrect = Boolean(chosen && chosen.correct);
  }

  const prev = state.yoseAnswers[ex.id];
  state.yoseAnswers[ex.id] = {
    chosenId,
    isCorrect,
    firstCorrect: prev ? prev.firstCorrect : isCorrect,
  };
  saveYose();
  updateYoseBadge();
  if (isCorrect) audio.playSolved();
  else audio.playBlunder();
  renderYoseView();
}

function renderYoseBreakdown(ex) {
  const wrap = document.getElementById('yose-breakdown');
  if (!wrap) return;
  const lang = state.lang;
  const dict = t();
  const unit = lang === 'en' ? ' pts' : dict.ptsUnit;

  let rowsHtml = '';
  if (ex.mode === 'priority') {
    const ranked = rankYoseOptions(ex.options);
    const maxEq = Math.max(1, ranked[0]?.metrics.goteEquivalent || 1);
    rowsHtml = ranked
      .map((item, idx) => {
        const m = item.metrics;
        const pct = Math.max(8, Math.round((m.goteEquivalent / maxEq) * 100));
        const name = lang === 'en' ? item.nameEn || item.name : item.name;
        const topBadge = idx === 0 ? ` <span class="pill" style="background:var(--jade-soft);color:var(--jade);border-color:var(--jade-border);">★ ${dict.yoseBestTag}</span>` : '';
        return `
          <tr class="${idx === 0 ? 'is-top' : ''}">
            <td><strong>${item.id}</strong> · ${name}${topBadge}</td>
            <td>${formatSignedPts(item.blackFirst, lang)}</td>
            <td>${formatSignedPts(item.whiteFirst, lang)}</td>
            <td>${m.deiri}${unit}</td>
            <td><span class="yose-opt-type-tag ${item.type}">${yoseTypeLabel(item.type, lang)}</span></td>
            <td>${m.goteEquivalent}${unit}<span class="yose-mini-bar-track"><span class="yose-mini-bar-fill" style="width:${pct}%"></span></span></td>
            <td>${m.temperature}${unit}</td>
          </tr>`;
      })
      .join('');
  } else {
    const fo = ex.focalOption;
    const m = computeYoseMetrics(fo);
    const name = lang === 'en' ? fo.nameEn || fo.name : fo.name;
    rowsHtml = `
      <tr class="is-top">
        <td><strong>${fo.id}</strong> · ${name}</td>
        <td>${formatSignedPts(fo.blackFirst, lang)}</td>
        <td>${formatSignedPts(fo.whiteFirst, lang)}</td>
        <td>${m.deiri}${unit}</td>
        <td><span class="yose-opt-type-tag ${fo.type}">${yoseTypeLabel(fo.type, lang)}</span></td>
        <td>${m.goteEquivalent}${unit}</td>
        <td>${m.temperature}${unit}</td>
      </tr>`;
  }

  const expl = lang === 'en' ? ex.explanationEn || ex.explanation : ex.explanation;
  wrap.style.display = 'block';
  wrap.innerHTML = `
    <div class="yose-breakdown-title">${dict.yoseBreakdownTitle}</div>
    <div class="yose-breakdown-table-wrap">
      <table class="yose-breakdown-table">
        <thead>
          <tr>
            <th>${dict.yoseColOption}</th>
            <th>${dict.yoseColBlackFirst}</th>
            <th>${dict.yoseColWhiteFirst}</th>
            <th>${dict.yoseColDeiri}</th>
            <th>${dict.yoseColType}</th>
            <th>${dict.yoseColEquiv}</th>
            <th>${dict.yoseColTemp}</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    <div class="explanation-box">${expl}</div>
  `;
}

function renderYoseView() {
  const lang = state.lang;
  const dict = t();
  const total = YOSE_EXERCISES.length;
  const ex = YOSE_EXERCISES[state.yoseIndex] || YOSE_EXERCISES[0];
  const answer = state.yoseAnswers[ex.id] || null;

  // Progress KPIs
  const solvedCount = YOSE_EXERCISES.filter((item) => state.yoseAnswers[item.id]?.isCorrect).length;
  const attempted = YOSE_EXERCISES.filter((item) => Boolean(state.yoseAnswers[item.id]));
  const firstRight = attempted.filter((item) => state.yoseAnswers[item.id].firstCorrect).length;
  const solvedEl = document.getElementById('yose-solved-val');
  const accEl = document.getElementById('yose-acc-val');
  if (solvedEl) solvedEl.textContent = `${solvedCount} / ${total}`;
  if (accEl) accEl.textContent = attempted.length > 0 ? `${Math.round((firstRight / attempted.length) * 100)}%` : '—';

  // Step pills 1..10
  const pillsWrap = document.getElementById('yose-step-pills');
  if (pillsWrap) {
    pillsWrap.innerHTML = '';
    YOSE_EXERCISES.forEach((item, idx) => {
      const btn = document.createElement('button');
      const done = Boolean(state.yoseAnswers[item.id]?.isCorrect);
      btn.className = `yose-step-pill${done ? ' solved' : ''}${idx === state.yoseIndex ? ' active' : ''}`;
      btn.type = 'button';
      btn.textContent = done ? `${idx + 1}✓` : String(idx + 1);
      btn.addEventListener('click', () => {
        state.yoseIndex = idx;
        renderYoseView();
      });
      pillsWrap.appendChild(btn);
    });
  }

  // Exercise Header & Prompt
  document.getElementById('yose-ex-num').textContent = `#${state.yoseIndex + 1} / ${total}`;
  document.getElementById('yose-ex-mode').textContent =
    ex.mode === 'priority' ? dict.yoseModePriority : dict.yoseModeDeiri;
  document.getElementById('yose-ex-title').textContent = lang === 'en' ? ex.titleEn || ex.title : ex.title;
  document.getElementById('yose-ex-prompt').textContent = lang === 'en' ? ex.promptEn || ex.prompt : ex.prompt;

  document.getElementById('btn-yose-prev').disabled = state.yoseIndex <= 0;
  document.getElementById('btn-yose-next').disabled = state.yoseIndex >= total - 1;

  // Options Area
  const optContainer = document.getElementById('yose-options-container');
  optContainer.innerHTML = '';

  if (ex.mode === 'priority') {
    const ranked = rankYoseOptions(ex.options);
    const bestId = ranked[0].id;
    const grid = document.createElement('div');
    grid.className = 'yose-options-grid';

    for (const opt of ex.options) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'yose-option-card';
      if (answer) {
        if (opt.id === bestId) card.classList.add('is-best');
        else if (opt.id === answer.chosenId && !answer.isCorrect) card.classList.add('is-wrong');
      }

      const optName = lang === 'en' ? opt.nameEn || opt.name : opt.name;
      const optHint = lang === 'en' ? opt.hintEn || opt.hint : opt.hint;
      card.innerHTML = `
        <div class="yose-opt-top">
          <span class="yose-opt-letter">${opt.id}</span>
          <span class="yose-opt-type-tag ${opt.type}">${yoseTypeLabel(opt.type, lang)}</span>
        </div>
        <div class="yose-opt-diagram">${renderMiniYoseSvg(opt.diagram, opt.id)}</div>
        <div class="yose-opt-name">${optName}</div>
        <div class="yose-opt-hint">${optHint}</div>
      `;
      card.addEventListener('click', () => handleYoseAnswer(ex, opt.id));
      grid.appendChild(card);
    }
    optContainer.appendChild(grid);
  } else {
    const fo = ex.focalOption;
    const layout = document.createElement('div');
    layout.className = 'yose-deiri-layout';

    const focal = document.createElement('div');
    focal.className = 'yose-focal-card';
    const foName = lang === 'en' ? fo.nameEn || fo.name : fo.name;
    focal.innerHTML = `
      <span class="yose-opt-type-tag ${fo.type}">${yoseTypeLabel(fo.type, lang)}</span>
      <div class="yose-opt-diagram">${renderMiniYoseSvg(fo.diagram, fo.id)}</div>
      <div class="yose-opt-name">${foName}</div>
      <div class="yose-opt-hint">${dict.yoseColBlackFirst}: ${formatSignedPts(fo.blackFirst, lang)}</div>
      <div class="yose-opt-hint">${dict.yoseColWhiteFirst}: ${formatSignedPts(fo.whiteFirst, lang)}</div>
    `;

    const right = document.createElement('div');
    const promptLine = document.createElement('div');
    promptLine.style.cssText = 'font-size:13px;font-weight:600;color:var(--ink-secondary);margin-bottom:10px;';
    promptLine.textContent = dict.yoseChooseCalcPrompt;
    right.appendChild(promptLine);

    const list = document.createElement('div');
    list.className = 'yose-choice-list';
    for (const ch of ex.choices) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'yose-choice-btn';
      if (answer) {
        if (ch.correct) btn.classList.add('is-best');
        else if (ch.id === answer.chosenId && !answer.isCorrect) btn.classList.add('is-wrong');
      }
      btn.textContent = lang === 'en' ? ch.labelEn || ch.label : ch.label;
      btn.addEventListener('click', () => handleYoseAnswer(ex, ch.id));
      list.appendChild(btn);
    }
    right.appendChild(list);
    layout.appendChild(focal);
    layout.appendChild(right);
    optContainer.appendChild(layout);
  }

  // Feedback Banner & Breakdown Table
  const fb = document.getElementById('yose-feedback');
  const bd = document.getElementById('yose-breakdown');
  if (answer) {
    let bestLabel = '';
    let chosenLabel = '';
    if (ex.mode === 'priority') {
      const bestOpt = rankYoseOptions(ex.options)[0];
      const chOpt = ex.options.find((o) => o.id === answer.chosenId);
      bestLabel = `${bestOpt.id} (${lang === 'en' ? bestOpt.nameEn : bestOpt.name})`;
      chosenLabel = chOpt ? `${chOpt.id}` : answer.chosenId;
    } else {
      const bestCh = ex.choices.find((c) => c.correct);
      const chCh = ex.choices.find((c) => c.id === answer.chosenId);
      bestLabel = bestCh ? (lang === 'en' ? bestCh.labelEn : bestCh.label) : '';
      chosenLabel = chCh ? (lang === 'en' ? chCh.labelEn : chCh.label) : '';
    }
    fb.style.display = 'block';
    fb.className = `status-banner ${answer.isCorrect ? 'solved' : 'wrong'}`;
    fb.textContent = answer.isCorrect ? dict.yoseCorrectMsg(bestLabel) : dict.yoseWrongMsg(chosenLabel, bestLabel);
    renderYoseBreakdown(ex);
  } else {
    fb.style.display = 'none';
    bd.style.display = 'none';
  }
}

// ============================================================================
// Navigation, i18n, Global Events & Boot
// ============================================================================
function updateTopBadge() {
  const due = getDueDrills().length;
  const badge = document.getElementById('due-badge');
  if (badge) {
    badge.textContent = String(due);
    badge.classList.toggle('zero', due === 0);
  }
  updateDrillCategoryCounts();
  updateYoseBadge();
}

function applyI18n() {
  const dict = t();
  document.getElementById('brand-sub').textContent = dict.appSubtitle;
  document.getElementById('sound-label').textContent = audio.muted ? dict.soundOff : dict.soundOn;
  document.getElementById('shortcuts-line').textContent = dict.shortcutsHint;
  document.getElementById('sgf-paste-area').placeholder = dict.pastePlaceholder;
  const modalTa = document.getElementById('paste-modal-textarea');
  if (modalTa) modalTa.placeholder = dict.pasteModalPlaceholder;

  const isMac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
  const kbdHint = document.getElementById('paste-kbd-hint');
  if (kbdHint) kbdHint.textContent = isMac ? '⌘V' : 'Ctrl+V';

  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (typeof dict[key] === 'string') {
      el.textContent = dict[key];
    }
  });

  updateZoomButton();
  if (state.view === 'drill') renderDrillView();
  if (state.view === 'yose') renderYoseView();
  if (state.view === 'import') renderImportPreview();
  if (state.view === 'deck') renderDeckView();
}

function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });

  if (viewName === 'drill') {
    if (!getCurrentDrill()) selectNextDrill();
    else renderDrillView();
  } else if (viewName === 'yose') {
    renderYoseView();
  } else if (viewName === 'import') {
    renderImportPreview();
  } else if (viewName === 'deck') {
    renderDeckView();
  }
}

function bindEvents() {
  // Navigation tabs
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Sound & Language toggles
  document.getElementById('btn-sound').addEventListener('click', () => {
    audio.muted = !audio.muted;
    savePrefs();
    document.getElementById('sound-label').textContent = audio.muted ? t().soundOff : t().soundOn;
    if (!audio.muted) audio.playStone(false);
  });

  document.getElementById('btn-lang').addEventListener('click', () => {
    state.lang = state.lang === 'zh' ? 'en' : 'zh';
    savePrefs();
    applyI18n();
  });

  // Board toolbar controls
  document.getElementById('btn-zoom').addEventListener('click', toggleZoom);
  document.getElementById('btn-hint').addEventListener('click', triggerHint);
  document.getElementById('btn-reset').addEventListener('click', resetCurrentDrill);
  document.getElementById('btn-pv-toggle').addEventListener('click', togglePvReplay);
  document.getElementById('btn-reveal').addEventListener('click', revealSolution);

  document.getElementById('pv-prev').addEventListener('click', () => {
    if (state.pvStep > 0) applyPvStep(state.pvStep - 1);
  });
  document.getElementById('pv-next').addEventListener('click', () => {
    const d = getCurrentDrill();
    if (d && state.pvStep < (d.pv || []).length) {
      audio.playStone(false);
      applyPvStep(state.pvStep + 1);
    }
  });

  // FSRS 4 buttons
  document.querySelectorAll('.fsrs-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rating = parseInt(btn.dataset.rating, 10);
      submitRating(rating);
    });
  });

  // Caught-up actions
  document.getElementById('btn-practice-anyway').addEventListener('click', () => {
    state.practiceMode = true;
    selectNextDrill();
  });
  document.getElementById('btn-go-import').addEventListener('click', () => switchView('import'));

  // Import SGF controls
  const dropZone = document.getElementById('sgf-drop-zone');
  const fileInput = document.getElementById('sgf-file-input');

  document.getElementById('btn-choose-sgf').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropZone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    handleSgfFiles(e.target.files);
    fileInput.value = '';
  });

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    handleSgfFiles(e.dataTransfer.files);
  });

  document.getElementById('btn-paste-clipboard').addEventListener('click', (e) => {
    e.stopPropagation();
    triggerClipboardPasteButton();
  });

  document.getElementById('btn-fetch-lizzie').addEventListener('click', (e) => {
    e.stopPropagation();
    triggerLizzieYzyFetch();
  });

  document.getElementById('btn-fetch-lizzie-inline').addEventListener('click', () => {
    triggerLizzieYzyFetch();
  });

  const lizzieInput = document.getElementById('inp-lizzie-url');
  if (lizzieInput) {
    lizzieInput.value = state.lizzieEndpoint;
    lizzieInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerLizzieYzyFetch();
      }
    });
  }

  // Drill category filter pills
  document.querySelectorAll('#drill-category-pills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.drillCategory = btn.dataset.cat || 'all';
      document.querySelectorAll('#drill-category-pills .filter-pill').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      const dueInCat = getDueDrills(Date.now(), state.drillCategory);
      if (dueInCat.length > 0) {
        state.practiceMode = false;
        selectNextDrill(dueInCat[0].id);
      } else {
        const allInCat = state.drills.filter((d) => matchesCategory(d, state.drillCategory));
        if (allInCat.length > 0) {
          state.practiceMode = true;
          selectNextDrill(allInCat[0].id);
        } else {
          showToast(t().catFilterEmpty);
        }
      }
    });
  });

  // Deck category filter pills
  document.querySelectorAll('#deck-category-pills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.deckCategory = btn.dataset.cat || 'all';
      document.querySelectorAll('#deck-category-pills .filter-pill').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      renderDeckView();
    });
  });

  // Yose Value Lab navigation controls
  document.getElementById('btn-yose-prev').addEventListener('click', () => {
    if (state.yoseIndex > 0) {
      state.yoseIndex -= 1;
      renderYoseView();
    }
  });
  document.getElementById('btn-yose-next').addEventListener('click', () => {
    if (state.yoseIndex < YOSE_EXERCISES.length - 1) {
      state.yoseIndex += 1;
      renderYoseView();
    }
  });
  document.getElementById('btn-yose-reset').addEventListener('click', () => {
    state.yoseAnswers = {};
    state.yoseIndex = 0;
    saveYose();
    updateYoseBadge();
    renderYoseView();
  });

  document.getElementById('btn-load-sample').addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('sgf-paste-area').value = SAMPLE_KATAGO_SGF;
    parseSgfBatch([{ name: 'sample-lizzieyzy-katago.sgf', content: SAMPLE_KATAGO_SGF }]);
  });

  document.getElementById('btn-parse-paste').addEventListener('click', () => {
    const raw = document.getElementById('sgf-paste-area').value.trim();
    if (!raw) return;
    parseSgfBatch([{ name: 'pasted.sgf', content: raw }]);
  });

  // Paste SGF Modal interactions
  const pasteModal = document.getElementById('paste-modal');
  const pasteModalTa = document.getElementById('paste-modal-textarea');
  const submitPasteModal = (autoCommit) => {
    const raw = pasteModalTa ? pasteModalTa.value : '';
    const check = extractSgfFromClipboardText(raw);
    if (!check.ok) {
      setPasteModalStatus(t().pasteModalNotSgf, 'error');
      return;
    }
    closePasteModal();
    pasteModalTa.value = '';
    handleClipboardSgfText(check.sgf, { autoCommit });
  };

  document.getElementById('btn-close-paste-modal').addEventListener('click', closePasteModal);
  document.getElementById('btn-paste-modal-cancel').addEventListener('click', closePasteModal);
  document.getElementById('btn-paste-modal-preview').addEventListener('click', () => submitPasteModal(false));
  document.getElementById('btn-paste-modal-direct').addEventListener('click', () => submitPasteModal(true));

  pasteModal.addEventListener('click', (e) => {
    if (e.target === pasteModal) closePasteModal();
  });

  pasteModalTa.addEventListener('input', () => {
    const raw = pasteModalTa.value.trim();
    if (!raw) {
      setPasteModalStatus('');
      return;
    }
    const check = extractSgfFromClipboardText(raw);
    if (check.ok) {
      setPasteModalStatus(t().pasteModalValidDetected(check.treeCount), 'valid');
    } else {
      setPasteModalStatus(t().pasteModalNotSgf, 'error');
    }
  });

  pasteModalTa.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      submitPasteModal(false);
    }
  });

  // Global clipboard paste listener (LizzieYzy Cmd/Ctrl+C -> KifuDrill Cmd/Ctrl+V anywhere)
  document.addEventListener('paste', (e) => {
    if (isEditableTarget(e.target)) return;
    const raw = e.clipboardData ? e.clipboardData.getData('text/plain') || e.clipboardData.getData('text') || '' : '';
    const check = extractSgfFromClipboardText(raw);
    if (!check.ok) return;
    e.preventDefault();
    closePasteModal();
    handleClipboardSgfText(check.sgf, { autoCommit: false });
  });

  document.getElementById('btn-sel-all').addEventListener('click', () => {
    state.stagedSelected = new Set(state.stagedDrills.map((d) => d.id));
    renderImportPreview();
  });
  document.getElementById('btn-sel-none').addEventListener('click', () => {
    state.stagedSelected.clear();
    renderImportPreview();
  });
  document.getElementById('btn-commit-import').addEventListener('click', commitStagedImport);

  // Deck filter pills & export/import/reset
  document.querySelectorAll('#deck-filter-pills .filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.deckFilter = btn.dataset.filter;
      document.querySelectorAll('#deck-filter-pills .filter-pill').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      renderDeckView();
    });
  });

  document.getElementById('btn-export-json').addEventListener('click', exportDeckJson);
  const jsonInput = document.getElementById('json-file-input');
  document.getElementById('btn-import-json').addEventListener('click', () => jsonInput.click());
  jsonInput.addEventListener('change', (e) => {
    importDeckJsonFile(e.target.files[0]);
    jsonInput.value = '';
  });

  document.getElementById('btn-reset-progress').addEventListener('click', () => {
    if (!window.confirm(t().confirmReset)) return;
    for (const d of state.drills) {
      d.fsrs = createInitialCard(0);
    }
    state.reviewLog = [];
    saveDeck();
    saveLog();
    updateTopBadge();
    renderDeckView();
    showToast(t().btnResetProgress);
  });

  // Global window drag-and-drop for .sgf files
  const globalOverlay = document.getElementById('global-drop-overlay');
  let dragCounter = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      dragCounter++;
      globalOverlay.classList.add('visible');
    }
  });
  window.addEventListener('dragleave', () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) globalOverlay.classList.remove('visible');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    globalOverlay.classList.remove('visible');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleSgfFiles(e.dataTransfer.files);
    }
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const modal = document.getElementById('paste-modal');
      if (modal && modal.classList.contains('visible')) {
        closePasteModal();
        return;
      }
    }
    if (state.view !== 'drill') return;
    if (isEditableTarget(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const key = e.key.toLowerCase();
    if (key === '1') submitRating(RATING.AGAIN);
    else if (key === '2') submitRating(RATING.HARD);
    else if (key === '3') submitRating(RATING.GOOD);
    else if (key === '4') submitRating(RATING.EASY);
    else if (key === 'h') triggerHint();
    else if (key === 'r') resetCurrentDrill();
    else if (key === 'v') togglePvReplay();
    else if (key === 'z') toggleZoom();
    else if (e.key === 'ArrowLeft' && state.pvActive && state.pvStep > 0) {
      applyPvStep(state.pvStep - 1);
    } else if (e.key === 'ArrowRight' && (state.status === 'solved' || state.status === 'revealed')) {
      const d = getCurrentDrill();
      if (d && state.pvStep < (d.pv || []).length) {
        audio.playStone(false);
        applyPvStep(state.pvStep + 1);
      }
    }
  });

  // Responsive canvas redraw on resize
  window.addEventListener('resize', () => {
    if (state.view === 'drill') renderBoardOnly();
  });
}

function init() {
  loadState();
  const canvas = document.getElementById('goban-canvas');
  renderer = new GobanRenderer(canvas, handleBoardClick);
  bindEvents();
  updateTopBadge();
  applyI18n();
  selectNextDrill();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
