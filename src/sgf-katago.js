/**
 * KifuDrill — Universal SGF & KataGo Analysis Parser + Blunder & Tsumego Extractor
 * Supports:
 *   - Full recursive SGF tree parsing (nested variations, multi-value props, escaped \])
 *   - Lizzie / LizzieYzy LZ / LZOP / LZ2 / LZOP2 properties (exact SGFParser.java conventions)
 *   - KaTrain C[...] comments, KT[...] JSON, and sibling AI variation branches
 *   - Generic KataGo / Sabaki / Chinese comments (WR, Winrate, Score, 胜率, 目数, PV, 变化图)
 *   - Non-analyzed SGF tsumego / tesuji puzzle collections (RIGHT / CORRECT / 正解 / WRONG / 失败)
 */

import {
  GoBoard,
  BLACK,
  WHITE,
  EMPTY,
  opponentColor,
  sgfToXy,
  gtpToXy,
  xyToGtp,
  sgfToColor,
} from './go-engine.js';
import { createInitialCard } from './fsrs.js';

const LIZZIE_WINRATE_SCALE = 100.0; // LizzieYzy writes (int)(wrPercent * 100), i.e. 0..10000 basis points
const DECIMAL_WINRATE_SCALE = 100.0; // KataGo JSON / kata-analyze uses 0..1 decimal winrate
const WINRATE_MIN_PCT = 0.0;
const WINRATE_MAX_PCT = 100.0;
const INTEGER_TOKEN_RE = /^-?\d+$/;
const PLAYOUTS_TOKEN_RE = /^(?:\d+|\d+(?:\.\d+)?[km])$/i;
const FLOAT_TOKEN_RE = /^[+-]?\d+(?:\.\d+)?$/;
const MAX_LZ_HEADER_TRAILING_FLOATS = 4;
const WINRATE_ROUND_FACTOR = 10000; // Preserve 4 decimal places while eliminating IEEE-754 dust (e.g. 0.0045 * 100)

/**
 * Parse a winrate value into a percentage in [0, 100] using explicit format semantics
 * instead of an ambiguous <= 1.0 heuristic:
 *   - 'lizzie-info': LZ line 2 `winrate <val>` — integer 0..10000 (/100), explicit `%` suffix (0..100),
 *                    or float without `%` (0..1 KataGo kata-analyze decimal -> *100; >1 -> 0..100 percent)
 *   - 'lizzie-header': LZ line 1 header winrate — always 0..100 float percent (e.g. 0.45 -> 0.45%)
 *   - 'katago-decimal': KataGo JSON / analysis engine float — always 0..1 decimal (e.g. 0.005 -> 0.50%, 0.50 -> 50.0%)
 *   - 'percent': comment winrate (e.g. "0.45%", "0.80", "99.5%") — always 0..100 percent
 */
export function parseWinrateValue(rawVal, format = 'percent') {
  if (rawVal === null || rawVal === undefined) return null;
  const str = String(rawVal).trim();
  if (!str) return null;

  const clampPct = (v) =>
    Math.round(Math.max(WINRATE_MIN_PCT, Math.min(WINRATE_MAX_PCT, v)) * WINRATE_ROUND_FACTOR) /
    WINRATE_ROUND_FACTOR;

  if (format === 'lizzie-info') {
    if (str.endsWith('%')) {
      const v = parseFloat(str.slice(0, -1));
      return Number.isFinite(v) ? clampPct(v) : null;
    }
    // LizzieYzy BoardData.java writes (int)(winrate * 100) in 0..10000 scale (so "50" = 0.50%, "100" = 1.00%)
    if (INTEGER_TOKEN_RE.test(str)) {
      const v = parseInt(str, 10);
      return Number.isFinite(v) ? clampPct(v / LIZZIE_WINRATE_SCALE) : null;
    }
    const v = parseFloat(str);
    if (!Number.isFinite(v)) return null;
    return clampPct(v >= 0 && v <= 1 ? v * DECIMAL_WINRATE_SCALE : v);
  }

  if (format === 'katago-decimal') {
    if (str.endsWith('%')) {
      const v = parseFloat(str.slice(0, -1));
      return Number.isFinite(v) ? clampPct(v) : null;
    }
    const v = parseFloat(str);
    return Number.isFinite(v) ? clampPct(v * DECIMAL_WINRATE_SCALE) : null;
  }

  // 'lizzie-header' and 'percent': always 0..100 percentage scale
  const cleaned = str.endsWith('%') ? str.slice(0, -1) : str;
  const v = parseFloat(cleaned);
  return Number.isFinite(v) ? clampPct(v) : null;
}

/**
 * Unescape SGF property value (handles \], \\, and soft line breaks).
 */
