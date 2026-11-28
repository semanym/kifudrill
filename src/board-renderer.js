/**
 * KifuDrill — High-Craft HiDPI Kaya-Wood Goban Canvas Renderer
 * Features:
 *   - Warm kaya wood base (#DCB35C) with deterministic organic wood-grain texture
 *   - Full-board or Local Tactical Zoom viewport (true board edges vs open cropped edges)
 *   - Realistic shaded slate (black) & clamshell (white) stones with drop shadows
 *   - GTP coordinates (A-T skipping I, 1-19), hoshi star points, hover ghost stone
 *   - Last-move marker, blunder X marker, AI best-move ring, hint zone glow, PV move numbers
 */

import { BLACK, WHITE, EMPTY, GTP_COLUMNS, getStarPoints } from './go-engine.js';

export class GobanRenderer {
  constructor(canvas, onIntersectionClick) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onIntersectionClick = onIntersectionClick;

    this.board = null;
    this.viewport = null; // { xMin, yMin, xMax, yMax }
    this.hoverPt = null; // { x, y } | null
    this.overlays = {
      hintLevel: 0, // 0 = none, 1 = zone glow, 2 = exact best point
      bestMove: null, // { x, y }
      showBestMarker: false,
      blunderMove: null, // { x, y }
      showBlunderMarker: false,
      pvNumbers: [], // [{ x, y, num, color }]
      interactive: true,
    };

    // Cached layout metrics for hit-testing
    this._metrics = null;
    this._grainCanvas = null;

