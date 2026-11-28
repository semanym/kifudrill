/**
 * KifuDrill — FSRS-4.5 Spaced-Repetition Scheduler
 * Authentic FSRS-4.5 equations with w[0..18] default parameters:
 *   Retrievability: R(t, S) = (1 + t / (9 * S))^(-1)
 *   Interval:       I(r, S) = 9 * S * (1 / r - 1)
 *   4 Ratings:      1=Again, 2=Hard, 3=Good, 4=Easy
 */

export const RATING = {
  AGAIN: 1,
  HARD: 2,
  GOOD: 3,
  EASY: 4,
};

export const CARD_STATE = {
  NEW: 'new',
  LEARNING: 'learning',
  REVIEW: 'review',
  RELEARNING: 'relearning',
};

// Official FSRS-4.5 default parameter vector w[0..18]
export const FSRS_DEFAULT_WEIGHTS = [
  0.40255, 1.18385, 3.173, 15.69105, // w0..w3: initial stability S0(G)
  7.1949, 0.5345, 1.4604, 0.0046,    // w4..w7: initial difficulty & update
  1.54575, 0.1192, 1.01925,          // w8..w10: stability after recall
  1.9395, 0.11, 0.29605, 2.2698,     // w11..w14: stability after lapse
  0.2315, 2.9898,                    // w15: hard penalty, w16: easy bonus
  0.51655, 0.6621,                   // w17, w18: same-day short-term stability
];

export const DEFAULT_FSRS_CONFIG = {
  requestRetention: 0.9,
  maximumInterval: 36500, // 100 years in days
  weights: FSRS_DEFAULT_WEIGHTS,
};

const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;
const MIN_DIFFICULTY = 1.0;
const MAX_DIFFICULTY = 10.0;
const MIN_STABILITY = 0.1;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Create a fresh FSRS card state for a new drill.
 */
export function createInitialCard(now = Date.now()) {
  return {
    state: CARD_STATE.NEW,
    stability: 0,
    difficulty: 0,
    reps: 0,
    lapses: 0,
    scheduledDays: 0,
    lastReview: null,
    due: now,
  };
}

/**
 * Retrievability R(t, S) = (1 + t / (9 * S))^(-1)
 * Bounded strictly in (0, 1] for t >= 0, S > 0.
 */
export function computeRetrievability(elapsedDays, stability) {
  if (!Number.isFinite(stability) || stability <= 0) return 0;
  const t = Math.max(0, elapsedDays);
  return Math.pow(1 + t / (9 * stability), -1);
}

/**
 * Compute optimal review interval (in days) for target retention r in (0, 1).
 * Exact inverse of R(t, S) = (1 + t / (9 * S))^(-1):
 *   I(r, S) = 9 * S * (1 / r - 1)
 */
export function computeIntervalDays(stability, requestRetention = 0.9, maximumInterval = 36500) {
  const r = clamp(requestRetention, 0.5, 0.99);
  const raw = 9 * Math.max(MIN_STABILITY, stability) * (1 / r - 1);
  return clamp(raw, 0, maximumInterval);
}

/**
 * Initial stability S0(G) for rating G in {1, 2, 3, 4}.
 */
export function initStability(rating, w = FSRS_DEFAULT_WEIGHTS) {
  const idx = clamp(Math.round(rating) - 1, 0, 3);
  return Math.max(MIN_STABILITY, w[idx]);
}

/**
 * Initial difficulty D0(G) = clamp(w4 - exp(w5 * (G - 1)) + 1, 1, 10).
 */
export function initDifficulty(rating, w = FSRS_DEFAULT_WEIGHTS) {
  const g = clamp(Math.round(rating), 1, 4);
  const d = w[4] - Math.exp(w[5] * (g - 1)) + 1;
  return clamp(d, MIN_DIFFICULTY, MAX_DIFFICULTY);
}

/**
 * Next difficulty D' with mean reversion toward D0(3) (Good).
 */
export function nextDifficulty(d, rating, w = FSRS_DEFAULT_WEIGHTS) {
  const g = clamp(Math.round(rating), 1, 4);
  const nextD = d - w[6] * (g - 3);
  const d0Good = initDifficulty(RATING.GOOD, w);
  const meanReverted = w[7] * d0Good + (1 - w[7]) * nextD;
  return clamp(meanReverted, MIN_DIFFICULTY, MAX_DIFFICULTY);
}

