/**
 * KifuDrill — Deterministic Full-Legal Go (Weiqi) Rules Engine
 * Supports 19x19, 13x13, 9x9 (and general NxN, 5..19).
 * Implements flood-fill liberties, multi-group capture, simple Ko enforcement,
 * suicide rejection, pass handling, undo/redo, GTP/SGF coordinate conversion,
 * and local tactical bounding-box calculation.
 */

export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;

export const GTP_COLUMNS = 'ABCDEFGHJKLMNOPQRST'; // 'I' is intentionally omitted in standard Go notation

const ORTHOGONAL_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export function opponentColor(color) {
  if (color === BLACK) return WHITE;
  if (color === WHITE) return BLACK;
  return EMPTY;
}

export function colorToSgf(color) {
  return color === BLACK ? 'B' : color === WHITE ? 'W' : '';
}

export function sgfToColor(ch) {
  if (!ch) return EMPTY;
  const upper = String(ch).trim().toUpperCase();
  if (upper === 'B' || upper === 'BLACK' || upper === '1') return BLACK;
  if (upper === 'W' || upper === 'WHITE' || upper === '2') return WHITE;
  return EMPTY;
}

/**
 * Convert (x, y) [0-indexed from top-left] to GTP coordinate like "Q16".
 */
export function xyToGtp(x, y, size = 19) {
  if (x < 0 || y < 0 || x >= size || y >= size) return 'PASS';
  return `${GTP_COLUMNS[x]}${size - y}`;
}

/**
 * Parse GTP coordinate like "Q16" or "q16" to { x, y } or { pass: true } or null.
 */
export function gtpToXy(gtp, size = 19) {
  if (!gtp || typeof gtp !== 'string') return null;
  const cleaned = gtp.trim().toUpperCase();
  if (cleaned === 'PASS' || cleaned === 'RESIGN' || cleaned === '') {
    return { pass: true };
  }
  const match = /^([A-HJ-T])(\d{1,2})$/.exec(cleaned);
  if (!match) return null;
  const x = GTP_COLUMNS.indexOf(match[1]);
  const row = parseInt(match[2], 10);
  if (x < 0 || x >= size || row < 1 || row > size) return null;
  const y = size - row;
  return { x, y };
}

/**
 * Convert (x, y) [0-indexed from top-left] to 2-char SGF coordinate like "pd".
 */
export function xyToSgf(x, y, size = 19) {
  if (x < 0 || y < 0 || x >= size || y >= size) return '';
  return String.fromCharCode(97 + x) + String.fromCharCode(97 + y);
}

/**
 * Parse 2-char SGF coordinate like "pd" to { x, y } or { pass: true } or null.
 */
export function sgfToXy(coord, size = 19) {
  if (coord === null || coord === undefined) return null;
  const s = String(coord).trim();
  if (s === '' || (s === 'tt' && size <= 19)) {
    return { pass: true };
  }
  if (s.length !== 2) return null;
  const x = s.charCodeAt(0) - 97;
  const y = s.charCodeAt(1) - 97;
  if (x < 0 || y < 0 || x >= size || y >= size) return null;
  return { x, y };
}

/**
 * Standard hoshi (star points) for 19x19, 13x13, and 9x9 boards.
 */
export function getStarPoints(size) {
  if (size === 19) {
    const pts = [];
    for (const x of [3, 9, 15]) {
      for (const y of [3, 9, 15]) pts.push({ x, y });
    }
    return pts;
  }
  if (size === 13) {
    return [
      { x: 3, y: 3 },
      { x: 9, y: 3 },
      { x: 6, y: 6 },
      { x: 3, y: 9 },
      { x: 9, y: 9 },
    ];
  }
  if (size === 9) {
    return [
      { x: 2, y: 2 },
      { x: 6, y: 2 },
      { x: 4, y: 4 },
      { x: 2, y: 6 },
      { x: 6, y: 6 },
    ];
  }
  const mid = Math.floor(size / 2);
  return size >= 7 ? [{ x: mid, y: mid }] : [];
}

export class GoBoard {
  constructor(size = 19) {
    this.size = size;
    this.grid = new Uint8Array(size * size);
    this.toPlay = BLACK;
    this.koPoint = null; // { x, y } | null
    this.captures = { [BLACK]: 0, [WHITE]: 0 }; // captures[BLACK] = white stones captured by Black
    this.lastMove = null; // { x, y, color, pass?: boolean } | null
    this.moveCount = 0;
    this._undoStack = [];
    this._redoStack = [];
  }

