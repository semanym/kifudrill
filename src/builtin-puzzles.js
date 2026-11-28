/**
 * KifuDrill v2.0 — 30 Curated, Rules-Verified Weiqi Drills
 * Core 12 drills (#1-#12) live here; 18 additional drills (#13-#30) live in builtin-puzzles-extra.js.
 * Categories: life_death (死活/打劫), tesuji (手筋), shape (棋形), endgame (官子), blunder (实战恶手/布局).
 */

import { GoBoard, BLACK, WHITE, opponentColor, gtpToXy, xyToGtp } from './go-engine.js';
import { createInitialCard } from './fsrs.js';
import { RAW_EXTRA_BUILTIN_SPECS } from './builtin-puzzles-extra.js';

export const DRILL_CATEGORIES = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'life_death', zh: '死活', en: 'Life & Death' },
  { id: 'tesuji', zh: '手筋', en: 'Tesuji' },
  { id: 'shape', zh: '棋形', en: 'Shape' },
  { id: 'endgame', zh: '官子', en: 'Endgame' },
  { id: 'blunder', zh: '实战恶手', en: 'Blunders' },
];

export function inferCategoryGroup(drill) {
  if (!drill) return 'blunder';
  if (drill.categoryGroup) return drill.categoryGroup;
  if (drill.origin === 'sgf-blunder') return 'blunder';
  if (drill.origin === 'sgf-tsumego') return 'life_death';
  const text = `${drill.category || ''} ${drill.categoryEn || ''}`.toLowerCase();
  if (/死活|劫|life|death|ko|tsumego/.test(text)) return 'life_death';
  if (/官子|endgame|yose/.test(text)) return 'endgame';
  if (/棋形|中盘棋理|shape|middlegame/.test(text)) return 'shape';
  if (/恶手|布局|blunder|opening/.test(text)) return 'blunder';
  return 'tesuji';
}

function buildDrill(spec) {
  const size = spec.boardSize;
  const toPlay = spec.toPlay ?? BLACK;

  const parseList = (arr) =>
    (arr || []).map((g) => {
      const pt = gtpToXy(g, size);
      if (!pt || pt.pass) throw new Error(`Invalid setup coord "${g}" in ${spec.id}`);
      return { x: pt.x, y: pt.y };
    });

  const setupBlack = parseList(spec.setupBlack);
  const setupWhite = parseList(spec.setupWhite);
  const lastMove = spec.lastMove
    ? (() => {
        const pt = gtpToXy(spec.lastMove.gtp, size);
        return { x: pt.x, y: pt.y, color: spec.lastMove.color, pass: false };
      })()
    : null;

  const bestPt = gtpToXy(spec.bestMove.gtp, size);
  const blunderPt = gtpToXy(spec.blunderMove.gtp, size);
  const acceptedMoves = (spec.acceptedMoves || [spec.bestMove.gtp]).map((g) => {
    const pt = gtpToXy(g, size);
    return { x: pt.x, y: pt.y, gtp: xyToGtp(pt.x, pt.y, size) };
  });

  const pv = [];
  let c = toPlay;
  for (const g of spec.pv) {
    const pt = gtpToXy(g, size);
    pv.push({ x: pt.x, y: pt.y, gtp: xyToGtp(pt.x, pt.y, size), color: c });
    c = opponentColor(c);
  }

  const board = GoBoard.fromPosition({ size, setupBlack, setupWhite, toPlay, lastMove });
  const viewport = spec.viewport || board.computeBoundingBox([bestPt, blunderPt, ...pv.slice(0, 5)], 3, 9);
  const isFull = viewport.xMin === 0 && viewport.yMin === 0 && viewport.xMax === size - 1 && viewport.yMax === size - 1;

  return {
    id: spec.id,
    title: spec.title,
    titleEn: spec.titleEn,
    category: spec.category,
    categoryEn: spec.categoryEn,
    categoryGroup: spec.categoryGroup || inferCategoryGroup(spec),
    difficulty: spec.difficulty,
    difficultyEn: spec.difficultyEn,
    boardSize: size,
    toPlay,
    setupBlack,
    setupWhite,
    lastMove,
    koPoint: null,
    blunderMove: {
      x: blunderPt.x,
      y: blunderPt.y,
      gtp: xyToGtp(blunderPt.x, blunderPt.y, size),
      wrAfter: spec.blunderMove.wrAfter,
      scoreAfter: spec.blunderMove.scoreAfter,
      wrDrop: spec.blunderMove.wrDrop,
      scoreDrop: spec.blunderMove.scoreDrop,
    },
    bestMove: {
      x: bestPt.x,
      y: bestPt.y,
      gtp: xyToGtp(bestPt.x, bestPt.y, size),
      wrBefore: spec.bestMove.wrBefore,
      scoreBefore: spec.bestMove.scoreBefore,
    },
    acceptedMoves,
    pv,
    moveNumber: spec.moveNumber || 1,
    gameInfo: spec.gameInfo || { pb: 'KifuDrill 内置精选', pw: 'KataGo 校验', re: '', km: '7.5', source: 'Built-in' },
    explanation: spec.explanation,
    explanationEn: spec.explanationEn,
    defaultZoom: isFull ? 'full' : 'local',
    viewport,
    origin: 'builtin',
    fsrs: createInitialCard(0),
  };
}