    this._bindEvents();
  }

  _bindEvents() {
    this.canvas.addEventListener('mousemove', (e) => {
      if (!this.overlays.interactive || !this.board) return;
      const pt = this._clientToBoard(e.clientX, e.clientY);
      const changed =
        (pt === null) !== (this.hoverPt === null) ||
        (pt && this.hoverPt && (pt.x !== this.hoverPt.x || pt.y !== this.hoverPt.y));
      if (changed) {
        this.hoverPt = pt;
        this.render();
      }
    });

    this.canvas.addEventListener('mouseleave', () => {
      if (this.hoverPt !== null) {
        this.hoverPt = null;
        this.render();
      }
    });

    this.canvas.addEventListener('click', (e) => {
      if (!this.overlays.interactive || !this.board) return;
      const pt = this._clientToBoard(e.clientX, e.clientY);
      if (pt && this.onIntersectionClick) {
        this.onIntersectionClick(pt.x, pt.y);
      }
    });
  }

  setState({ board, viewport, overlays }) {
    if (board !== undefined) this.board = board;
    if (viewport !== undefined) this.viewport = viewport;
    if (overlays !== undefined) {
      this.overlays = { ...this.overlays, ...overlays };
    }
    this.render();
  }

  _clientToBoard(clientX, clientY) {
    if (!this._metrics || !this.board) return null;
    const rect = this.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const { originX, originY, cell, xMin, yMin, xMax, yMax } = this._metrics;

    const gx = Math.round((px - originX) / cell) + xMin;
    const gy = Math.round((py - originY) / cell) + yMin;
    if (gx < xMin || gx > xMax || gy < yMin || gy > yMax) return null;

    // Require pointer within 0.46 * cell of intersection
    const ix = originX + (gx - xMin) * cell;
    const iy = originY + (gy - yMin) * cell;
    const dist = Math.hypot(px - ix, py - iy);
    if (dist > cell * 0.48) return null;

    return { x: gx, y: gy };
  }

  _ensureWoodTexture(width, height) {
    if (
      this._grainCanvas &&
      this._grainCanvas.width === width &&
      this._grainCanvas.height === height
    ) {
      return this._grainCanvas;
    }

    const off = document.createElement('canvas');
    off.width = width;
    off.height = height;
    const g = off.getContext('2d');

    // Warm kaya-wood base gradient (#E4BE6D -> #DCB35C -> #CFA047)
    const grad = g.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#E5C070');
    grad.addColorStop(0.5, '#DCB35C');
    grad.addColorStop(1, '#CFA049');
    g.fillStyle = grad;
    g.fillRect(0, 0, width, height);

    // Organic horizontal wood grain streaks (subtle & warm)
    g.save();
    for (let i = 0; i < 65; i++) {
      const yBase = (i / 65) * height;
      const alpha = 0.028 + ((i * 37) % 10) * 0.003;
      g.strokeStyle = i % 2 === 0 ? `rgba(116, 76, 20, ${alpha})` : `rgba(255, 238, 194, ${alpha * 0.85})`;
      g.lineWidth = 0.8 + ((i * 17) % 3) * 0.7;
      g.beginPath();
      for (let x = 0; x <= width; x += 24) {
        const wave =
          Math.sin(x * 0.007 + i * 0.45) * 3.5 +
          Math.sin(x * 0.019 - i * 0.22) * 1.4;
        if (x === 0) g.moveTo(x, yBase + wave);
        else g.lineTo(x, yBase + wave);
      }
      g.stroke();
    }
    g.restore();

    // Subtle wooden edge highlight & vignette
    const vignette = g.createRadialGradient(
      width * 0.45,
      height * 0.42,
      width * 0.15,
      width * 0.5,
      height * 0.5,
      width * 0.72
    );
    vignette.addColorStop(0, 'rgba(255, 248, 224, 0.08)');
    vignette.addColorStop(1, 'rgba(92, 58, 14, 0.14)');
    g.fillStyle = vignette;
    g.fillRect(0, 0, width, height);

    this._grainCanvas = off;
    return off;
  }

  render() {
    if (!this.board || !this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const cssSize = Math.max(260, Math.floor(Math.min(rect.width || 560, rect.height || rect.width || 560)));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (this.canvas.width !== Math.round(cssSize * dpr) || this.canvas.height !== Math.round(cssSize * dpr)) {
      this.canvas.width = Math.round(cssSize * dpr);
      this.canvas.height = Math.round(cssSize * dpr);
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);

    const size = this.board.size;
    const vp = this.viewport || { xMin: 0, yMin: 0, xMax: size - 1, yMax: size - 1 };
    const cols = vp.xMax - vp.xMin + 1;
    const rows = vp.yMax - vp.yMin + 1;
    const span = Math.max(cols, rows);

    // Coordinate margin around grid (generous enough for 2-digit 19x19 coords + cropped line stub)
    const pad = Math.max(36, Math.min(50, cssSize * 0.082));
    const usable = cssSize - pad * 2;
    const cell = usable / Math.max(1, span - 1);

    // Center grid when cols !== rows
    const gridW = (cols - 1) * cell;
    const gridH = (rows - 1) * cell;
    const originX = (cssSize - gridW) / 2;
    const originY = (cssSize - gridH) / 2;

    this._metrics = { originX, originY, cell, xMin: vp.xMin, yMin: vp.yMin, xMax: vp.xMax, yMax: vp.yMax };

    const toPx = (x, y) => ({
      px: originX + (x - vp.xMin) * cell,
      py: originY + (y - vp.yMin) * cell,
    });

    // 1. Kaya wood board background
    const wood = this._ensureWoodTexture(Math.round(cssSize), Math.round(cssSize));
    ctx.drawImage(wood, 0, 0, cssSize, cssSize);

    // Subtle inset bevel frame
    ctx.strokeStyle = 'rgba(92, 60, 18, 0.35)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, cssSize - 2, cssSize - 2);

    // 2. Grid lines (extend a crisp stub past cropped internal edges to indicate board continuation)
    const extLeft = vp.xMin > 0 ? Math.min(14, cell * 0.24) : 0;
    const extRight = vp.xMax < size - 1 ? Math.min(14, cell * 0.24) : 0;
    const extTop = vp.yMin > 0 ? Math.min(14, cell * 0.24) : 0;
    const extBottom = vp.yMax < size - 1 ? Math.min(14, cell * 0.24) : 0;

    ctx.strokeStyle = 'rgba(34, 24, 12, 0.82)';
    ctx.lineCap = 'butt';

    // Vertical lines
    for (let x = vp.xMin; x <= vp.xMax; x++) {
      const px = Math.round(originX + (x - vp.xMin) * cell) + 0.5;
      const isEdge = x === 0 || x === size - 1;
      ctx.lineWidth = isEdge ? 1.55 : 0.95;
      ctx.beginPath();
      ctx.moveTo(px, originY - extTop);
      ctx.lineTo(px, originY + gridH + extBottom);
      ctx.stroke();
    }

    // Horizontal lines
    for (let y = vp.yMin; y <= vp.yMax; y++) {
      const py = Math.round(originY + (y - vp.yMin) * cell) + 0.5;
      const isEdge = y === 0 || y === size - 1;
      ctx.lineWidth = isEdge ? 1.55 : 0.95;
      ctx.beginPath();
      ctx.moveTo(originX - extLeft, py);
      ctx.lineTo(originX + gridW + extRight, py);
      ctx.stroke();
    }

    // 3. Hoshi star points
    const stars = getStarPoints(size);
    const starRadius = Math.max(2.6, Math.min(4.4, cell * 0.1));
    ctx.fillStyle = '#22180C';
    for (const s of stars) {
      if (s.x < vp.xMin || s.x > vp.xMax || s.y < vp.yMin || s.y > vp.yMax) continue;
      const { px, py } = toPx(s.x, s.y);
      ctx.beginPath();
      ctx.arc(px, py, starRadius, 0, Math.PI * 2);
      ctx.fill();
    }

    // 4. GTP coordinate labels (A-T skipping I, 1-19)
    const coordFontSize = Math.max(9.5, Math.min(12.5, cell * 0.33));
    ctx.font = `600 ${coordFontSize}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif`;
    ctx.fillStyle = 'rgba(56, 38, 16, 0.78)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const topLabelY = Math.max(12, (originY - extTop) * 0.5);
    const botLabelY = Math.min(cssSize - 12, originY + gridH + extBottom + (cssSize - (originY + gridH + extBottom)) * 0.5);
    const leftLabelX = Math.max(14, (originX - extLeft) * 0.5);
    const rightLabelX = Math.min(cssSize - 14, originX + gridW + extRight + (cssSize - (originX + gridW + extRight)) * 0.5);

    for (let x = vp.xMin; x <= vp.xMax; x++) {
      const px = originX + (x - vp.xMin) * cell;
      const ch = GTP_COLUMNS[x] || '';
      ctx.fillText(ch, px, topLabelY);
      ctx.fillText(ch, px, botLabelY);
    }
    for (let y = vp.yMin; y <= vp.yMax; y++) {
      const py = originY + (y - vp.yMin) * cell;
      const num = String(size - y);
      ctx.fillText(num, leftLabelX, py);
      ctx.fillText(num, rightLabelX, py);
    }

    // 5. Hint Level 1: Tactical region glow around best move (before drawing stones so stones stay crisp!)
    if (this.overlays.hintLevel === 1 && this.overlays.bestMove) {
      const bm = this.overlays.bestMove;
      if (bm.x >= vp.xMin && bm.x <= vp.xMax && bm.y >= vp.yMin && bm.y <= vp.yMax) {
        const { px, py } = toPx(bm.x, bm.y);
        const rad = cell * 1.95;
        const glow = ctx.createRadialGradient(px, py, cell * 0.15, px, py, rad);
        glow.addColorStop(0, 'rgba(47, 122, 82, 0.34)');
        glow.addColorStop(0.55, 'rgba(47, 122, 82, 0.16)');
        glow.addColorStop(1, 'rgba(47, 122, 82, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 6. Stones (Slate Black & Clamshell White)
    const stoneR = cell * 0.465;
    for (let y = vp.yMin; y <= vp.yMax; y++) {
      for (let x = vp.xMin; x <= vp.xMax; x++) {
        const c = this.board.get(x, y);
        if (c === EMPTY) continue;
        const { px, py } = toPx(x, y);
        this._drawStone(ctx, px, py, stoneR, c, 1.0);
      }
    }

    // 7. Hover Ghost Stone (only on empty legal intersections)
    if (this.overlays.interactive && this.hoverPt) {
      const { x, y } = this.hoverPt;
      if (this.board.get(x, y) === EMPTY) {
        const { px, py } = toPx(x, y);
        const legal = this.board.isLegalMove(x, y, this.board.toPlay).legal;
        if (legal) {
          this._drawStone(ctx, px, py, stoneR, this.board.toPlay, 0.42);
        } else {
          // Subtle forbidden X indicator for Ko/suicide
          ctx.save();
          ctx.strokeStyle = 'rgba(200, 75, 49, 0.72)';
          ctx.lineWidth = 2;
          const s = stoneR * 0.38;
          ctx.beginPath();
          ctx.moveTo(px - s, py - s);
          ctx.lineTo(px + s, py + s);
          ctx.moveTo(px + s, py - s);
          ctx.lineTo(px - s, py + s);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 8. PV move numbers (drawn on top of stones!)
    const pvMap = new Map();
    if (this.overlays.pvNumbers && this.overlays.pvNumbers.length > 0) {
      for (const item of this.overlays.pvNumbers) {
        pvMap.set(`${item.x},${item.y}`, item);
      }
      const numFont = Math.max(10, Math.min(16, stoneR * 0.92));
      ctx.font = `700 ${numFont}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const item of pvMap.values()) {
        if (item.x < vp.xMin || item.x > vp.xMax || item.y < vp.yMin || item.y > vp.yMax) continue;
        if (this.board.get(item.x, item.y) === EMPTY) continue;
        const { px, py } = toPx(item.x, item.y);
        ctx.fillStyle = item.color === BLACK ? '#FAF6EE' : '#1E1A15';
        ctx.fillText(String(item.num), px, py + 0.5);
      }
    }

    // 9. Last-move marker ring (when not covered by a PV number)
    const lm = this.board.lastMove;
    if (lm && !lm.pass && lm.x >= vp.xMin && lm.x <= vp.xMax && lm.y >= vp.yMin && lm.y <= vp.yMax) {
      const stoneAtLm = this.board.get(lm.x, lm.y);
      if (stoneAtLm !== EMPTY && !pvMap.has(`${lm.x},${lm.y}`)) {
        const { px, py } = toPx(lm.x, lm.y);
        ctx.strokeStyle = stoneAtLm === BLACK ? 'rgba(252, 248, 240, 0.9)' : 'rgba(28, 22, 16, 0.85)';
        ctx.lineWidth = Math.max(1.6, stoneR * 0.12);
        ctx.beginPath();
        ctx.arc(px, py, stoneR * 0.44, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 10. Hint Level 2 or Solved Best-Move ring (Matcha Jade)
    if ((this.overlays.hintLevel >= 2 || this.overlays.showBestMarker) && this.overlays.bestMove) {
      const bm = this.overlays.bestMove;
      if (bm.x >= vp.xMin && bm.x <= vp.xMax && bm.y >= vp.yMin && bm.y <= vp.yMax) {
        const { px, py } = toPx(bm.x, bm.y);
        ctx.save();
        ctx.strokeStyle = '#2F7A52';
        ctx.fillStyle = 'rgba(47, 122, 82, 0.18)';
        ctx.lineWidth = Math.max(2.2, stoneR * 0.15);
        ctx.beginPath();
        ctx.arc(px, py, stoneR * 0.62, 0, Math.PI * 2);
        if (this.board.get(bm.x, bm.y) === EMPTY) ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // 11. Original Game Blunder marker (Vermilion X)
    if (this.overlays.showBlunderMarker && this.overlays.blunderMove) {
      const bl = this.overlays.blunderMove;
      if (bl.x >= vp.xMin && bl.x <= vp.xMax && bl.y >= vp.yMin && bl.y <= vp.yMax) {
        const { px, py } = toPx(bl.x, bl.y);
        ctx.save();
        const isStoneHere = this.board.get(bl.x, bl.y) !== EMPTY;
        if (!isStoneHere) {
          ctx.fillStyle = 'rgba(200, 75, 49, 0.16)';
          ctx.beginPath();
          ctx.arc(px, py, stoneR * 0.64, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.strokeStyle = '#C84B31';
        ctx.lineWidth = Math.max(2.4, stoneR * 0.17);
        ctx.lineCap = 'round';
        const d = stoneR * 0.36;
        ctx.beginPath();
        ctx.moveTo(px - d, py - d);
        ctx.lineTo(px + d, py + d);
        ctx.moveTo(px + d, py - d);
        ctx.lineTo(px - d, py + d);
        ctx.stroke();
        ctx.restore();
      }
    }

    ctx.restore();
  }

  _drawStone(ctx, px, py, r, color, alpha = 1.0) {
    ctx.save();
    ctx.globalAlpha = alpha;

    // Soft cast shadow on kaya wood
    if (alpha > 0.6) {
      ctx.fillStyle = 'rgba(32, 20, 6, 0.30)';
      ctx.beginPath();
      ctx.arc(px + r * 0.08, py + r * 0.12, r * 1.01, 0, Math.PI * 2);
      ctx.fill();
    }

    if (color === BLACK) {
      // Nachiguro slate black stone: matte deep charcoal with soft top-left sheen
      const grad = ctx.createRadialGradient(
        px - r * 0.32,
        py - r * 0.34,
        r * 0.08,
        px,
        py,
        r
      );
      grad.addColorStop(0, '#5A5A5E');
      grad.addColorStop(0.28, '#28282C');
      grad.addColorStop(0.78, '#131316');
      grad.addColorStop(1, '#08080A');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Hamaguri clamshell white stone: warm ivory-pearl with subtle shading
      const grad = ctx.createRadialGradient(
        px - r * 0.3,
        py - r * 0.32,
        r * 0.08,
        px + r * 0.12,
        py + r * 0.14,
        r * 1.05
      );
      grad.addColorStop(0, '#FFFFFF');
      grad.addColorStop(0.52, '#F7F3EA');
      grad.addColorStop(0.84, '#E4DDD0');
      grad.addColorStop(1, '#C5BCB0');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();

      // Delicate stone rim definition
      ctx.strokeStyle = 'rgba(128, 114, 96, 0.35)';
      ctx.lineWidth = 0.75;
      ctx.stroke();
    }

    ctx.restore();
  }
}