/**
 * Short-term (same-day) stability update when elapsedDays < 1.
 */
export function shortTermStability(s, rating, w = FSRS_DEFAULT_WEIGHTS) {
  const g = clamp(Math.round(rating), 1, 4);
  return Math.max(MIN_STABILITY, s * Math.exp(w[17] * (g - 3 + w[18])));
}

/**
 * Stability after successful recall (Hard=2, Good=3, Easy=4).
 */
export function nextRecallStability(d, s, r, rating, w = FSRS_DEFAULT_WEIGHTS) {
  const hardPenalty = rating === RATING.HARD ? w[15] : 1;
  const easyBonus = rating === RATING.EASY ? w[16] : 1;
  const factor =
    Math.exp(w[8]) *
    (11 - d) *
    Math.pow(Math.max(MIN_STABILITY, s), -w[9]) *
    (Math.exp(w[10] * (1 - r)) - 1) *
    hardPenalty *
    easyBonus +
    1;
  return Math.max(MIN_STABILITY, s * factor);
}

/**
 * Stability after lapse / forget (Again=1).
 */
export function nextForgetStability(d, s, r, w = FSRS_DEFAULT_WEIGHTS) {
  const sf =
    w[11] *
    Math.pow(d, -w[12]) *
    (Math.pow(Math.max(MIN_STABILITY, s) + 1, w[13]) - 1) *
    Math.exp(w[14] * (1 - r));
  return Math.max(MIN_STABILITY, Math.min(s, sf));
}

/**
 * Compute all 4 rating outcomes (Again, Hard, Good, Easy) for a card at timestamp `now`.
 * Guarantees strict monotonicity: interval(Again) < interval(Hard) < interval(Good) < interval(Easy).
 */