function unescapeSgfValue(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '\r' && raw[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (next === '\n' || next === '\r') {
        i += 1;
        continue;
      }
      out += next;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Parse SGF text into an array of game tree root nodes.
 * Each node: { props: Record<string, string[]>, children: Node[], parent: Node | null }
 */
export function parseSgf(text) {
  if (!text || typeof text !== 'string') return [];
  const len = text.length;
  let pos = 0;

  function skipWs() {
    while (pos < len && /\s/.test(text[pos])) pos++;
  }

  function parseValue() {
    // Assumes text[pos] === '['
    pos++; // skip '['
    const start = pos;
    while (pos < len) {
      const ch = text[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === ']') {
        const raw = text.slice(start, pos);
        pos++; // skip ']'
        return unescapeSgfValue(raw);
      }
      pos++;
    }
    return unescapeSgfValue(text.slice(start));
  }

  function parseNode() {
    // Assumes text[pos] === ';'
    pos++; // skip ';'
    const props = Object.create(null);
    while (pos < len) {
      skipWs();
      if (pos >= len) break;
      const ch = text[pos];
      if (ch === ';' || ch === '(' || ch === ')') break;

      // Read property identifier (letters/digits, e.g., B, W, AB, LZ, LZ2, LZOP2)
      const idStart = pos;
      while (pos < len && /[A-Za-z0-9_]/.test(text[pos])) pos++;
      const ident = text.slice(idStart, pos).toUpperCase();
      if (!ident) {
        pos++;
        continue;
      }

      skipWs();
      if (pos < len && text[pos] === '[') {
        const values = [];
        while (pos < len) {
          skipWs();
          if (pos < len && text[pos] === '[') {
            values.push(parseValue());
          } else {
            break;
          }
        }
        if (props[ident]) {
          props[ident].push(...values);
        } else {
          props[ident] = values;
        }
      }
    }
    return { props, children: [], parent: null };
  }

  function parseTree(parentNode) {
    // Assumes text[pos] === '('
    pos++; // skip '('
    let current = parentNode;
    let firstNode = null;

    while (pos < len) {
      skipWs();
      if (pos >= len) break;
      const ch = text[pos];
      if (ch === ';') {
        const node = parseNode();
        if (!firstNode) firstNode = node;
        if (current) {
          node.parent = current;
          current.children.push(node);
        }
        current = node;
      } else if (ch === '(') {
        parseTree(current);
      } else if (ch === ')') {
        pos++; // skip ')'
        break;
      } else {
        pos++;
      }
    }
    return firstNode;
  }

  const trees = [];
  while (pos < len) {
    skipWs();
    if (pos >= len) break;
    if (text[pos] === '(') {
      const root = parseTree(null);
      if (root) trees.push(root);
    } else {
      pos++;
    }
  }
  return trees;
}

/**
 * Parse playouts string like "1234", "1.2k", "2.5m".
 */
function parsePlayouts(raw) {
  if (!raw) return 0;
  const s = String(raw).trim().toLowerCase().replace(/,/g, '');
  let mult = 1;
  let numStr = s;
  if (s.endsWith('m')) {
    mult = 1_000_000;
    numStr = s.slice(0, -1);
  } else if (s.endsWith('k')) {
    mult = 1_000;
    numStr = s.slice(0, -1);
  }
  const v = parseFloat(numStr);
  return Number.isFinite(v) && v > 0 ? Math.round(v * mult) : 0;
}

/**
 * Parse Lizzie / LizzieYzy LZ / LZOP / LZ2 / LZOP2 tag content.
 * Matches lizzieyzy-next SGFParser.java conventions:
 *   Line 1: <engineName> <wrHeader> <playouts> [<scoreMean> [<scoreStdev> [<pda>]]]
 *     - wrHeader is (100 - toPlayWinrate), i.e., last mover's winrate %
 *     - scoreMean is from nextToPlay's perspective (points)
 *   Line 2: info move Q16 visits 1200 winrate 5432 [prior ...] [scoreMean 2.1] pv Q16 R14 ... [pvVisits ...] [ownership ...]
 *     - move winrate is scaled x100 (e.g. 5432 = 54.32%) from nextToPlay's perspective
 */
export function parseLizzieTag(content, nextToPlay, boardSize = 19) {
  if (!content || typeof content !== 'string') return null;
  const lines = content.trim().split(/\r?\n/);
  const line1 = lines[0].trim().split(/\s+/);
  if (line1.length < 3) return null;

  // Locate (<wrHeader>, <playouts>, [scoreMean...]) tolerating engine names that contain spaces
  let headerIdx = -1;
  for (let idx = 1; idx <= line1.length - 2; idx++) {
    const wrTok = line1[idx];
    const plTok = line1[idx + 1];
    const wrClean = wrTok.endsWith('%') ? wrTok.slice(0, -1) : wrTok;
    if (!FLOAT_TOKEN_RE.test(wrClean) || !PLAYOUTS_TOKEN_RE.test(plTok)) continue;
    const wrNum = parseFloat(wrClean);
    if (!Number.isFinite(wrNum) || wrNum < WINRATE_MIN_PCT || wrNum > WINRATE_MAX_PCT) continue;
    const rest = line1.slice(idx + 2);
    if (rest.length <= MAX_LZ_HEADER_TRAILING_FLOATS && rest.every((tok) => FLOAT_TOKEN_RE.test(tok))) {
      headerIdx = idx;
      break;
    }
  }
  if (headerIdx === -1) {
    // Fallback for non-standard trailing tokens when engine name is a single token
    const fallbackWr = parseWinrateValue(line1[1], 'lizzie-header');
    if (fallbackWr === null) return null;
    headerIdx = 1;
  }

  const engine = line1.slice(0, headerIdx).join(' ');
  const headerWr = parseWinrateValue(line1[headerIdx], 'lizzie-header');
  const playouts = parsePlayouts(line1[headerIdx + 1]);
  if (headerWr === null) return null;

  // LizzieYzy writes 100 - data.winrate (where data.winrate is nextToPlay's winrate)
  const toPlayWinrate = 100 - headerWr;
  const blackWinrate = nextToPlay === BLACK ? toPlayWinrate : 100 - toPlayWinrate;

  let blackScoreLead = null;
  if (line1.length > headerIdx + 2) {
    const scoreMean = parseFloat(line1[headerIdx + 2]);
    if (Number.isFinite(scoreMean)) {
      blackScoreLead = nextToPlay === BLACK ? scoreMean : -scoreMean;
    }
  }

  const bestMoves = [];
  if (lines.length > 1) {
    let detailLine = lines.slice(1).join(' ');
    const ownIdx = detailLine.indexOf('ownership');
    if (ownIdx !== -1) {
      detailLine = detailLine.slice(0, ownIdx);
    }
    const rawChunks = detailLine.split(/(?:^|\s+)info\s+/).filter((c) => c.trim().length > 0);
    for (const chunk of rawChunks) {
      const tokens = chunk.trim().split(/\s+/);
      let moveGtp = null;
      let visits = 0;
      let moveToPlayWr = null;
      let moveToPlayScore = null;
      let pvGtps = [];

      for (let i = 0; i < tokens.length; i++) {
        const key = tokens[i];
        if (key === 'pv') {
          for (let j = i + 1; j < tokens.length; j++) {
            if (tokens[j] === 'pvVisits' || tokens[j] === 'info') break;
            pvGtps.push(tokens[j]);
          }
          break;
        }
        const val = tokens[i + 1];
        if (val === undefined) break;
        if (key === 'move') {
          moveGtp = val.toUpperCase();
          i++;
        } else if (key === 'visits') {
          visits = parsePlayouts(val);
          i++;
        } else if (key === 'winrate') {
          const parsedWr = parseWinrateValue(val, 'lizzie-info');
          if (parsedWr !== null) {
            moveToPlayWr = parsedWr;
          }
          i++;
        } else if (key === 'scoreMean' || key === 'scoreLead') {
          const s = parseFloat(val);
          if (Number.isFinite(s)) moveToPlayScore = s;
          i++;
        } else {
          i++;
        }
      }

      if (moveGtp) {
        const xy = gtpToXy(moveGtp, boardSize);
        if (xy && !xy.pass) {
          const pvCoords = [];
          const seq = pvGtps.length > 0 ? pvGtps : [moveGtp];
          for (const g of seq) {
            const pt = gtpToXy(g, boardSize);
            if (!pt || pt.pass) break;
            pvCoords.push({ x: pt.x, y: pt.y, gtp: xyToGtp(pt.x, pt.y, boardSize) });
          }
          bestMoves.push({
            x: xy.x,
            y: xy.y,
            gtp: xyToGtp(xy.x, xy.y, boardSize),
            visits,
            toPlayWinrate: moveToPlayWr,
            blackWinrate:
              moveToPlayWr != null
                ? nextToPlay === BLACK
                  ? moveToPlayWr
                  : 100 - moveToPlayWr
                : null,
            toPlayScore: moveToPlayScore,
            blackScoreLead:
              moveToPlayScore != null
                ? nextToPlay === BLACK
                  ? moveToPlayScore
                  : -moveToPlayScore
                : null,
            pv: pvCoords,
          });
        }
      }
    }
  }

  return {
    source: 'lizzie',
    engine,
    playouts,
    blackWinrate,
    blackScoreLead,
    bestMoves,
    lzBestMoves: bestMoves,
    commentBestMoves: [],
    pointLoss: null,
    topMoveHint: bestMoves.length > 0 ? bestMoves[0] : null,
  };
}

/**
 * Parse KaTrain / KataGo / Sabaki / Chinese comments for winrate, scoreLead, pointLoss, topMove, and PV.
 */
export function parseCommentEval(comment, moverColor, nextToPlay, boardSize = 19) {
  if (!comment || typeof comment !== 'string') return null;

  let blackWinrate = null;
  let blackScoreLead = null;
  let pointLoss = null;
  let topMoveGtp = null;
  let pvGtps = [];

  // 1. Winrate patterns:
  //    "Winrate: B 54.3%" / "Winrate: W 61.2%" / "Winrate: 52.3%"
  //    "WR: 61.2%" / "黑胜率: 61.2%" / "白胜率: 38.8%" / "黑棋胜率 61.2%" / "胜率: 42.1%"
  const explicitSideWr = /(?:Winrate|WR)\s*[:：]?\s*([BW])\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(comment);
  const zhBlackWr = /黑(?:棋)?\s*胜率\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*%?/.exec(comment);
  const zhWhiteWr = /白(?:棋)?\s*胜率\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*%?/.exec(comment);
  const genericWr = /(?:Winrate|WR|胜率)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*%?/i.exec(comment);

  if (explicitSideWr) {
    const side = explicitSideWr[1].toUpperCase();
    const val = parseWinrateValue(explicitSideWr[2], 'percent');
    if (val !== null) {
      blackWinrate = side === 'B' ? val : 100 - val;
    }
  } else if (zhBlackWr) {
    const val = parseWinrateValue(zhBlackWr[1], 'percent');
    if (val !== null) blackWinrate = val;
  } else if (zhWhiteWr) {
    const val = parseWinrateValue(zhWhiteWr[1], 'percent');
    if (val !== null) blackWinrate = 100 - val;
  } else if (genericWr) {
    const val = parseWinrateValue(genericWr[1], 'percent');
    if (val !== null) {
      // Ambiguous generic winrate: if comment starts with "W " or "白", interpret as White;
      // otherwise default to Black perspective (standard KataGo/Sabaki convention).
      if (/^\s*(?:白|W\b)/i.test(comment)) {
        blackWinrate = 100 - val;
      } else {
        blackWinrate = val;
      }
    }
  }

  // 2. ScoreLead patterns:
  //    "Score: B+2.4" / "Score: W+1.8" / "B+2.4" / "W+3.1"
  //    "Score: -3.5" / "目数: -3.5" / "黑领先 2.4" / "白领先 3.1"
  const bwScore = /(?:Score|Lead|目数|贴目后)?\s*[:：]?\s*([BW])\s*\+\s*(\d+(?:\.\d+)?)/i.exec(comment);
  const zhBlackScore = /黑(?:棋)?领先\s*[:：]?\s*([+-]?\d+(?:\.\d+)?)/.exec(comment);
  const zhWhiteScore = /白(?:棋)?领先\s*[:：]?\s*([+-]?\d+(?:\.\d+)?)/.exec(comment);
  const genericScore = /(?:Score|ScoreLead|目数|领先目数)\s*[:：]?\s*([+-]?\d+(?:\.\d+)?)/i.exec(comment);

  if (bwScore) {
    const side = bwScore[1].toUpperCase();
    const val = parseFloat(bwScore[2]);
    if (Number.isFinite(val)) {
      blackScoreLead = side === 'B' ? val : -val;
    }
  } else if (zhBlackScore) {
    const val = parseFloat(zhBlackScore[1]);
    if (Number.isFinite(val)) blackScoreLead = val;
  } else if (zhWhiteScore) {
    const val = parseFloat(zhWhiteScore[1]);
    if (Number.isFinite(val)) blackScoreLead = -val;
  } else if (genericScore) {
    const val = parseFloat(genericScore[1]);
    if (Number.isFinite(val)) blackScoreLead = val;
  }

  // 3. Explicit point loss (KaTrain style):
  //    "Estimated point loss: 4.8" / "lost 4.8 pts" / "lost 4.8 points" / "亏损 4.8 目"
  const lossMatch =
    /(?:Estimated point loss|point loss|lost|亏损|损失)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:pts|points|目)?/i.exec(
      comment
    );
  if (lossMatch) {
    const v = parseFloat(lossMatch[1]);
    if (Number.isFinite(v)) pointLoss = v;
  }

  // 4. Recommended top move:
  //    "Predicted top move was R14" / "Best move: R14" / "Top move: R14" / "推荐: R14" / "AI最佳: R14"
  const topMoveMatch =
    /(?:Predicted top move was|Best move|Top move|AI推荐|AI最佳|推荐|最佳)\s*[:：]?\s*([A-HJ-T]\d{1,2})/i.exec(
      comment
    );
  if (topMoveMatch) {
    topMoveGtp = topMoveMatch[1].toUpperCase();
  }

  // 5. PV sequence:
  //    "PV: Q16 R14 Q14 ..." / "变化图: Q16 R14 ..."
  const pvMatch = /(?:PV|变化图|参考图)\s*[:：]\s*([A-HJ-T]\d{1,2}(?:[\s,→>-]+[A-HJ-T]\d{1,2})*)/i.exec(
    comment
  );
  if (pvMatch) {
    pvGtps = pvMatch[1]
      .split(/[\s,→>-]+/)
      .map((t) => t.trim().toUpperCase())
      .filter((t) => /^[A-HJ-T]\d{1,2}$/.test(t));
  }

  if (
    blackWinrate === null &&
    blackScoreLead === null &&
    pointLoss === null &&
    !topMoveGtp &&
    pvGtps.length === 0
  ) {
    return null;
  }

  const bestMoves = [];
  const leadMove = topMoveGtp || (pvGtps.length > 0 ? pvGtps[0] : null);
  if (leadMove) {
    const xy = gtpToXy(leadMove, boardSize);
    if (xy && !xy.pass) {
      const seq = pvGtps.length > 0 && pvGtps[0] === leadMove ? pvGtps : [leadMove, ...pvGtps.filter((g, idx) => idx > 0 || g !== leadMove)];
      const pvCoords = [];
      for (const g of seq) {
        const pt = gtpToXy(g, boardSize);
        if (!pt || pt.pass) break;
        pvCoords.push({ x: pt.x, y: pt.y, gtp: xyToGtp(pt.x, pt.y, boardSize) });
      }
      bestMoves.push({
        x: xy.x,
        y: xy.y,
        gtp: xyToGtp(xy.x, xy.y, boardSize),
        visits: 0,
        blackWinrate: null,
        blackScoreLead: null,
        pv: pvCoords,
      });
    }
  }

  return {
    source: 'comment',
    engine: 'KataGo',
    playouts: 0,
    blackWinrate,
    blackScoreLead,
    pointLoss,
    bestMoves,
    lzBestMoves: [],
    commentBestMoves: bestMoves,
    topMoveHint: bestMoves.length > 0 ? bestMoves[0] : null,
  };
}

/**
 * Parse plain JSON KT[...] tag (KataGo analysis engine JSON with 0..1 decimal winrates).
 * Silently returns null for base64/gzip binary KaTrain KT tags.
 */
export function parseKataGoJsonTag(content, nextToPlay, boardSize = 19) {
  if (!content || typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (!trimmed.startsWith('{')) return null;

  let data;
  try {
    data = JSON.parse(trimmed);
  } catch (_) {
    return null;
  }
  if (!data || typeof data !== 'object') return null;

  const rootInfo = data.rootInfo && typeof data.rootInfo === 'object' ? data.rootInfo : data;
  let blackWinrate = null;
  if (rootInfo.blackWinrate != null) {
    blackWinrate = parseWinrateValue(rootInfo.blackWinrate, 'katago-decimal');
  } else if (rootInfo.winrate != null) {
    const toPlayWr = parseWinrateValue(rootInfo.winrate, 'katago-decimal');
    if (toPlayWr !== null) {
      blackWinrate = nextToPlay === BLACK ? toPlayWr : 100 - toPlayWr;
    }
  }

  let blackScoreLead = null;
  if (typeof rootInfo.blackScoreLead === 'number' && Number.isFinite(rootInfo.blackScoreLead)) {
    blackScoreLead = rootInfo.blackScoreLead;
  } else if (typeof rootInfo.scoreLead === 'number' && Number.isFinite(rootInfo.scoreLead)) {
    blackScoreLead = nextToPlay === BLACK ? rootInfo.scoreLead : -rootInfo.scoreLead;
  }

  const bestMoves = [];
  if (Array.isArray(data.moveInfos)) {
    for (const mi of data.moveInfos) {
      if (!mi || !mi.move) continue;
      const xy = gtpToXy(String(mi.move).toUpperCase(), boardSize);
      if (!xy || xy.pass) continue;
      const mWr = parseWinrateValue(mi.winrate, 'katago-decimal');
      const mScore = typeof mi.scoreLead === 'number' && Number.isFinite(mi.scoreLead) ? mi.scoreLead : null;
      const pvRaw = Array.isArray(mi.pv) && mi.pv.length > 0 ? mi.pv : [mi.move];
      const pvCoords = [];
      for (const g of pvRaw) {
        const pt = gtpToXy(String(g).toUpperCase(), boardSize);
        if (!pt || pt.pass) break;
        pvCoords.push({ x: pt.x, y: pt.y, gtp: xyToGtp(pt.x, pt.y, boardSize) });
      }
      bestMoves.push({
        x: xy.x,
        y: xy.y,
        gtp: xyToGtp(xy.x, xy.y, boardSize),
        visits: Number(mi.visits) || 0,
        toPlayWinrate: mWr,
        blackWinrate: mWr != null ? (nextToPlay === BLACK ? mWr : 100 - mWr) : null,
        toPlayScore: mScore,
        blackScoreLead: mScore != null ? (nextToPlay === BLACK ? mScore : -mScore) : null,
        pv: pvCoords,
      });
    }
  }

  if (blackWinrate === null && blackScoreLead === null && bestMoves.length === 0) return null;

  return {
    source: 'katago-json',
    engine: 'KataGo',
    playouts: Number(rootInfo.visits) || 0,
    blackWinrate,
    blackScoreLead,
    pointLoss: null,
    bestMoves,
    lzBestMoves: bestMoves,
    commentBestMoves: [],
    topMoveHint: bestMoves.length > 0 ? bestMoves[0] : null,
  };
}

/**
 * Parse combined KataGo / LizzieYzy / KaTrain evaluation attached to an SGF node.
 */
export function parseNodeEval(node, moverColor, nextToPlay, boardSize = 19) {
  if (!node || !node.props) return null;
  const props = node.props;

  // Priority 1: LizzieYzy LZ / LZOP / LZ2 / LZOP2 tags (candidates belong to nextToPlay)
  const lzVal =
    (props.LZ && props.LZ[0]) ||
    (props.LZOP && props.LZOP[0]) ||
    (props.LZ2 && props.LZ2[0]) ||
    (props.LZOP2 && props.LZOP2[0]);
  const lzEval = lzVal ? parseLizzieTag(lzVal, nextToPlay, boardSize) : null;

  // Priority 2: Plain JSON KT (KataGo JSON analysis; candidates belong to nextToPlay)
  const ktVal = props.KT && props.KT[0];
  const engineEval = lzEval || (ktVal ? parseKataGoJsonTag(ktVal, nextToPlay, boardSize) : null);

  // Priority 3: KaTrain / KataGo / Sabaki C[...] comment (top-move hints belong to moverColor)
  const comment = props.C ? props.C.join('\n') : '';
  const commentEval = parseCommentEval(comment, moverColor, nextToPlay, boardSize);

  if (!engineEval && !commentEval) return null;
  if (engineEval && !commentEval) return engineEval;
  if (!engineEval && commentEval) return commentEval;

  // Keep engine nextToPlay candidates (lzBestMoves) strictly separated from
  // comment moverColor recommendations (commentBestMoves) so opponent refutations never mix into player answers.
  return {
    source: engineEval.source,
    engine: engineEval.engine || commentEval.engine,
    playouts: engineEval.playouts || commentEval.playouts,
    blackWinrate: engineEval.blackWinrate ?? commentEval.blackWinrate,
    blackScoreLead: engineEval.blackScoreLead ?? commentEval.blackScoreLead,
    pointLoss: commentEval.pointLoss,
    bestMoves: engineEval.bestMoves.length > 0 ? engineEval.bestMoves : commentEval.bestMoves,
    lzBestMoves: engineEval.lzBestMoves || [],
    commentBestMoves: commentEval.commentBestMoves || [],
    topMoveHint: engineEval.topMoveHint || commentEval.topMoveHint,
  };
}

/**
 * Extract the move on an SGF node (B or W). Returns { color, x, y, pass } or null.
 */
function getNodeMove(node, boardSize) {
  if (!node || !node.props) return null;
  if (node.props.B && node.props.B.length > 0) {
    const pt = sgfToXy(node.props.B[0], boardSize);
    if (!pt) return null;
    return pt.pass ? { color: BLACK, pass: true } : { color: BLACK, x: pt.x, y: pt.y, pass: false };
  }
  if (node.props.W && node.props.W.length > 0) {
    const pt = sgfToXy(node.props.W[0], boardSize);
    if (!pt) return null;
    return pt.pass ? { color: WHITE, pass: true } : { color: WHITE, x: pt.x, y: pt.y, pass: false };
  }
  return null;
}

/**
 * Apply AB / AW / AE setup stones from a node onto board.
 */
function applySetupProps(board, node) {
  if (!node || !node.props) return;
  const applyList = (list, color) => {
    if (!list) return;
    for (const val of list) {
      // Support compressed point lists like "aa:cc"
      if (val.includes(':')) {
        const [p1, p2] = val.split(':');
        const a = sgfToXy(p1, board.size);
        const b = sgfToXy(p2, board.size);
        if (a && b && !a.pass && !b.pass) {
          for (let x = Math.min(a.x, b.x); x <= Math.max(a.x, b.x); x++) {
            for (let y = Math.min(a.y, b.y); y <= Math.max(a.y, b.y); y++) {
              board.setSetupStone(x, y, color);
            }
          }
        }
      } else {
        const pt = sgfToXy(val, board.size);
        if (pt && !pt.pass) board.setSetupStone(pt.x, pt.y, color);
      }
    }
  };
  applyList(node.props.AB, BLACK);
  applyList(node.props.AW, WHITE);
  applyList(node.props.AE, EMPTY);
}

/**
 * Validate a candidate PV move sequence on a cloned board; truncate at first illegal move.
 */
function sanitizeLegalPv(boardBefore, startColor, rawCoords) {
  const sim = boardBefore.clone();
  sim.toPlay = startColor;
  const valid = [];
  let curColor = startColor;
  for (const pt of rawCoords) {
    if (!pt || pt.pass) break;
    const res = sim.play(pt.x, pt.y, curColor);
    if (!res.ok) break;
    valid.push({
      x: pt.x,
      y: pt.y,
      gtp: xyToGtp(pt.x, pt.y, sim.size),
      color: curColor,
    });
    curColor = opponentColor(curColor);
    if (valid.length >= 12) break;
  }
  return valid;
}

/**
 * Extract a linear move list from an SGF variation branch starting at `branchNode`.
 */
function extractBranchSequence(branchNode, boardSize, maxLen = 12) {
  const seq = [];
  let cur = branchNode;
  while (cur && seq.length < maxLen) {
    const mv = getNodeMove(cur, boardSize);
    if (!mv || mv.pass) break;
    seq.push({ x: mv.x, y: mv.y, gtp: xyToGtp(mv.x, mv.y, boardSize), color: mv.color });
    cur = cur.children[0] || null;
  }
  return seq;
}

/**
 * Check if a comment signals a WRONG / failure variation (for tsumego).
 */
function isWrongComment(comment, props = {}) {
  if (props.BM || props.WV) return true;
  if (!comment) return false;
  return /\b(?:WRONG|FAIL|BAD|FAILURE|INCORRECT)\b|(?:错误|失败|不行|恶手|俗手)/i.test(comment);
}

/**
 * Check if a comment signals a RIGHT / correct solution (for tsumego).
 */
function isRightComment(comment, props = {}) {
  if (props.TE || props.GB || props.GW) return true;
  if (!comment) return false;
  return /\b(?:RIGHT|CORRECT|SOLVED|GOOD|TESUJI)\b|(?:正解|正确|好手|手筋|妙手)/i.test(comment);
}

function getGameInfo(root, sourceName = '') {
  const p = root.props || {};
  const size = Math.min(19, Math.max(5, parseInt((p.SZ && p.SZ[0]) || '19', 10) || 19));
  return {
    boardSize: size,
    pb: (p.PB && p.PB[0]) || 'Black',
    pw: (p.PW && p.PW[0]) || 'White',
    re: (p.RE && p.RE[0]) || '',
    km: (p.KM && p.KM[0]) || '7.5',
    date: (p.DT && p.DT[0]) || '',
    gn: (p.GN && p.GN[0]) || '',
    source: sourceName || (p.AP && p.AP[0]) || 'SGF',
  };
}

/**
 * Automatically extract KataGo / LizzieYzy / KaTrain blunders from an SGF string or parsed tree.
 */
export function extractBlunders(sgfInput, options = {}) {
  const {
    minWinrateDrop = 8.0,
    minScoreDrop = 3.0,
    side = 'both', // 'both' | 'B' | 'W'
    maxBlunders = 50,
    sourceName = '',
    now = Date.now(),
  } = options;

  const trees = typeof sgfInput === 'string' ? parseSgf(sgfInput) : Array.isArray(sgfInput) ? sgfInput : [sgfInput];
  const drills = [];

  for (let tIdx = 0; tIdx < trees.length; tIdx++) {
    const root = trees[tIdx];
    if (!root) continue;
    const info = getGameInfo(root, sourceName);
    const board = new GoBoard(info.boardSize);
    applySetupProps(board, root);

    // Determine initial toPlay
    let initColor = BLACK;
    if (root.props.PL && root.props.PL[0]) {
      initColor = sgfToColor(root.props.PL[0]) || BLACK;
    } else if (root.children[0]) {
      const firstMv = getNodeMove(root.children[0], info.boardSize);
      if (firstMv) initColor = firstMv.color;
    }
    board.toPlay = initColor;

    let prevNode = root;
    let prevEval = parseNodeEval(root, EMPTY, initColor, info.boardSize);
    let moveNumber = 0;

    // Walk main line (children[0])
    while (prevNode.children.length > 0 && drills.length < maxBlunders) {
      const curNode = prevNode.children[0];
      const mv = getNodeMove(curNode, info.boardSize);
      if (!mv) {
        applySetupProps(board, curNode);
        prevNode = curNode;
        prevEval = parseNodeEval(curNode, EMPTY, board.toPlay, info.boardSize) || prevEval;
        continue;
      }

      moveNumber += 1;
      const moverColor = mv.color;
      const nextToPlay = opponentColor(moverColor);

      // Snapshot board BEFORE the move
      const boardBefore = board.clone();
      boardBefore.toPlay = moverColor;

      // Apply move to main board
      if (mv.pass) {
        board.pass(moverColor);
      } else {
        const res = board.play(mv.x, mv.y, moverColor);
        if (!res.ok) {
          // Force setup if SGF contains a non-standard/corrupted move so we don't crash
          board.setSetupStone(mv.x, mv.y, moverColor);
          board.lastMove = { x: mv.x, y: mv.y, color: moverColor, pass: false };
          board.toPlay = nextToPlay;
        }
      }
      applySetupProps(board, curNode);

      const curEval = parseNodeEval(curNode, moverColor, nextToPlay, info.boardSize);

      // Side filter
      const sideMatches =
        side === 'both' ||
        (side === 'B' && moverColor === BLACK) ||
        (side === 'W' && moverColor === WHITE);

      if (!mv.pass && sideMatches && (curEval || prevEval)) {
        const sign = moverColor === BLACK ? 1 : -1;

        // Compute mover's winrate drop & score drop
        let wrBefore = null;
        let wrAfter = null;
        let wrDrop = 0;

        if (prevEval && prevEval.blackWinrate != null && curEval && curEval.blackWinrate != null) {
          wrBefore = moverColor === BLACK ? prevEval.blackWinrate : 100 - prevEval.blackWinrate;
          wrAfter = moverColor === BLACK ? curEval.blackWinrate : 100 - curEval.blackWinrate;
          wrDrop = Math.max(0, wrBefore - wrAfter);
        } else if (
          prevEval &&
          prevEval.lzBestMoves &&
          prevEval.lzBestMoves.length > 0 &&
          prevEval.lzBestMoves[0].blackWinrate != null &&
          curEval &&
          curEval.blackWinrate != null
        ) {
          const bWr = prevEval.lzBestMoves[0].blackWinrate;
          wrBefore = moverColor === BLACK ? bWr : 100 - bWr;
          wrAfter = moverColor === BLACK ? curEval.blackWinrate : 100 - curEval.blackWinrate;
          wrDrop = Math.max(0, wrBefore - wrAfter);
        }

        let scoreBefore = null;
        let scoreAfter = null;
        let scoreDrop = 0;

        if (prevEval && prevEval.blackScoreLead != null && curEval && curEval.blackScoreLead != null) {
          scoreBefore = sign * prevEval.blackScoreLead;
          scoreAfter = sign * curEval.blackScoreLead;
          scoreDrop = Math.max(0, scoreBefore - scoreAfter);
        }
        if (curEval && curEval.pointLoss != null && curEval.pointLoss > scoreDrop) {
          scoreDrop = curEval.pointLoss;
          if (scoreAfter != null && scoreBefore === null) {
            scoreBefore = scoreAfter + scoreDrop;
          }
        }

        const isBlunder = wrDrop >= minWinrateDrop || scoreDrop >= minScoreDrop;

        if (isBlunder) {
          // Gather AI candidate best moves for moverColor (on boardBefore) from:
          // (a) prevEval.lzBestMoves (Lizzie LZ/LZOP or KataGo JSON on prevNode — strictly nextToPlay === moverColor)
          // (b) curEval.commentBestMoves (KaTrain comment "Predicted top move was X" / "PV: ..." on curNode — moverColor)
          // (c) Alternative SGF sibling variations on prevNode (prevNode.children[1..k])
          // NEVER mix curEval.lzBestMoves here: curNode's LZ tag holds the OPPONENT's refutation moves after the blunder!
          const candidates = [];

          if (prevEval && prevEval.lzBestMoves && prevEval.lzBestMoves.length > 0) {
            for (const bm of prevEval.lzBestMoves) {
              candidates.push({ ...bm, from: 'lz' });
            }
          }
          if (curEval && curEval.commentBestMoves && curEval.commentBestMoves.length > 0) {
            for (const bm of curEval.commentBestMoves) {
              if (!candidates.some((c) => c.x === bm.x && c.y === bm.y)) {
                candidates.push({ ...bm, from: 'comment' });
              }
            }
          }
          if (prevNode.children.length > 1) {
            for (let cIdx = 1; cIdx < prevNode.children.length; cIdx++) {
              const altNode = prevNode.children[cIdx];
              const altMv = getNodeMove(altNode, info.boardSize);
              if (
                altMv &&
                !altMv.pass &&
                altMv.color === moverColor &&
                !(altMv.x === mv.x && altMv.y === mv.y) &&
                !isWrongComment(altNode.props.C ? altNode.props.C.join('\n') : '', altNode.props)
              ) {
                const seq = extractBranchSequence(altNode, info.boardSize);
                if (!candidates.some((c) => c.x === altMv.x && c.y === altMv.y)) {
                  candidates.push({
                    x: altMv.x,
                    y: altMv.y,
                    gtp: xyToGtp(altMv.x, altMv.y, info.boardSize),
                    visits: 0,
                    blackWinrate: null,
                    blackScoreLead: null,
                    pv: seq,
                    from: 'variation',
                  });
                }
              }
            }
          }

          // Filter to legal moves on boardBefore
          const legalCandidates = candidates.filter((c) => boardBefore.isLegalMove(c.x, c.y, moverColor).legal);

          // Skip if we have no best move or if the played move IS the top move
          if (
            legalCandidates.length > 0 &&
            !(legalCandidates[0].x === mv.x && legalCandidates[0].y === mv.y)
          ) {
            const top = legalCandidates[0];
            // Accept top move plus any secondary AI candidate within 1.5% WR / 0.8 pts of top
            const acceptedMoves = [{ x: top.x, y: top.y, gtp: top.gtp }];
            for (let k = 1; k < Math.min(legalCandidates.length, 4); k++) {
              const alt = legalCandidates[k];
              if (alt.x === mv.x && alt.y === mv.y) continue;
              const wrClose =
                top.blackWinrate != null &&
                alt.blackWinrate != null &&
                Math.abs(top.blackWinrate - alt.blackWinrate) <= 1.5;
              const scoreClose =
                top.blackScoreLead != null &&
                alt.blackScoreLead != null &&
                Math.abs(top.blackScoreLead - alt.blackScoreLead) <= 0.8;
              if (wrClose || scoreClose) {
                acceptedMoves.push({ x: alt.x, y: alt.y, gtp: alt.gtp });
              }
            }

            const pv = sanitizeLegalPv(
              boardBefore,
              moverColor,
              top.pv && top.pv.length > 0 ? top.pv : [{ x: top.x, y: top.y }]
            );

            // Extract opponent's top punishment/refutation move from curNode's LZ tag (played on post-blunder board)
            let refutationMove = null;
            if (curEval && curEval.lzBestMoves && curEval.lzBestMoves.length > 0) {
              for (const oppBm of curEval.lzBestMoves) {
                if (board.isLegalMove(oppBm.x, oppBm.y, nextToPlay).legal) {
                  const refPv = sanitizeLegalPv(
                    board,
                    nextToPlay,
                    oppBm.pv && oppBm.pv.length > 0 ? oppBm.pv : [{ x: oppBm.x, y: oppBm.y }]
                  );
                  refutationMove = {
                    x: oppBm.x,
                    y: oppBm.y,
                    gtp: oppBm.gtp,
                    color: nextToPlay,
                    pv: refPv,
                  };
                  break;
                }
              }
            }

            const blunderGtp = xyToGtp(mv.x, mv.y, info.boardSize);
            const { black: setupBlack, white: setupWhite } = boardBefore.exportStones();
            const focalPts = [
              { x: mv.x, y: mv.y },
              { x: top.x, y: top.y },
              ...pv.slice(0, 5),
            ];
            const viewport = boardBefore.computeBoundingBox(focalPts, 3, 9);
            const isFull =
              viewport.xMin === 0 &&
              viewport.yMin === 0 &&
              viewport.xMax === info.boardSize - 1 &&
              viewport.yMax === info.boardSize - 1;

            const sideZh = moverColor === BLACK ? '黑' : '白';
            const sideEn = moverColor === BLACK ? 'Black' : 'White';
            const lossSummaryZh = [
              wrDrop > 0 ? `胜率 -${wrDrop.toFixed(1)}%` : '',
              scoreDrop > 0 ? `亏损 ${scoreDrop.toFixed(1)} 目` : '',
            ]
              .filter(Boolean)
              .join(' · ');
            const lossSummaryEn = [
              wrDrop > 0 ? `WR -${wrDrop.toFixed(1)}%` : '',
              scoreDrop > 0 ? `-${scoreDrop.toFixed(1)} pts` : '',
            ]
              .filter(Boolean)
              .join(' · ');

            drills.push({
              id: `sgf-${now}-${tIdx}-m${moveNumber}-${blunderGtp}`,
              title: `第 ${moveNumber} 手实战恶手 (${sideZh} ${blunderGtp} → ${top.gtp})`,
              titleEn: `Move ${moveNumber} Blunder (${sideEn} ${blunderGtp} → ${top.gtp})`,
              category: '实战恶手',
              categoryEn: 'Game Blunder',
              categoryGroup: 'blunder',
              difficulty: scoreDrop >= 8 || wrDrop >= 20 ? '高危恶手' : '中盘失误',
              difficultyEn: scoreDrop >= 8 || wrDrop >= 20 ? 'Major Blunder' : 'Mistake',
              boardSize: info.boardSize,
              toPlay: moverColor,
              setupBlack,
              setupWhite,
              lastMove: boardBefore.lastMove ? { ...boardBefore.lastMove } : null,
              koPoint: boardBefore.koPoint ? { ...boardBefore.koPoint } : null,
              blunderMove: {
                x: mv.x,
                y: mv.y,
                gtp: blunderGtp,
                wrAfter: wrAfter != null ? Number(wrAfter.toFixed(1)) : null,
                scoreAfter: scoreAfter != null ? Number(scoreAfter.toFixed(1)) : null,
                wrDrop: Number(wrDrop.toFixed(1)),
                scoreDrop: Number(scoreDrop.toFixed(1)),
              },
              bestMove: {
                x: top.x,
                y: top.y,
                gtp: top.gtp,
                wrBefore: wrBefore != null ? Number(wrBefore.toFixed(1)) : null,
                scoreBefore: scoreBefore != null ? Number(scoreBefore.toFixed(1)) : null,
              },
              acceptedMoves,
              refutationMove,
              pv,
              moveNumber,
              gameInfo: info,
              explanation: `实战第 ${moveNumber} 手${sideZh}落子 ${blunderGtp}（${lossSummaryZh}）。AI 推荐最佳选点为 ${top.gtp}${
                pv.length > 1 ? `，参考变化：${pv.map((p) => p.gtp).join(' → ')}` : ''
              }。`,
              explanationEn: `In the game, ${sideEn} played ${blunderGtp} on move ${moveNumber} (${lossSummaryEn}). KataGo recommends ${top.gtp}${
                pv.length > 1 ? ` (PV: ${pv.map((p) => p.gtp).join(' → ')})` : ''
              }.`,
              defaultZoom: isFull ? 'full' : 'local',
              viewport,
              origin: 'sgf-blunder',
              fsrs: createInitialCard(now),
            });
          }
        }
      }

      prevNode = curNode;
      prevEval = curEval;
    }
  }

  return drills;
}

/**
 * Extract classic tsumego / tesuji puzzles from non-analyzed SGF collections.
 * Looks for AB/AW setup + variations marked RIGHT/CORRECT/正解 or main line vs WRONG/失败 branches.
 */
export function extractTsumegoPuzzles(sgfInput, options = {}) {
  const { sourceName = '', now = Date.now(), maxPuzzles = 50 } = options;
  const trees = typeof sgfInput === 'string' ? parseSgf(sgfInput) : Array.isArray(sgfInput) ? sgfInput : [sgfInput];
  const drills = [];

  for (let tIdx = 0; tIdx < trees.length && drills.length < maxPuzzles; tIdx++) {
    const root = trees[tIdx];
    if (!root) continue;
    const info = getGameInfo(root, sourceName);
    const board = new GoBoard(info.boardSize);
    applySetupProps(board, root);

    // Must have at least 1 child variation with a move
    if (root.children.length === 0) continue;

    let toPlay = BLACK;
    if (root.props.PL && root.props.PL[0]) {
      toPlay = sgfToColor(root.props.PL[0]) || BLACK;
    } else {
      const firstMv = getNodeMove(root.children[0], info.boardSize);
      if (firstMv) toPlay = firstMv.color;
    }
    board.toPlay = toPlay;

    // Classify branches by scanning subtree comments/markers
    const hasRightInSubtree = (node) => {
      const c = node.props.C ? node.props.C.join('\n') : '';
      if (isRightComment(c, node.props)) return true;
      return node.children.some(hasRightInSubtree);
    };
    const hasWrongInSubtree = (node) => {
      const c = node.props.C ? node.props.C.join('\n') : '';
      if (isWrongComment(c, node.props)) return true;
      return node.children.some(hasWrongInSubtree);
    };

    const rightBranches = [];
    const wrongBranches = [];
    for (const child of root.children) {
      const mv = getNodeMove(child, info.boardSize);
      if (!mv || mv.pass || mv.color !== toPlay) continue;
      if (!board.isLegalMove(mv.x, mv.y, toPlay).legal) continue;
      const right = hasRightInSubtree(child);
      const wrong = hasWrongInSubtree(child);
      if (right && !wrong) {
        rightBranches.push(child);
      } else if (wrong && !right) {
        wrongBranches.push(child);
      }
    }

    // Fallback: if no explicit RIGHT marker, treat first child as solution when there is at least one WRONG branch or AB/AW setup
    if (rightBranches.length === 0) {
      const hasSetup = Boolean((root.props.AB && root.props.AB.length) || (root.props.AW && root.props.AW.length));
      if (hasSetup || wrongBranches.length > 0) {
        const first = root.children[0];
        const mv = getNodeMove(first, info.boardSize);
        if (mv && !mv.pass && mv.color === toPlay && board.isLegalMove(mv.x, mv.y, toPlay).legal) {
          rightBranches.push(first);
        }
      }
    }

    if (rightBranches.length === 0) continue;

    const bestBranch = rightBranches[0];
    const bestMv = getNodeMove(bestBranch, info.boardSize);
    const bestGtp = xyToGtp(bestMv.x, bestMv.y, info.boardSize);
    const rawPv = extractBranchSequence(bestBranch, info.boardSize);
    const pv = sanitizeLegalPv(board, toPlay, rawPv);

    const acceptedMoves = rightBranches.map((br) => {
      const m = getNodeMove(br, info.boardSize);
      return { x: m.x, y: m.y, gtp: xyToGtp(m.x, m.y, info.boardSize) };
    });

    let blunderMove = null;
    if (wrongBranches.length > 0) {
      const wm = getNodeMove(wrongBranches[0], info.boardSize);
      blunderMove = {
        x: wm.x,
        y: wm.y,
        gtp: xyToGtp(wm.x, wm.y, info.boardSize),
        wrAfter: null,
        scoreAfter: null,
        wrDrop: 25.0,
        scoreDrop: 10.0,
      };
    }

    const { black: setupBlack, white: setupWhite } = board.exportStones();
    const focalPts = [{ x: bestMv.x, y: bestMv.y }, ...pv.slice(0, 6)];
    if (blunderMove) focalPts.push({ x: blunderMove.x, y: blunderMove.y });
    const viewport = board.computeBoundingBox(focalPts, 3, 9);
    const isFull =
      viewport.xMin === 0 &&
      viewport.yMin === 0 &&
      viewport.xMax === info.boardSize - 1 &&
      viewport.yMax === info.boardSize - 1;

    const rootComment = root.props.C ? root.props.C.join(' ').trim() : '';
    const titleBase = info.gn || `SGF 诘棋 #${tIdx + 1}`;
    const sideZh = toPlay === BLACK ? '黑先' : '白先';
    const sideEn = toPlay === BLACK ? 'Black to play' : 'White to play';

    drills.push({
      id: `tsumego-${now}-${tIdx}-${bestGtp}`,
      title: `${titleBase} (${sideZh})`,
      titleEn: `${info.gn || `SGF Tsumego #${tIdx + 1}`} (${sideEn})`,
      category: '死活手筋',
      categoryEn: 'Tsumego / Tesuji',
      categoryGroup: 'life_death',
      difficulty: '题库导入',
      difficultyEn: 'Imported',
      boardSize: info.boardSize,
      toPlay,
      setupBlack,
      setupWhite,
      lastMove: null,
      koPoint: null,
      blunderMove,
      bestMove: {
        x: bestMv.x,
        y: bestMv.y,
        gtp: bestGtp,
        wrBefore: null,
        scoreBefore: null,
      },
      acceptedMoves,
      pv,
      moveNumber: 1,
      gameInfo: info,
      explanation:
        rootComment ||
        `正解第一手为 ${bestGtp}${pv.length > 1 ? `，后续变化：${pv.map((p) => p.gtp).join(' → ')}` : ''}。`,
      explanationEn:
        rootComment ||
        `Correct first move is ${bestGtp}${pv.length > 1 ? ` (Solution: ${pv.map((p) => p.gtp).join(' → ')})` : ''}.`,
      defaultZoom: isFull ? 'full' : 'local',
      viewport,
      origin: 'sgf-tsumego',
      fsrs: createInitialCard(now),
    });
  }

  return drills;
}

/**
 * Smart universal importer: runs KataGo blunder extraction first;
 * if zero blunders found and SGF looks like a tsumego collection, automatically extracts tsumego puzzles!
 */
export function importSgfSmart(sgfText, options = {}) {
  const mode = options.mode || 'auto'; // 'auto' | 'blunder' | 'tsumego'
  if (mode === 'tsumego') {
    const puzzles = extractTsumegoPuzzles(sgfText, options);
    return { mode: 'tsumego', drills: puzzles };
  }
  const blunders = extractBlunders(sgfText, options);
  if (blunders.length > 0 || mode === 'blunder') {
    return { mode: 'blunder', drills: blunders };
  }
  const puzzles = extractTsumegoPuzzles(sgfText, options);
  return { mode: puzzles.length > 0 ? 'tsumego' : 'blunder', drills: puzzles };
}

/**
 * Extract valid SGF game text from raw clipboard text (handles BOM, surrounding whitespace,
 * or accidental surrounding lines before `(;` / after `)`).
 */
export function extractSgfFromClipboardText(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { ok: false, sgf: '', treeCount: 0, reason: 'empty' };
  }
  const cleaned = (rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText).trim();
  if (!cleaned) {
    return { ok: false, sgf: '', treeCount: 0, reason: 'empty' };
  }

  const startIdx = cleaned.search(/\(\s*;/);
  if (startIdx === -1) {
    return { ok: false, sgf: '', treeCount: 0, reason: 'not_sgf' };
  }
  const endIdx = cleaned.lastIndexOf(')');
  const candidate = endIdx > startIdx ? cleaned.slice(startIdx, endIdx + 1) : cleaned.slice(startIdx);

  const trees = parseSgf(candidate);
  const hasRealContent = trees.some(
    (root) => root && (Object.keys(root.props || {}).length > 0 || (root.children && root.children.length > 0))
  );
  if (!hasRealContent) {
    return { ok: false, sgf: '', treeCount: 0, reason: 'not_sgf' };
  }
  return { ok: true, sgf: candidate, treeCount: trees.length, reason: null };
}

/**
 * Fast predicate checking whether clipboard text contains a valid SGF game/puzzle tree.
 */
export function isLikelySgfText(rawText) {
  return extractSgfFromClipboardText(rawText).ok;
}

/**
 * Parse raw clipboard SGF text into ready-to-stage KifuDrill items.
 */
export function parseClipboardSgf(rawText, options = {}) {
  const extracted = extractSgfFromClipboardText(rawText);
  if (!extracted.ok) {
    return { ok: false, reason: extracted.reason, mode: null, drills: [], sgf: '' };
  }
  const res = importSgfSmart(extracted.sgf, {
    ...options,
    sourceName: options.sourceName || 'Clipboard.sgf',
  });
  return {
    ok: true,
    reason: null,
    mode: res.mode,
    drills: res.drills,
    sgf: extracted.sgf,
  };
}

export const DEFAULT_LIZZIEYZY_ENDPOINT = 'http://127.0.0.1:8080/api/current.sgf';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Strictly validate a LizzieYzy WebBoard endpoint URL.
 * Only permits loopback http(s) endpoints (127.0.0.1 / localhost / [::1]) with no embedded credentials,
 * rejecting any external host, LAN IP, non-HTTP scheme, or spoofed domain.
 */
export function validateLizzieYzyEndpoint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, reason: 'empty' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, reason: 'malformed_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_scheme' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_forbidden' };
  }
  const host = (parsed.hostname || '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return { ok: false, reason: 'non_loopback_host' };
  }
  return {
    ok: true,
    url: parsed.toString(),
    host,
    port: parsed.port || (parsed.protocol === 'https:' ? '443' : '80'),
    reason: null,
  };
}