const RAW_BUILTIN_SPECS = [
  // 1. Net / Geta (9x9)
  {
    id: 'builtin-01-geta-net',
    title: '枷吃：隔空罩住断子',
    titleEn: 'Net (Geta): Capture the Cutting Stone',
    category: '枷吃', categoryEn: 'Net (Geta)', categoryGroup: 'tesuji',
    difficulty: '基础手筋', difficultyEn: 'Fundamental',
    boardSize: 9, toPlay: BLACK,
    setupBlack: ['D5', 'E4', 'D6', 'F4'],
    setupWhite: ['E5', 'H5', 'E8'],
    lastMove: { gtp: 'E5', color: WHITE },
    blunderMove: { gtp: 'E6', wrAfter: 29.4, scoreAfter: -4.2, wrDrop: 38.6, scoreDrop: 10.5 },
    bestMove: { gtp: 'F6', wrBefore: 68.0, scoreBefore: 6.3 },
    pv: ['F6', 'F5', 'G5', 'E6', 'E7'],
    moveNumber: 15,
    explanation: '实战直接 E6 打吃是典型俗手，白 F5 长出后即可联络 H5 逃出生天。黑 F6 飞枷（门吃/枷吃）封锁全部退路：白若 F5 冲则黑 G5 挡，白 E6 再黑 E7 净吃三子。',
    explanationEn: 'Direct atari at E6 lets White extend to F5 and link up with H5. The loose net (geta) at F6 seals every escape route: W F5, B G5, W E6, B E7 captures cleanly.',
  },
  // 2. Snapback / Uttegaeshi (9x9)
  {
    id: 'builtin-02-snapback',
    title: '倒扑：先弃一子反提五子',
    titleEn: 'Snapback (Uttegaeshi): Sacrifice One to Capture Five',
    category: '倒扑', categoryEn: 'Snapback', categoryGroup: 'tesuji',
    difficulty: '基础手筋', difficultyEn: 'Fundamental',
    boardSize: 9, toPlay: BLACK,
    setupBlack: ['D9', 'D8', 'C7', 'D7', 'C6', 'A7', 'A6'],
    setupWhite: ['A9', 'B9', 'C9', 'C8', 'B7', 'B6', 'B5'],
    lastMove: { gtp: 'B7', color: WHITE },
    blunderMove: { gtp: 'A8', wrAfter: 18.2, scoreAfter: -7.8, wrDrop: 66.3, scoreDrop: 18.4 },
    bestMove: { gtp: 'B8', wrBefore: 84.5, scoreBefore: 10.6 },
    pv: ['B8', 'A8', 'B8'],
    moveNumber: 23,
    explanation: '实战 A8 顺手打吃是大恶手，白 B8 接上后角上四子瞬间与外围 B7 联络成活。正解黑 B8 扑入：白被迫 A8 提一子后五子只剩一气（非打劫），黑 B8 立即反提全歼角白！',
    explanationEn: 'Ordinary atari at A8 lets White connect at B8 to the outside group. Throw-in at B8 forces W A8 to capture one stone, leaving 5 White stones in self-atari—not a Ko—so B B8 snaps back and captures all 5.',
  },
  // 3. Ladder / Shicho (19x19)
  {
    id: 'builtin-03-ladder',
    title: '征子方向：切勿放虎归山',
    titleEn: 'Ladder (Shicho): Atari from the Correct Side',
    category: '征子', categoryEn: 'Ladder', categoryGroup: 'tesuji',
    difficulty: '基础手筋', difficultyEn: 'Fundamental',
    boardSize: 19, toPlay: BLACK,
    setupBlack: ['P16', 'Q15', 'Q14', 'N15', 'M15'],
    setupWhite: ['P15', 'O16', 'N16', 'O17'],
    lastMove: { gtp: 'P15', color: WHITE },
    blunderMove: { gtp: 'P14', wrAfter: 34.0, scoreAfter: -3.5, wrDrop: 24.5, scoreDrop: 7.4 },
    bestMove: { gtp: 'O15', wrBefore: 58.5, scoreBefore: 3.9 },
    pv: ['O15', 'P14', 'P13', 'O14', 'N14', 'O13', 'O12'],
    moveNumber: 21,
    explanation: '实战从下方 P14 打吃方向完全错误，白 O15 轻松回家连成一片。黑 O15 从上方切断打吃，借 N15 援军将白 P15 驱入左下空旷地带一路征死。',
    explanationEn: 'Atari from below at P14 lets White connect home at O15. Playing O15 cuts White off cleanly and drives the cutting stone into a clean diagonal ladder toward the empty lower-left.',
  },
  // 4. Bent-Three Corner Kill (9x9)
  {
    id: 'builtin-04-corner-vital',
    title: '角上弯三：1-1 点杀破眼要点',
    titleEn: 'Corner Life & Death: Vital 1-1 Placement',
    category: '死活', categoryEn: 'Life & Death', categoryGroup: 'life_death',
    difficulty: '经典死活', difficultyEn: 'Classic',
    boardSize: 9, toPlay: BLACK,
    setupBlack: ['F9', 'F8', 'B7', 'C7', 'D7', 'E7', 'F7', 'A6', 'B6'],
    setupWhite: ['C9', 'E9', 'B8', 'C8', 'D8', 'E8', 'A7'],
    lastMove: { gtp: 'A7', color: WHITE },
    blunderMove: { gtp: 'B9', wrAfter: 14.5, scoreAfter: -8.6, wrDrop: 76.5, scoreDrop: 19.2 },
    bestMove: { gtp: 'A9', wrBefore: 91.0, scoreBefore: 10.6 },
    pv: ['A9', 'B9', 'A8'],
    moveNumber: 27,
    explanation: '白棋右侧 D9 已有一只真眼，角上留有 A9/B9/A8 弯三空间。实战盲目 B9 缩小眼位被白 A9 提子做出两眼净活。正解黑 A9 点在弯三急所，白 B9 则黑 A8 吃子破眼，左右见合净杀。',
    explanationEn: 'White already has one eye at D9 and a bent-three space in the corner. Reducing at B9 allows W A9 to capture and live. Placing at the vital 1-1 point A9 makes B9 and A8 miai to kill cleanly.',
  },
  // 5. Cutting Wedge Tesuji (9x9)
  {
    id: 'builtin-05-wedge-cut',
    title: '挖断分断：先手提子净吃边白',
    titleEn: 'Wedge Cut: Capture & Sever the Right Group',
    category: '手筋', categoryEn: 'Tesuji', categoryGroup: 'tesuji',
    difficulty: '进阶手筋', difficultyEn: 'Intermediate',
    boardSize: 9, toPlay: BLACK,
    setupBlack: ['B9', 'B8', 'C7', 'D7', 'E6', 'F7', 'G7', 'H7', 'G9', 'H8'],
    setupWhite: ['D9', 'D8', 'F8', 'G8', 'E7'],
    lastMove: { gtp: 'D8', color: WHITE },
    blunderMove: { gtp: 'F9', wrAfter: 27.8, scoreAfter: -4.4, wrDrop: 46.2, scoreDrop: 12.1 },
    bestMove: { gtp: 'E8', wrBefore: 74.0, scoreBefore: 7.7 },
    pv: ['E8', 'F9', 'E9'],
    moveNumber: 19,
    explanation: '实战 F9 企图从一路打吃是恶手，白 E8 粘上后左右三块连成铁板（左侧 C9/C8 气足）。黑 E8 犀利挖断直接提掉 E7 并叫吃右侧两白子：白若 F9 强逃则黑 E9 一路挡紧气，全歼三白子！',
    explanationEn: 'Atari from F9 lets White connect everything safely at E8. Wedging at E8 immediately captures E7 and puts F8-G8 in atari; if White tries to escape at F9, B E9 captures all three White stones cleanly.',
  },
  // 6. Shortage of Liberties / Connect-and-Die (9x9)
  {
    id: 'builtin-06-damezumari',
    title: '紧气接不归：精准次序全歼白棋',
    titleEn: 'Damezumari: Connect-and-Die Sequence',
    category: '紧气手筋', categoryEn: 'Damezumari', categoryGroup: 'tesuji',
    difficulty: '进阶手筋', difficultyEn: 'Intermediate',
    boardSize: 9, toPlay: BLACK,
    setupBlack: ['C9', 'C8', 'D7', 'E7', 'E6', 'F6', 'G6', 'H7', 'J8', 'H9'],
    setupWhite: ['D9', 'E9', 'D8', 'G9', 'G8', 'H8', 'F7', 'G7'],
    lastMove: { gtp: 'G9', color: WHITE },
    blunderMove: { gtp: 'F9', wrAfter: 16.0, scoreAfter: -9.2, wrDrop: 75.5, scoreDrop: 21.0 },
    bestMove: { gtp: 'F8', wrBefore: 91.5, scoreBefore: 11.8 },
    pv: ['F8', 'F9', 'E8'],
    moveNumber: 25,
    explanation: '次序决定生死！实战急于 F9 扑入被白 F8 反提后白棋瞬间长出两气全活。正解黑先 F8 紧气打吃右侧五子，白若 F9 强粘则九子只剩 E8 一气，黑 E8 一网打尽形成经典“接不归”。',
    explanationEn: 'Move order is everything! Playing F9 first lets White capture at F8 and escape with two liberties. Starting with F8 puts the five right stones in atari; if White connects at F9, B E8 captures all 9 stones in a textbook connect-and-die.',
  },
  // 7. Empty Triangle Blunder vs Tiger's Mouth (19x19)
  {
    id: 'builtin-07-empty-triangle',
    title: '棋形警钟：避开空三角，走出虎口好形',
    titleEn: 'Shape Sense: Avoid Empty Triangle, Form Tiger Mouth',
    category: '棋形', categoryEn: 'Shape', categoryGroup: 'shape',
    difficulty: '实战常型', difficultyEn: 'Practical',
    boardSize: 19, toPlay: BLACK,
    setupBlack: ['Q16', 'P15', 'Q13', 'R10'],
    setupWhite: ['P16', 'O15', 'P14', 'D16', 'Q4'],
    lastMove: { gtp: 'P14', color: WHITE },
    blunderMove: { gtp: 'Q15', wrAfter: 39.2, scoreAfter: -2.4, wrDrop: 12.6, scoreDrop: 4.1 },
    bestMove: { gtp: 'Q14', wrBefore: 51.8, scoreBefore: 1.7 },
    pv: ['Q14', 'O14', 'R15', 'P13', 'Q12'],
    moveNumber: 17,
    explanation: '面对白 P14 靠压分断，实战 Q15 直接粘成“空三角”愚形是业余高频恶手，既不涨气又被白 Q14 顺势冲断 Q13。正解黑 Q14 挺出虎口好形，上下呼应兼顾厚势与右边实地。',
    explanationEn: 'Connecting passively at Q15 makes a heavy empty triangle (Q16-Q15-P15) and lets White split Q13 at Q14. Extending at Q14 forms a resilient tiger-mouth shape that keeps both sides connected.',
  },
  // 8. Hane at the Head of Two Stones (19x19)
  {
    id: 'builtin-08-hane-two-stones',
    title: '格言实战：二子头必扳',
    titleEn: 'Proverb in Action: Hane at the Head of Two Stones',
    category: '棋形', categoryEn: 'Shape', categoryGroup: 'shape',
    difficulty: '实战常型', difficultyEn: 'Practical',
    boardSize: 19, toPlay: BLACK,
    setupBlack: ['D4', 'F3', 'E5', 'F5', 'Q16'],
    setupWhite: ['C4', 'C3', 'D6', 'E6', 'Q4'],
    lastMove: { gtp: 'E6', color: WHITE },
    blunderMove: { gtp: 'G5', wrAfter: 41.5, scoreAfter: -1.9, wrDrop: 10.8, scoreDrop: 3.7 },
    bestMove: { gtp: 'F6', wrBefore: 52.3, scoreBefore: 1.8 },
    pv: ['F6', 'E7', 'G6', 'D7', 'H5'],
    moveNumber: 19,
    explanation: '白 D6、E6 连压两手后，实战黑 G5 随手退让极度软弱，反被白 F6 扳头封锁。牢记围棋铁律“二子头必扳”：黑 F6 毫不犹豫扳在白两子头上，外势与主动权尽收囊中。',
    explanationEn: 'Passively extending at G5 lets White turn the tables with F6 and seal Black in. Follow the timeless proverb "hane at the head of two stones": B F6 seizes momentum and builds strong central influence.',
  },
  // 9. Monkey Jump Endgame Defense (19x19)
  {
    id: 'builtin-09-monkey-jump',
    title: '官子必修：大伸腿的标准防守',
    titleEn: 'Endgame Essential: Defending the Monkey Jump',
    category: '官子', categoryEn: 'Endgame', categoryGroup: 'endgame',
    difficulty: '官子常型', difficultyEn: 'Endgame',
    boardSize: 19, toPlay: BLACK,
    setupBlack: ['N3', 'N4', 'P4', 'Q3', 'R5'],
    setupWhite: ['H4', 'J4', 'J3', 'L1'],
    lastMove: { gtp: 'L1', color: WHITE },
    blunderMove: { gtp: 'M1', wrAfter: 44.1, scoreAfter: -1.2, wrDrop: 9.7, scoreDrop: 3.6 },
    bestMove: { gtp: 'M2', wrBefore: 53.8, scoreBefore: 2.4 },
    pv: ['M2', 'K2', 'M1', 'K1', 'L3'],
    moveNumber: 145,
    explanation: '白 L1 一路大伸腿是经典官子手筋。实战黑 M1 直接一路挡会遭白 M2 贴入搜刮，白多赚近 4 目！标准正解黑 M2 二路尖顶：白 K2 退后黑再 M1 挡，稳稳守住边空。',
    explanationEn: 'Blocking directly on the first line at M1 against the L1 monkey jump walks into W M2 attachment, costing ~3.6 points. The textbook diagonal block at M2 forces W K2, then B M1 seals the territory cleanly.',
  },
  // 10. Ko Capture & Finish (9x9)
  {
    id: 'builtin-10-ko-capture',
    title: '劫争决断：先提劫而非随手粘',
    titleEn: 'Ko Judgment: Capture the Ko Instead of Passive Connect',
    category: '打劫', categoryEn: 'Ko Fight', categoryGroup: 'life_death',
    difficulty: '进阶战术', difficultyEn: 'Tactical',
    boardSize: 9, toPlay: BLACK,
    setupBlack: ['D9', 'F9', 'G9', 'D8', 'E8', 'F8', 'H8', 'D4'],
    setupWhite: ['C9', 'C8', 'D7', 'E7', 'F7', 'G8', 'H7', 'J8', 'J7', 'F6', 'G6', 'H6', 'C4'],
    lastMove: { gtp: 'C4', color: WHITE },
    blunderMove: { gtp: 'H9', wrAfter: 9.5, scoreAfter: -14.0, wrDrop: 72.5, scoreDrop: 24.0 },
    bestMove: { gtp: 'G7', wrBefore: 82.0, scoreBefore: 10.0 },
    pv: ['G7', 'C5', 'G8'],
    moveNumber: 31,
    explanation: '黑角 E9 已有一眼，右侧处于关键活棋劫争。实战黑 H9 随手单粘是致命错觉，白 G7 粘住劫材后黑角仅剩单眼净死。黑 G7 提劫才是唯一正解：迫使白寻找劫材（如 C5），黑随后 G8 消劫做活。',
    explanationEn: 'Passively connecting at H9 allows White to connect at G7, leaving Black with only one eye at E9. Capturing the Ko stone at G7 is the only winning move—forcing a Ko threat before Black finishes at G8 to live.',
  },
  // 11. Squeeze / Shibori Tesuji (19x19)
  {
    id: 'builtin-11-shibori-squeeze',
    title: '滚打包收：先手弃子撞紧气',
    titleEn: 'Squeeze (Shibori): Forcing Sacrifice for Iron Thickness',
    category: '滚打包收', categoryEn: 'Squeeze', categoryGroup: 'tesuji',
    difficulty: '段位手筋', difficultyEn: 'Dan Tesuji',
    boardSize: 19, toPlay: BLACK,
    setupBlack: ['Q16', 'O15', 'P14', 'Q14', 'R15', 'N16', 'O17'],
    setupWhite: ['P16', 'P15', 'Q15', 'R16', 'R17'],
    lastMove: { gtp: 'R17', color: WHITE },
    blunderMove: { gtp: 'Q17', wrAfter: 31.2, scoreAfter: -4.1, wrDrop: 27.3, scoreDrop: 8.6 },
    bestMove: { gtp: 'P17', wrBefore: 58.5, scoreBefore: 4.5 },
    pv: ['P17', 'Q17', 'O16', 'Q16', 'P18'],
    moveNumber: 41,
    explanation: 'Q16 一子看似危急，但实战 Q17 强行逃跑被白 P17 冲出后两头落空。正解黑 P17 先手打吃弃子：白因 O16 自杀无法逃跑只能 Q17 提子，黑再 O16 打吃迫白 Q16 粘成愚形“团子”，随后 P18 封锁外势滔天！',
    explanationEn: 'Trying to rescue Q16 by extending to Q17 lets White break out at P17. Instead, B P17 starts a textbook squeeze: White cannot escape at O16 and must capture at Q17, then B O16 forces White into a heavy dumpling at Q16 before B P18 seals the outside.',
  },
  // 12. Cross-Cut Double Atari (19x19)
  {
    id: 'builtin-12-double-atari',
    title: '中盘急所：一石二鸟双打吃',
    titleEn: 'Middlegame Strike: Decisive Double-Atari',
    category: '双打吃', categoryEn: 'Double Atari', categoryGroup: 'tesuji',
    difficulty: '基础手筋', difficultyEn: 'Fundamental',
    boardSize: 19, toPlay: BLACK,
    setupBlack: ['D4', 'D5', 'E6', 'E3', 'G4', 'H5', 'H6', 'G7'],
    setupWhite: ['E4', 'E5', 'G5', 'G6'],
    lastMove: { gtp: 'G6', color: WHITE },
    blunderMove: { gtp: 'F4', wrAfter: 36.4, scoreAfter: -3.1, wrDrop: 31.8, scoreDrop: 9.8 },
    bestMove: { gtp: 'F5', wrBefore: 68.2, scoreBefore: 6.7 },
    pv: ['F5', 'F4', 'F6'],
    moveNumber: 37,
    explanation: '白两块二子均只有两气且共用 F5 急所。实战黑 F4 单打吃太缓，白 F5 顺势粘上联络瞬间脱险。正解黑 F5 穿象眼双打吃，左右两块白棋顾此失彼，必得其一！',
    explanationEn: 'Both two-stone White groups have only two liberties sharing F5. A single atari at F4 lets White connect everything cleanly at F5. Striking F5 immediately delivers a decisive double-atari—capturing at least two stones.',
  },
];

export function createBuiltinDrills() {
  return [...RAW_BUILTIN_SPECS, ...RAW_EXTRA_BUILTIN_SPECS].map((spec) => buildDrill(spec));
}