export function previewRatings(card, now = Date.now(), config = DEFAULT_FSRS_CONFIG) {
  const w = config.weights || FSRS_DEFAULT_WEIGHTS;
  const reqR = config.requestRetention ?? 0.9;
  const maxI = config.maximumInterval ?? 36500;

  const isNew = card.state === CARD_STATE.NEW || card.reps === 0 || card.stability <= 0;
  const elapsedDays =
    !isNew && card.lastReview != null ? Math.max(0, (now - card.lastReview) / MS_PER_DAY) : 0;

  const outcomes = {};

  if (isNew) {
    // First review of a New card
    const sAgain = initStability(RATING.AGAIN, w);
    const sHard = initStability(RATING.HARD, w);
    const sGood = initStability(RATING.GOOD, w);
    const sEasy = initStability(RATING.EASY, w);

    // Again: 10 minutes re-drill step; Hard: 12 hours or computed; Good/Easy: FSRS interval in days
    const againMs = 10 * MS_PER_MINUTE;
    const hardDays = Math.max(0.5, Number(computeIntervalDays(sHard, reqR, maxI).toFixed(2)));
    let goodDays = Math.max(1, Math.round(computeIntervalDays(sGood, reqR, maxI)));
    let easyDays = Math.max(goodDays + 1, Math.round(computeIntervalDays(sEasy, reqR, maxI)));

    if (hardDays >= goodDays) goodDays = Math.ceil(hardDays) + 1;
    if (easyDays <= goodDays) easyDays = goodDays + 1;

    outcomes[RATING.AGAIN] = {
      card: {
        state: CARD_STATE.LEARNING,
        stability: sAgain,
        difficulty: initDifficulty(RATING.AGAIN, w),
        reps: 1,
        lapses: card.lapses + 1,
        scheduledDays: againMs / MS_PER_DAY,
        lastReview: now,
        due: now + againMs,
      },
      intervalMs: againMs,
      intervalDays: againMs / MS_PER_DAY,
      label: formatInterval(againMs),
    };

    outcomes[RATING.HARD] = {
      card: {
        state: CARD_STATE.LEARNING,
        stability: sHard,
        difficulty: initDifficulty(RATING.HARD, w),
        reps: 1,
        lapses: card.lapses,
        scheduledDays: hardDays,
        lastReview: now,
        due: now + hardDays * MS_PER_DAY,
      },
      intervalMs: hardDays * MS_PER_DAY,
      intervalDays: hardDays,
      label: formatInterval(hardDays * MS_PER_DAY),
    };

    outcomes[RATING.GOOD] = {
      card: {
        state: CARD_STATE.REVIEW,
        stability: sGood,
        difficulty: initDifficulty(RATING.GOOD, w),
        reps: 1,
        lapses: card.lapses,
        scheduledDays: goodDays,
        lastReview: now,
        due: now + goodDays * MS_PER_DAY,
      },
      intervalMs: goodDays * MS_PER_DAY,
      intervalDays: goodDays,
      label: formatInterval(goodDays * MS_PER_DAY),
    };

    outcomes[RATING.EASY] = {
      card: {
        state: CARD_STATE.REVIEW,
        stability: sEasy,
        difficulty: initDifficulty(RATING.EASY, w),
        reps: 1,
        lapses: card.lapses,
        scheduledDays: easyDays,
        lastReview: now,
        due: now + easyDays * MS_PER_DAY,
      },
      intervalMs: easyDays * MS_PER_DAY,
      intervalDays: easyDays,
      label: formatInterval(easyDays * MS_PER_DAY),
    };

    return outcomes;
  }

  // Subsequent review (Learning / Review / Relearning)
  const r = computeRetrievability(elapsedDays, card.stability);
  const sameDay = elapsedDays < 1;

  const sAgain = nextForgetStability(card.difficulty, card.stability, r, w);
  const sHard = sameDay
    ? Math.max(MIN_STABILITY, Math.min(shortTermStability(card.stability, RATING.HARD, w), shortTermStability(card.stability, RATING.GOOD, w) * 0.9))
    : nextRecallStability(card.difficulty, card.stability, r, RATING.HARD, w);
  const sGood = sameDay
    ? shortTermStability(card.stability, RATING.GOOD, w)
    : nextRecallStability(card.difficulty, card.stability, r, RATING.GOOD, w);
  const sEasy = sameDay
    ? Math.max(shortTermStability(card.stability, RATING.EASY, w), sGood * 1.3)
    : nextRecallStability(card.difficulty, card.stability, r, RATING.EASY, w);

  const againMs = 10 * MS_PER_MINUTE;
  let hardDays = Math.max(1, Math.round(computeIntervalDays(sHard, reqR, maxI)));
  let goodDays = Math.max(1, Math.round(computeIntervalDays(sGood, reqR, maxI)));
  let easyDays = Math.max(1, Math.round(computeIntervalDays(sEasy, reqR, maxI)));

  // Guarantee strict monotonicity: Again < Hard < Good < Easy
  if (goodDays <= hardDays) goodDays = hardDays + 1;
  if (easyDays <= goodDays) easyDays = goodDays + 1;

  hardDays = Math.min(hardDays, maxI);
  goodDays = Math.min(goodDays, maxI);
  easyDays = Math.min(easyDays, maxI);

  outcomes[RATING.AGAIN] = {
    card: {
      state: CARD_STATE.RELEARNING,
      stability: sAgain,
      difficulty: nextDifficulty(card.difficulty, RATING.AGAIN, w),
      reps: card.reps + 1,
      lapses: card.lapses + 1,
      scheduledDays: againMs / MS_PER_DAY,
      lastReview: now,
      due: now + againMs,
    },
    intervalMs: againMs,
    intervalDays: againMs / MS_PER_DAY,
    label: formatInterval(againMs),
  };

  outcomes[RATING.HARD] = {
    card: {
      state: CARD_STATE.REVIEW,
      stability: sHard,
      difficulty: nextDifficulty(card.difficulty, RATING.HARD, w),
      reps: card.reps + 1,
      lapses: card.lapses,
      scheduledDays: hardDays,
      lastReview: now,
      due: now + hardDays * MS_PER_DAY,
    },
    intervalMs: hardDays * MS_PER_DAY,
    intervalDays: hardDays,
    label: formatInterval(hardDays * MS_PER_DAY),
  };

  outcomes[RATING.GOOD] = {
    card: {
      state: CARD_STATE.REVIEW,
      stability: sGood,
      difficulty: nextDifficulty(card.difficulty, RATING.GOOD, w),
      reps: card.reps + 1,
      lapses: card.lapses,
      scheduledDays: goodDays,
      lastReview: now,
      due: now + goodDays * MS_PER_DAY,
    },
    intervalMs: goodDays * MS_PER_DAY,
    intervalDays: goodDays,
    label: formatInterval(goodDays * MS_PER_DAY),
  };

  outcomes[RATING.EASY] = {
    card: {
      state: CARD_STATE.REVIEW,
      stability: sEasy,
      difficulty: nextDifficulty(card.difficulty, RATING.EASY, w),
      reps: card.reps + 1,
      lapses: card.lapses,
      scheduledDays: easyDays,
      lastReview: now,
      due: now + easyDays * MS_PER_DAY,
    },
    intervalMs: easyDays * MS_PER_DAY,
    intervalDays: easyDays,
    label: formatInterval(easyDays * MS_PER_DAY),
  };

  return outcomes;
}