/**
 * Fetch the live SGF from a local LizzieYzy WebBoard server (Patch #4: GET /api/current.sgf).
 */
export async function fetchLizzieYzySgf(endpointUrl, options = {}) {
  const { fetchImpl = globalThis.fetch, timeoutMs = 4500 } = options;
  const check = validateLizzieYzyEndpoint(endpointUrl);
  if (!check.ok) {
    return { ok: false, errorType: 'invalid_url', reason: check.reason, sgf: '', treeCount: 0 };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, errorType: 'no_fetch', reason: 'fetch_unavailable', sgf: '', treeCount: 0 };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(check.url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        errorType: 'http_error',
        status: res ? res.status : 0,
        url: check.url,
        sgf: '',
        treeCount: 0,
      };
    }
    const text = await res.text();
    const extracted = extractSgfFromClipboardText(text);
    if (!extracted.ok) {
      return {
        ok: false,
        errorType: 'invalid_sgf',
        url: check.url,
        sgf: '',
        treeCount: 0,
      };
    }
    return {
      ok: true,
      errorType: null,
      url: check.url,
      sgf: extracted.sgf,
      treeCount: extracted.treeCount,
    };
  } catch (err) {
    return {
      ok: false,
      errorType: err && err.name === 'AbortError' ? 'timeout' : 'network_error',
      url: check.url,
      message: err ? String(err.message || err) : 'network_error',
      sgf: '',
      treeCount: 0,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Built-in realistic LizzieYzy + KataGo analyzed 19x19 sample SGF
 * so users can test instant blunder extraction with one click.
 */
export const SAMPLE_KATAGO_SGF = `(;GM[1]FF[4]CA[UTF-8]SZ[19]KM[7.5]PB[KifuPlayer 3D]PW[FoxOpponent 3D]RE[W+R]DT[2026-11-28]AP[LizzieYzy:2.5.4]
;B[pd]LZ[KataGo 48.2 800 -0.4 11.2
info move D16 visits 320 winrate 5180 scoreMean 0.4 pv D16 D4 Q4]
;W[dd]LZ[KataGo 51.6 800 0.3 11.0
info move Q4 visits 350 winrate 4840 scoreMean -0.3 pv Q4 D4 C6]
;B[pq]LZ[KataGo 48.5 800 -0.3 10.8
info move D4 visits 340 winrate 5150 scoreMean 0.3 pv D4 F3 C6]
;W[dp]LZ[KataGo 51.4 800 0.3 10.9
info move Q14 visits 280 winrate 4860 scoreMean -0.3 pv Q14 O17 Q17]
;B[fq]LZ[KataGo 48.8 800 -0.2 10.7
info move C6 visits 410 winrate 5120 scoreMean 0.2 pv C6 D8 Q14]
;W[cn]LZ[KataGo 51.0 800 0.2 10.6
info move D3 visits 390 winrate 4900 scoreMean -0.2 pv D3 C3 E3 C5]
;B[jp]LZ[KataGo 49.0 800 -0.2 10.5
info move R14 visits 420 winrate 5100 scoreMean 0.2 pv R14 O17 Q17]
;W[qf]LZ[KataGo 51.1 900 0.2 10.4
info move O17 visits 620 winrate 4920 scoreMean -0.1 pv O17 R16 Q15 R15 Q14]
;B[qh]C[Winrate: B 34.8% | Score: W+4.9 | Estimated point loss: 4.8]LZ[KataGo 34.8 900 4.9 10.2
info move R17 visits 710 winrate 6520 scoreMean 4.9 pv R17 Q17 R16 P17]
;W[qc]LZ[KataGo 64.9 950 -4.8 10.1
info move Q17 visits 680 winrate 3510 scoreMean -4.8 pv Q17 R16 P17 P16 O17]
;B[pc]LZ[KataGo 35.4 900 4.7 10.0
info move R16 visits 740 winrate 6460 scoreMean 4.7 pv R16 P17 P16 O17 O16]
;W[qd]LZ[KataGo 64.4 920 -4.6 9.9
info move P17 visits 690 winrate 3560 scoreMean -4.6 pv P17 P16 O17 O16 N17]
;B[pe]LZ[KataGo 35.8 950 4.5 9.8
info move R18 visits 780 winrate 6420 scoreMean 4.5 pv R18 R14 Q14 R13]
;W[rb]LZ[KataGo 64.0 900 -4.4 9.7
info move Q14 visits 700 winrate 3600 scoreMean -4.4 pv Q14 R13 Q13 R15]
;B[qe]C[Winrate: B 21.5% | Score: W+9.2 | Estimated point loss: 4.8]LZ[KataGo 21.5 950 9.2 9.5
info move R15 visits 810 winrate 7850 scoreMean 9.2 pv R15 R14 S15 S14]
;W[rf]LZ[KataGo 78.2 900 -9.1 9.4
info move Q14 visits 600 winrate 2180 scoreMean -9.1 pv Q14 R14 S15]
)`;