  _idx(x, y) {
    return y * this.size + x;
  }

  inBounds(x, y) {
    return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < this.size && y < this.size;
  }

  get(x, y) {
    if (!this.inBounds(x, y)) return EMPTY;
    return this.grid[this._idx(x, y)];
  }

  /**
   * Place or clear a setup stone (AB / AW / AE). Does not enforce turn or Ko; clears koPoint.
   */
  setSetupStone(x, y, color) {
    if (!this.inBounds(x, y)) return false;
    this.grid[this._idx(x, y)] = color;
    this.koPoint = null;
    return true;
  }

  /**
   * Flood-fill group & liberty analysis starting at (x, y).
   */
  getGroupAndLiberties(x, y, gridOverride = null) {
    const g = gridOverride || this.grid;
    if (!this.inBounds(x, y)) {
      return { color: EMPTY, stones: [], liberties: [] };
    }
    const color = g[this._idx(x, y)];
    if (color === EMPTY) {
      return { color: EMPTY, stones: [], liberties: [] };
    }

    const visitedStone = new Uint8Array(this.size * this.size);
    const visitedLib = new Uint8Array(this.size * this.size);
    const stones = [];
    const liberties = [];
    const queue = [[x, y]];
    visitedStone[this._idx(x, y)] = 1;

    while (queue.length > 0) {
      const [cx, cy] = queue.pop();
      stones.push({ x: cx, y: cy });
      for (const [dx, dy] of ORTHOGONAL_DIRS) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (!this.inBounds(nx, ny)) continue;
        const nIdx = this._idx(nx, ny);
        const val = g[nIdx];
        if (val === EMPTY) {
          if (!visitedLib[nIdx]) {
            visitedLib[nIdx] = 1;
            liberties.push({ x: nx, y: ny });
          }
        } else if (val === color && !visitedStone[nIdx]) {
          visitedStone[nIdx] = 1;
          queue.push([nx, ny]);
        }
      }
    }