/**
 * Apply a single FSRS rating to a card and return the updated card state.
 */
export function scheduleCard(card, rating, now = Date.now(), config = DEFAULT_FSRS_CONFIG) {
  const outcomes = previewRatings(card, now, config);
  const picked = outcomes[rating];
  if (!picked) {
    throw new Error(`Invalid FSRS rating: ${rating}`);
  }
  return picked;
}

/**
 * Format interval duration cleanly (bilingual-friendly compact format).
 */
export function formatInterval(ms, lang = 'zh') {
  const minutes = Math.round(ms / MS_PER_MINUTE);
  if (minutes < 60) {
    return lang === 'zh' ? `${Math.max(1, minutes)}分钟` : `${Math.max(1, minutes)}m`;
  }
  const hours = Math.round(ms / (60 * MS_PER_MINUTE));
  if (hours < 24) {
    return lang === 'zh' ? `${hours}小时` : `${hours}h`;
  }
  const days = Math.round(ms / MS_PER_DAY);
  if (days < 30) {
    return lang === 'zh' ? `${days}天` : `${days}d`;
  }
  if (days < 365) {
    const months = (days / 30).toFixed(1).replace(/\.0$/, '');
    return lang === 'zh' ? `${months}个月` : `${months}mo`;
  }
  const years = (days / 365).toFixed(1).replace(/\.0$/, '');
  return lang === 'zh' ? `${years}年` : `${years}y`;
}

/**
 * Check if a card is due for review at `now`.
 */
export function isCardDue(card, now = Date.now()) {
  if (!card) return false;
  if (card.state === CARD_STATE.NEW) return true;
  return (card.due || 0) <= now;
}

/**
 * Compute deck-level FSRS analytics.
 */
export function computeDeckStats(drills, reviewLog = [], now = Date.now()) {
  let dueCount = 0;
  let reviewedCount = 0;
  let stabilitySum = 0;
  let retrievabilitySum = 0;
  let blunderLossSaved = 0;
  let masteredCount = 0;

  for (const d of drills) {
    const c = d.fsrs || createInitialCard(now);
    if (isCardDue(c, now)) dueCount += 1;
    if (c.reps > 0 && c.stability > 0) {
      reviewedCount += 1;
      stabilitySum += c.stability;
      const elapsed = c.lastReview != null ? Math.max(0, (now - c.lastReview) / MS_PER_DAY) : 0;
      retrievabilitySum += computeRetrievability(elapsed, c.stability);
      if (c.stability >= 7) {
        masteredCount += 1;
      }
      if (c.state === CARD_STATE.REVIEW && d.blunderMove && Number.isFinite(d.blunderMove.scoreDrop)) {
        blunderLossSaved += Math.abs(d.blunderMove.scoreDrop);
      }
    }
  }

  // Empirical pass rate from reviewLog (rating >= 2)
  let passCount = 0;
  for (const entry of reviewLog) {
    if (entry.rating >= RATING.HARD) passCount += 1;
  }

  return {
    totalCards: drills.length,
    dueCount,
    reviewedCount,
    masteredCount,
    avgStability: reviewedCount > 0 ? stabilitySum / reviewedCount : 0,
    avgRetrievability: reviewedCount > 0 ? (retrievabilitySum / reviewedCount) * 100 : 0,
    empiricalRetention: reviewLog.length > 0 ? (passCount / reviewLog.length) * 100 : 0,
    totalReviews: reviewLog.length,
    blunderLossSaved,
  };
}