    return { color, stones, liberties };
  }

  /**
   * Evaluate move legality without mutating board state.
   * Returns { legal, reason?, captured?, nextKoPoint? }.
   */
  isLegalMove(x, y, color = this.toPlay) {
    if (color !== BLACK && color !== WHITE) {
      return { legal: false, reason: 'invalid_color' };
    }
    if (!this.inBounds(x, y)) {
      return { legal: false, reason: 'out_of_bounds' };
    }
    if (this.grid[this._idx(x, y)] !== EMPTY) {
      return { legal: false, reason: 'occupied' };
    }
    if (this.koPoint && this.koPoint.x === x && this.koPoint.y === y) {
      return { legal: false, reason: 'ko' };
    }

    const sim = new Uint8Array(this.grid);
    sim[this._idx(x, y)] = color;

    const opp = opponentColor(color);
    const captured = [];
    const capturedMark = new Uint8Array(this.size * this.size);

    // Check adjacent opponent groups for capture
    for (const [dx, dy] of ORTHOGONAL_DIRS) {
      const nx = x + dx;
      const ny = y + dy;
      if (!this.inBounds(nx, ny)) continue;
      const nIdx = this._idx(nx, ny);
      if (sim[nIdx] !== opp || capturedMark[nIdx]) continue;
      const grp = this.getGroupAndLiberties(nx, ny, sim);
      if (grp.liberties.length === 0) {
        for (const s of grp.stones) {
          const sIdx = this._idx(s.x, s.y);
          if (!capturedMark[sIdx]) {
            capturedMark[sIdx] = 1;
            captured.push(s);
          }
        }
      }
    }

    // Remove captured stones on simulated board
    for (const s of captured) {
      sim[this._idx(s.x, s.y)] = EMPTY;
    }

    // Check own liberties after captures (capturing into an eye is legal, not suicide!)
    const ownGroup = this.getGroupAndLiberties(x, y, sim);
    if (ownGroup.liberties.length === 0) {
      return { legal: false, reason: 'suicide' };
    }

    // Simple Ko detection: exactly 1 stone captured, newly placed group has size 1 and exactly 1 liberty
    let nextKoPoint = null;
    if (
      captured.length === 1 &&
      ownGroup.stones.length === 1 &&
      ownGroup.liberties.length === 1
    ) {
      nextKoPoint = { x: captured[0].x, y: captured[0].y };
    }

    return {
      legal: true,
      captured,
      nextKoPoint,
      _simGrid: sim,
    };
  }

  _snapshot() {
    return {
      grid: new Uint8Array(this.grid),
      toPlay: this.toPlay,
      koPoint: this.koPoint ? { ...this.koPoint } : null,
      captures: { [BLACK]: this.captures[BLACK], [WHITE]: this.captures[WHITE] },
      lastMove: this.lastMove ? { ...this.lastMove } : null,
      moveCount: this.moveCount,
    };
  }

  _restore(snap) {
    this.grid = new Uint8Array(snap.grid);
    this.toPlay = snap.toPlay;
    this.koPoint = snap.koPoint ? { ...snap.koPoint } : null;
    this.captures = { [BLACK]: snap.captures[BLACK], [WHITE]: snap.captures[WHITE] };
    this.lastMove = snap.lastMove ? { ...snap.lastMove } : null;
    this.moveCount = snap.moveCount;
  }

  /**
   * Play a stone at (x, y). Mutates board on legal move and pushes undo history.
   */
  play(x, y, color = this.toPlay) {
    const check = this.isLegalMove(x, y, color);
    if (!check.legal) {
      return { ok: false, reason: check.reason };
    }

    this._undoStack.push(this._snapshot());
    this._redoStack.length = 0;

    this.grid = check._simGrid;
    this.captures[color] += check.captured.length;
    this.koPoint = check.nextKoPoint;
    this.lastMove = { x, y, color, pass: false };
    this.toPlay = opponentColor(color);
    this.moveCount += 1;

    return {
      ok: true,
      captured: check.captured,
      koPoint: this.koPoint,
    };
  }

  /**
   * Play using GTP string (e.g. "Q16" or "PASS").
   */
  playGtp(gtp, color = this.toPlay) {
    const pt = gtpToXy(gtp, this.size);
    if (!pt) return { ok: false, reason: 'invalid_coord' };
    if (pt.pass) return this.pass(color);
    return this.play(pt.x, pt.y, color);
  }

  /**
   * Play a pass move (clears Ko).
   */
  pass(color = this.toPlay) {
    this._undoStack.push(this._snapshot());
    this._redoStack.length = 0;
    this.koPoint = null;
    this.lastMove = { pass: true, color };
    this.toPlay = opponentColor(color);
    this.moveCount += 1;
    return { ok: true, captured: [], koPoint: null, pass: true };
  }

  canUndo() {
    return this._undoStack.length > 0;
  }

  canRedo() {
    return this._redoStack.length > 0;
  }

  undo() {
    if (this._undoStack.length === 0) return false;
    this._redoStack.push(this._snapshot());
    const prev = this._undoStack.pop();
    this._restore(prev);
    return true;
  }

  redo() {
    if (this._redoStack.length === 0) return false;
    this._undoStack.push(this._snapshot());
    const next = this._redoStack.pop();
    this._restore(next);
    return true;
  }

  clone() {
    const copy = new GoBoard(this.size);
    copy.grid = new Uint8Array(this.grid);
    copy.toPlay = this.toPlay;
    copy.koPoint = this.koPoint ? { ...this.koPoint } : null;
    copy.captures = { [BLACK]: this.captures[BLACK], [WHITE]: this.captures[WHITE] };
    copy.lastMove = this.lastMove ? { ...this.lastMove } : null;
    copy.moveCount = this.moveCount;
    return copy;
  }

  /**
   * Export current stones as { black: [{x,y}...], white: [{x,y}...] }.
   */
  exportStones() {
    const black = [];
    const white = [];
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        const c = this.grid[this._idx(x, y)];
        if (c === BLACK) black.push({ x, y });
        else if (c === WHITE) white.push({ x, y });
      }
    }
    return { black, white };
  }

  /**
   * Load board from setup stones & metadata.
   */
  static fromPosition({ size = 19, setupBlack = [], setupWhite = [], toPlay = BLACK, lastMove = null, koPoint = null }) {
    const board = new GoBoard(size);
    for (const s of setupBlack) {
      const pt = typeof s === 'string' ? gtpToXy(s, size) : s;
      if (pt && !pt.pass) board.setSetupStone(pt.x, pt.y, BLACK);
    }
    for (const s of setupWhite) {
      const pt = typeof s === 'string' ? gtpToXy(s, size) : s;
      if (pt && !pt.pass) board.setSetupStone(pt.x, pt.y, WHITE);
    }
    board.toPlay = toPlay;
    board.lastMove = lastMove ? { ...lastMove } : null;
    board.koPoint = koPoint ? { ...koPoint } : null;
    return board;
  }

  /**
   * Compute a clean local tactical viewport around focal points (and nearby stones).
   * Always returns a square-ish region that snaps cleanly to board edges when close.
   */
  computeBoundingBox(focalPoints = [], margin = 3, minSpan = 9) {
    if (this.size <= 9) {
      return { xMin: 0, yMin: 0, xMax: this.size - 1, yMax: this.size - 1 };
    }

    const pts = [];
    for (const p of focalPoints) {
      if (p && !p.pass && this.inBounds(p.x, p.y)) pts.push(p);
    }

    // If focal points exist, gather nearby stones within radius 5 for tactical context
    if (pts.length > 0) {
      let fxMin = Infinity, fxMax = -Infinity, fyMin = Infinity, fyMax = -Infinity;
      for (const p of pts) {
        if (p.x < fxMin) fxMin = p.x;
        if (p.x > fxMax) fxMax = p.x;
        if (p.y < fyMin) fyMin = p.y;
        if (p.y > fyMax) fyMax = p.y;
      }
      const ctxRadius = 4;
      for (let y = Math.max(0, fyMin - ctxRadius); y <= Math.min(this.size - 1, fyMax + ctxRadius); y++) {
        for (let x = Math.max(0, fxMin - ctxRadius); x <= Math.min(this.size - 1, fxMax + ctxRadius); x++) {
          if (this.get(x, y) !== EMPTY) pts.push({ x, y });
        }
      }
    } else {
      for (let y = 0; y < this.size; y++) {
        for (let x = 0; x < this.size; x++) {
          if (this.get(x, y) !== EMPTY) pts.push({ x, y });
        }
      }
    }

    if (pts.length === 0) {
      return { xMin: 0, yMin: 0, xMax: this.size - 1, yMax: this.size - 1 };
    }

    let xMin = this.size - 1;
    let xMax = 0;
    let yMin = this.size - 1;
    let yMax = 0;
    for (const p of pts) {
      if (p.x < xMin) xMin = p.x;
      if (p.x > xMax) xMax = p.x;
      if (p.y < yMin) yMin = p.y;
      if (p.y > yMax) yMax = p.y;
    }

    xMin = Math.max(0, xMin - margin);
    xMax = Math.min(this.size - 1, xMax + margin);
    yMin = Math.max(0, yMin - margin);
    yMax = Math.min(this.size - 1, yMax + margin);

    // Snap to true board edge if within 2 lines (crucial for real corner/edge reading)
    if (xMin <= 2) xMin = 0;
    if (xMax >= this.size - 3) xMax = this.size - 1;
    if (yMin <= 2) yMin = 0;
    if (yMax >= this.size - 3) yMax = this.size - 1;

    // Ensure at least minSpan intersections in each dimension and balanced aspect ratio
    const spanX = xMax - xMin + 1;
    const spanY = yMax - yMin + 1;
    const targetSpan = Math.min(this.size, Math.max(minSpan, spanX, spanY));

    const expandRange = (lo, hi, target, maxIdx) => {
      let a = lo;
      let b = hi;
      while (b - a + 1 < target) {
        const canLeft = a > 0;
        const canRight = b < maxIdx;
        if (!canLeft && !canRight) break;
        if (canLeft && (!canRight || (lo === 0 ? false : a > maxIdx - b))) {
          a -= 1;
        } else if (canRight) {
          b += 1;
        } else if (canLeft) {
          a -= 1;
        }
      }
      return [a, b];
    };

    [xMin, xMax] = expandRange(xMin, xMax, targetSpan, this.size - 1);
    [yMin, yMax] = expandRange(yMin, yMax, targetSpan, this.size - 1);

    // If cropped region already covers almost entire board, return full board
    if (xMax - xMin + 1 >= this.size - 2 && yMax - yMin + 1 >= this.size - 2) {
      return { xMin: 0, yMin: 0, xMax: this.size - 1, yMax: this.size - 1 };
    }

    return { xMin, yMin, xMax, yMax };
  }
}
