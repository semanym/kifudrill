/**
 * KifuDrill v2.0 — Yose Value Lab (官子价值与先手/后手计算训练营)
 * Implements exact Weiqi endgame math:
 *   - Deiri (出入计算): Swing = Black_first - White_first
 *   - Gote Equivalent (等效后手价值): Gote = 1x, Sente / Reverse-Sente = 2x, Double-Sente = 4x
 *   - Miai Temperature (单手温度 / 半目计数): goteEquivalent / 2
 *   - Strict tie-break priority: Double-Sente > Sente > Reverse-Sente > Gote
 * Includes 10 verified classic endgame priority & Deiri exercises + offline mini-goban SVG diagrams.
 */

export const YOSE_TYPE = {
  GOTE: 'gote',
  REVERSE_SENTE: 'reverse_sente',
  SENTE: 'sente',
  DOUBLE_SENTE: 'double_sente',
};

const YOSE_MULTIPLIER = {
  [YOSE_TYPE.GOTE]: 1,
  [YOSE_TYPE.REVERSE_SENTE]: 2,
  [YOSE_TYPE.SENTE]: 2,
  [YOSE_TYPE.DOUBLE_SENTE]: 4,
};

const YOSE_TIE_PRIORITY = {
  [YOSE_TYPE.DOUBLE_SENTE]: 4,
  [YOSE_TYPE.SENTE]: 3,
  [YOSE_TYPE.REVERSE_SENTE]: 2,
  [YOSE_TYPE.GOTE]: 1,
};

export function computeYoseMetrics(option) {
  const deiri = Number((Number(option.blackFirst) - Number(option.whiteFirst)).toFixed(2));
  const multiplier = YOSE_MULTIPLIER[option.type] ?? 1;
  const goteEquivalent = Number((deiri * multiplier).toFixed(2));
  const temperature = Number((goteEquivalent / 2).toFixed(2));
  const tiePriority = YOSE_TIE_PRIORITY[option.type] ?? 1;
  return { deiri, multiplier, goteEquivalent, temperature, tiePriority };
}

export function rankYoseOptions(options) {
  return (options || [])
    .map((opt, idx) => ({ ...opt, originalIndex: idx, metrics: computeYoseMetrics(opt) }))
    .sort((a, b) => {
      if (b.metrics.goteEquivalent !== a.metrics.goteEquivalent) {
        return b.metrics.goteEquivalent - a.metrics.goteEquivalent;
      }
      if (b.metrics.tiePriority !== a.metrics.tiePriority) {
        return b.metrics.tiePriority - a.metrics.tiePriority;
      }
      return b.metrics.deiri - a.metrics.deiri;
    });
}

export function yoseTypeLabel(type, lang = 'zh') {
  const zh = {
    [YOSE_TYPE.DOUBLE_SENTE]: '双先手 (4×)',
    [YOSE_TYPE.SENTE]: '黑先手 (2×)',
    [YOSE_TYPE.REVERSE_SENTE]: '逆先手 (2×)',
    [YOSE_TYPE.GOTE]: '双方后手 (1×)',
  };
  const en = {
    [YOSE_TYPE.DOUBLE_SENTE]: 'Double Sente (4×)',
    [YOSE_TYPE.SENTE]: 'Black Sente (2×)',
    [YOSE_TYPE.REVERSE_SENTE]: 'Reverse Sente (2×)',
    [YOSE_TYPE.GOTE]: 'Gote (1×)',
  };
  return (lang === 'en' ? en : zh)[type] || type;
}

export function formatSignedPts(val, lang = 'zh') {
  const num = Number(val);
  const abs = Number.isInteger(Math.abs(num)) ? String(Math.abs(num)) : Math.abs(num).toFixed(1);
  const unit = lang === 'en' ? ' pts' : ' 目';
  if (num > 0) return `${lang === 'en' ? 'B' : '黑'} +${abs}${unit}`;
  if (num < 0) return `${lang === 'en' ? 'W' : '白'} +${abs}${unit}`;
  return `0${unit}`;
}

export function renderMiniYoseSvg(diagram, label = '') {
  const cols = diagram?.cols || 6;
  const rows = diagram?.rows || 4;
  const cell = 18;
  const pad = 12;
  const w = pad * 2 + (cols - 1) * cell;
  const h = pad * 2 + (rows - 1) * cell;
  const edge = diagram?.edge || 'top';

  const parts = [
    `<svg class="yose-mini-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Endgame diagram ${label}">`,
    `<rect x="0" y="0" width="${w}" height="${h}" rx="5" fill="#DFB660" stroke="#9A6F2B" stroke-width="1.2"/>`,
  ];
  for (let x = 0; x < cols; x++) {
    const px = pad + x * cell;
    const isEdge = (edge.includes('l') && x === 0) || (edge.includes('r') && x === cols - 1);
    parts.push(`<line x1="${px}" y1="${pad}" x2="${px}" y2="${h - pad}" stroke="#352512" stroke-width="${isEdge ? 1.4 : 0.8}" stroke-opacity="0.78"/>`);
  }
  for (let y = 0; y < rows; y++) {
    const py = pad + y * cell;
    const isEdge = (edge.includes('t') && y === 0) || (edge.includes('b') && y === rows - 1);
    parts.push(`<line x1="${pad}" y1="${py}" x2="${w - pad}" y2="${py}" stroke="#352512" stroke-width="${isEdge ? 1.4 : 0.8}" stroke-opacity="0.78"/>`);
  }
  for (const [bx, by] of diagram?.black || []) {
    parts.push(`<circle cx="${pad + bx * cell}" cy="${pad + by * cell}" r="7.2" fill="#1B1917" stroke="#08080A" stroke-width="0.6"/>`);
  }
  for (const [wx, wy] of diagram?.white || []) {
    parts.push(`<circle cx="${pad + wx * cell}" cy="${pad + wy * cell}" r="7.2" fill="#FBF8F1" stroke="#8C7F6D" stroke-width="0.9"/>`);
  }
  if (diagram?.target) {
    const cx = pad + diagram.target[0] * cell;
    const cy = pad + diagram.target[1] * cell;
    parts.push(`<circle cx="${cx}" cy="${cy}" r="6.8" fill="rgba(47,122,82,0.22)" stroke="#2F7A52" stroke-width="1.8"/>`);
    if (label) {
      parts.push(`<text x="${cx}" y="${cy + 3.4}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#17452B">${label}</text>`);
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

export const YOSE_EXERCISES = [
  {
    id: 'yose-01-sente-vs-gote', mode: 'priority',
    title: '先手 vs 后手入门：5 目先手大于 8 目后手',
    titleEn: 'Sente vs Gote Basics: 5-pt Sente Beats 8-pt Gote',
    prompt: '黑先收官。棋盘上有三处官子，哪一处应当最先抢占？',
    promptEn: 'Black to play in the endgame. Which of the three areas should Black play first?',
    options: [
      { id: 'A', name: '左上二路扳粘', nameEn: 'Top-Left 1st-Line Hane & Connect', type: YOSE_TYPE.SENTE, blackFirst: 3, whiteFirst: -2, hint: '黑先手 5 目', hintEn: 'Black Sente 5 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,1],[1,2],[2,2]], white: [[3,1],[3,2],[4,2]], target: [2,0] } },
      { id: 'B', name: '右下二路立下', nameEn: 'Lower-Right 2nd-Line Descent', type: YOSE_TYPE.GOTE, blackFirst: 4, whiteFirst: -4, hint: '双方后手 8 目', hintEn: 'Gote 8 pts', diagram: { cols: 6, rows: 4, edge: 'bottom', black: [[1,1],[2,1],[2,2]], white: [[3,1],[3,2],[4,1]], target: [2,3] } },
      { id: 'C', name: '左边一路尖爬', nameEn: 'Left-Side 1st-Line Crawl', type: YOSE_TYPE.GOTE, blackFirst: 3, whiteFirst: -3, hint: '双方后手 6 目', hintEn: 'Gote 6 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,1],[2,1]], white: [[3,1],[4,1],[4,2]], target: [3,0] } },
    ],
    explanation: '先手官子需按“双倍计算”折算后手价值：A 处先手 5 目 × 2 = 等效 10 目（单手温度 5 目），明显大于 B 处后手 8 目与 C 处后手 6 目。黑走 A 保留先手后还能接着抢占 B！',
    explanationEn: 'A Sente endgame move counts double against Gote: Option A (5 pts × 2 = 10 pts equivalent) beats both B (8 pts gote) and C (6 pts gote). Playing A keeps initiative so Black still grabs B next!',
  },
  {
    id: 'yose-02-reverse-sente', mode: 'priority',
    title: '逆先手防线：挡住对手的 6 目先手',
    titleEn: 'Reverse Sente: Stop Opponent’s 6-pt Sente First',
    prompt: '黑先。A 是白方 6 目先手（黑逆先手），B、C 均为大后手，黑应先走哪里？',
    promptEn: 'Black to play. Area A is White’s 6-pt sente (Black reverse-sente). Which move comes first?',
    options: [
      { id: 'A', name: '上边二路挡住防冲', nameEn: 'Top-Side Block (Reverse Sente)', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 4, whiteFirst: -2, hint: '黑逆先手 6 目（白先手）', hintEn: 'Reverse Sente 6 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,1],[2,1],[2,2]], white: [[3,2],[4,1],[4,2]], target: [3,1] } },
      { id: 'B', name: '下边二路跳入', nameEn: 'Bottom 2nd-Line Jump', type: YOSE_TYPE.GOTE, blackFirst: 5, whiteFirst: -5, hint: '双方后手 10 目', hintEn: 'Gote 10 pts', diagram: { cols: 6, rows: 4, edge: 'bottom', black: [[1,1],[1,2]], white: [[4,1],[4,2],[5,2]], target: [3,2] } },
      { id: 'C', name: '中腹单劫消劫', nameEn: 'Center Endgame Capture', type: YOSE_TYPE.GOTE, blackFirst: 5, whiteFirst: -4, hint: '双方后手 9 目', hintEn: 'Gote 9 pts', diagram: { cols: 6, rows: 4, edge: '', black: [[2,1],[1,2],[2,3]], white: [[3,1],[4,2],[3,3],[2,2]], target: [3,2] } },
    ],
    explanation: '逆先手同样按双倍价值计算：若黑先走 B（后手 10 目），白会先手便宜 A（6 目）再抢占 C，黑里外吃亏！A 处逆先手 6 目 × 2 = 等效 12 目，大于 B（10 目）和 C（9 目），应先逆收 A！',
    explanationEn: 'Reverse sente also carries a 2× multiplier: stopping White’s 6-pt sente at A is worth 12 pts equivalent, outranking both B (10 pts gote) and C (9 pts gote).',
  },
  {
    id: 'yose-03-double-sente', mode: 'priority',
    title: '双先手至上：4 目双先手力压群雄',
    titleEn: 'Double Sente Supreme: 4-pt Double Sente Outranks All',
    prompt: '黑先。棋盘同时出现双先手、己方先手与大后手，必须最先抢占哪一处？',
    promptEn: 'Black to play. Facing a double-sente, a black-sente, and an 11-pt gote—which comes first?',
    options: [
      { id: 'A', name: '右上角一路立下', nameEn: 'Top-Right 1st-Line Descent', type: YOSE_TYPE.DOUBLE_SENTE, blackFirst: 2, whiteFirst: -2, hint: '双先手 4 目', hintEn: 'Double Sente 4 pts', diagram: { cols: 6, rows: 4, edge: 'tr', black: [[2,1],[3,1],[3,2]], white: [[4,1],[4,2],[5,2]], target: [4,0] } },
      { id: 'B', name: '左下二路扳粘', nameEn: 'Lower-Left Hane & Connect', type: YOSE_TYPE.SENTE, blackFirst: 3, whiteFirst: -3, hint: '黑先手 6 目', hintEn: 'Black Sente 6 pts', diagram: { cols: 6, rows: 4, edge: 'bl', black: [[1,1],[1,2],[2,2]], white: [[3,2],[3,3],[4,2]], target: [2,3] } },
      { id: 'C', name: '右边大飞收官', nameEn: 'Right-Side Knight’s-Move Yose', type: YOSE_TYPE.GOTE, blackFirst: 6, whiteFirst: -5, hint: '双方后手 11 目', hintEn: 'Gote 11 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,2],[2,2]], white: [[4,1],[4,2]], target: [3,0] } },
    ],
    explanation: '“官子先走双先手”是铁律！双先手 4 目谁先走谁既得 4 目又保住先手（相当于白捡 4 目且剥夺对手先手），等效后手价值 4 × 4 = 16 目，高居第一！走完 A 后黑棋仍是先手，再顺势收 B、C。',
    explanationEn: 'Double sente is king: whoever plays A first gains 4 points AND keeps sente (4 × 4 = 16 pts equivalent). After A, Black still holds initiative to play B and C!',
  },
  {
    id: 'yose-04-big-gote-wins', mode: 'priority',
    title: '莫迷信先手：13 目大后手压倒 5 目逆先手',
    titleEn: 'Don’t Overrate Small Sente: 13-pt Gote Beats 5-pt Reverse Sente',
    prompt: '黑先。并非见逆先手就一定要抢——请精确折算三处等效价值后作答！',
    promptEn: 'Black to play. Compare exact equivalent values—does the big gote beat the reverse sente?',
    options: [
      { id: 'A', name: '左下二路逆先手扳', nameEn: 'Lower-Left Reverse-Sente Hane', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 2.5, whiteFirst: -2.5, hint: '逆先手 5 目', hintEn: 'Reverse Sente 5 pts', diagram: { cols: 6, rows: 4, edge: 'bottom', black: [[1,2],[2,2]], white: [[3,1],[3,2],[4,2]], target: [2,3] } },
      { id: 'B', name: '右上角大伸腿', nameEn: 'Top-Right Monkey Jump', type: YOSE_TYPE.GOTE, blackFirst: 7, whiteFirst: -6, hint: '双方后手 13 目', hintEn: 'Gote 13 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,2],[2,2]], white: [[4,1],[5,1],[5,2]], target: [3,0] } },
      { id: 'C', name: '中腹打拔一子', nameEn: 'Center Capture of 1 Stone', type: YOSE_TYPE.GOTE, blackFirst: 5, whiteFirst: -4, hint: '双方后手 9 目', hintEn: 'Gote 9 pts', diagram: { cols: 6, rows: 4, edge: '', black: [[2,1],[1,2],[3,2]], white: [[2,2],[4,1],[4,2]], target: [2,3] } },
    ],
    explanation: '先手折算必须算清数字！A 处逆先手 5 目 × 2 = 等效 10 目，低于 B 处后手 13 目（差 3 目）。此时黑应果断抢占 B 处大伸腿，即便白先手走 A 也完全合算。',
    explanationEn: 'Always check the exact math! Reverse sente A is 5 × 2 = 10 pts equivalent, which is strictly smaller than the 13-pt gote Monkey Jump at B.',
  },
  {
    id: 'yose-05-tiebreak-sente-first', mode: 'priority',
    title: '同等价值次序：己方先手 > 逆先手 > 后手',
    titleEn: 'Exact Tie-Breaker: Own Sente > Reverse Sente > Gote',
    prompt: '黑先。以下三处官子的后手等效价值竟然完全相同（均为 10 目）！正确次序第一步是？',
    promptEn: 'Black to play. All three options have the exact same 10-pt gote equivalent! Which MUST go first?',
    options: [
      { id: 'A', name: '左边二路尖顶（己方先手）', nameEn: 'Left 2nd-Line Diagonal (Own Sente)', type: YOSE_TYPE.SENTE, blackFirst: 3, whiteFirst: -2, hint: '黑先手 5 目', hintEn: 'Black Sente 5 pts', diagram: { cols: 6, rows: 4, edge: 'left', black: [[1,1],[2,1],[2,2]], white: [[1,3],[2,3],[3,2]], target: [1,2] } },
      { id: 'B', name: '右边一路挡（逆先手）', nameEn: 'Right 1st-Line Block (Reverse Sente)', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 2, whiteFirst: -3, hint: '黑逆先手 5 目', hintEn: 'Reverse Sente 5 pts', diagram: { cols: 6, rows: 4, edge: 'right', black: [[3,1],[4,1]], white: [[3,2],[4,2],[4,3]], target: [5,1] } },
      { id: 'C', name: '下边提子收官（后手）', nameEn: 'Bottom Capture (Gote)', type: YOSE_TYPE.GOTE, blackFirst: 6, whiteFirst: -4, hint: '双方后手 10 目', hintEn: 'Gote 10 pts', diagram: { cols: 6, rows: 4, edge: 'bottom', black: [[1,2],[2,1],[3,2]], white: [[2,2],[4,2]], target: [2,3] } },
    ],
    explanation: '三者等效价值均为 10 目，但次序有天壤之别！必须先走己方先手 A（保留先手），随后再走逆先手 B（防止白先手便宜）！若先走 B 或 C 交出先手，白会立刻反手走掉 A 让你血亏 5 目！',
    explanationEn: 'All three equal 10 pts equivalent, yet order is decisive: play your OWN sente (A) first while keeping initiative, then take reverse sente (B). Playing B or C first hands White the chance to play A!',
  },
  {
    id: 'yose-06-raw-deiri-compare', mode: 'priority',
    title: '实战出入心算：从黑白目数差反推最大官子',
    titleEn: 'Raw Deiri Mental Math: Compute Swings from Territory Counts',
    prompt: '黑先。下方仅给出“黑先结果”与“白先结果”，请先心算每处出入目数，再乘先手系数选出最大官子！',
    promptEn: 'Black to play. Calculate Deiri = (Black first − White first) for each area, apply initiative multiplier, and pick #1.',
    options: [
      { id: 'A', name: '上边冲断收官', nameEn: 'Top-Side Push & Cut', type: YOSE_TYPE.GOTE, blackFirst: 3, whiteFirst: -4, hint: '双方后手 · 黑先+3目 / 白先白+4目', hintEn: 'Gote · B:+3 / W:+4', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,1],[2,2]], white: [[3,1],[4,1],[4,2]], target: [2,1] } },
      { id: 'B', name: '左角一路扳粘', nameEn: 'Left Corner Hane & Connect', type: YOSE_TYPE.SENTE, blackFirst: 1, whiteFirst: -3, hint: '黑先手 · 黑先+1目 / 白先白+3目', hintEn: 'Sente · B:+1 / W:+3', diagram: { cols: 6, rows: 4, edge: 'tl', black: [[1,1],[2,1]], white: [[3,1],[3,2]], target: [2,0] } },
      { id: 'C', name: '右边二路立', nameEn: 'Right-Side 2nd-Line Descent', type: YOSE_TYPE.GOTE, blackFirst: 6, whiteFirst: 1, hint: '双方后手 · 黑先+6目 / 白先黑仍+1目', hintEn: 'Gote · B:+6 / W:B+1', diagram: { cols: 6, rows: 4, edge: 'right', black: [[3,1],[3,2],[4,1]], white: [[3,3],[4,3]], target: [4,2] } },
    ],
    explanation: '逐一出入计算：A = 3 - (-4) = 7 目后手（等效 7 目）；B = 1 - (-3) = 4 目黑先手（等效 4×2 = 8 目）；C = 6 - 1 = 5 目后手（等效 5 目）。切忌把“黑空+6”误当成 6 目官子！B 处最大！',
    explanationEn: 'Exact Deiri swings: A = 3 − (−4) = 7 pts gote (equiv 7); B = 1 − (−3) = 4 pts sente (equiv 8); C = 6 − 1 = 5 pts gote (equiv 5). B wins at 8 pts equivalent!',
  },
  {
    id: 'yose-07-deiri-monkey-jump', mode: 'deiri',
    title: '出入精算 ①：一路大伸腿到底值几目？',
    titleEn: 'Deiri Calculation #1: Exact Value of the Monkey Jump',
    prompt: '经典一路大伸腿（双方后手）：黑先大伸腿后白角仅剩 2 目（黑视角 -2）；若白先二路飞守则白角有 11 目（黑视角 -11）。此处精确出入目数与单手温度是多少？',
    promptEn: 'Classic Monkey Jump (Gote): if Black jumps first, White keeps 2 pts (−2); if White defends first, White keeps 11 pts (−11). What is the exact Deiri & Miai temperature?',
    focalOption: {
      id: 'M', name: '下边一路大伸腿', nameEn: 'Bottom 1st-Line Monkey Jump',
      type: YOSE_TYPE.GOTE, blackFirst: -2, whiteFirst: -11,
      diagram: { cols: 7, rows: 4, edge: 'bottom', black: [[1,1],[1,2]], white: [[4,1],[4,2],[5,1],[6,2]], target: [3,3] },
    },
    choices: [
      { id: 'c1', label: '出入 9 目 · 等效 9 目（温度 4.5 目）', labelEn: 'Deiri 9 pts · Equiv 9 pts (Temp 4.5)', deiri: 9, equiv: 9, correct: true },
      { id: 'c2', label: '出入 11 目 · 等效 11 目（温度 5.5 目）', labelEn: 'Deiri 11 pts · Equiv 11 pts (Temp 5.5)', deiri: 11, equiv: 11, correct: false },
      { id: 'c3', label: '出入 13 目 · 等效 13 目（温度 6.5 目）', labelEn: 'Deiri 13 pts · Equiv 13 pts (Temp 6.5)', deiri: 13, equiv: 13, correct: false },
      { id: 'c4', label: '出入 9 目 · 等效 18 目（温度 9.0 目）', labelEn: 'Deiri 9 pts · Equiv 18 pts (Temp 9.0)', deiri: 9, equiv: 18, correct: false },
    ],
    explanation: '出入计算公式：Deiri = 黑先结果 - 白先结果 = (-2) - (-11) = +9 目！因为大伸腿属于双方后手（1×），所以等效后手价值就是 9 目，单手平均价值（温度）= 9 ÷ 2 = 4.5 目。',
    explanationEn: 'Deiri = Black_first − White_first = (−2) − (−11) = 9 points. Since the Monkey Jump is gote (1×), its equivalent value is 9 pts and its Miai temperature is 9 ÷ 2 = 4.5 pts.',
  },
  {
    id: 'yose-08-four-way-dan', mode: 'priority',
    title: '四处官子综合排序：段位收官实战考',
    titleEn: 'Dan-Level 4-Way Comparison: Mixing All 4 Initiative Types',
    prompt: '黑先。盘面同时剩下四处不同类型的官子（双先手、黑先手、逆先手、大后手），请选出等效价值最高的第一手！',
    promptEn: 'Black to play. All 4 initiative types compete simultaneously—find the #1 highest equivalent value!',
    options: [
      { id: 'A', name: '左上角双先手立', nameEn: 'Top-Left Double-Sente Descent', type: YOSE_TYPE.DOUBLE_SENTE, blackFirst: 1.5, whiteFirst: -1.5, hint: '双先手 3 目', hintEn: 'Double Sente 3 pts', diagram: { cols: 6, rows: 4, edge: 'tl', black: [[2,1],[2,2]], white: [[1,2],[1,3]], target: [1,0] } },
      { id: 'B', name: '右边二路扳粘（黑先手）', nameEn: 'Right-Side 2nd-Line Hane (Black Sente)', type: YOSE_TYPE.SENTE, blackFirst: 4, whiteFirst: -3, hint: '黑先手 7 目', hintEn: 'Black Sente 7 pts', diagram: { cols: 6, rows: 4, edge: 'right', black: [[3,1],[4,1],[4,2]], white: [[3,3],[4,3]], target: [5,2] } },
      { id: 'C', name: '下边二路防夹（逆先手）', nameEn: 'Bottom Clamp Defense (Reverse Sente)', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 3, whiteFirst: -3, hint: '逆先手 6 目', hintEn: 'Reverse Sente 6 pts', diagram: { cols: 6, rows: 4, edge: 'bottom', black: [[1,2],[2,1],[3,1]], white: [[4,2],[4,3]], target: [3,2] } },
      { id: 'D', name: '上边大飞侵空（后手）', nameEn: 'Top Large Invasion (Gote)', type: YOSE_TYPE.GOTE, blackFirst: 7, whiteFirst: -6, hint: '双方后手 13 目', hintEn: 'Gote 13 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,2],[1,1]], white: [[4,1],[5,2]], target: [3,0] } },
    ],
    explanation: '精确折算：B 黑先手 7 目 × 2 = 等效 14 目（第一！）；D 后手 13 目（第二）；A 双先手 3 目 × 4 = 12 目（第三，且优于同为 12 目的逆先手 C）。先走 B 保持先手，随后走 A 仍保持先手，再一举拿下 D！',
    explanationEn: 'Exact ranking: B Black Sente 7×2 = 14 pts (#1) > D Gote 13 pts (#2) > A Double Sente 3×4 = 12 pts (#3, beating C Reverse Sente 6×2 = 12 pts on tie-break). Play B first, keep sente for A, then take D!',
  },
  {
    id: 'yose-09-deiri-sente-hane', mode: 'deiri',
    title: '出入精算 ②：先手扳粘的双倍折算',
    titleEn: 'Deiri Calculation #2: Doubling a Sente First-Line Hane',
    prompt: '经典一路扳粘（黑先手）：黑先扳粘后局部黑空 +4 目；若白先扳粘则变为白空 2 目（黑视角 -2）。请计算其精确出入目数与后手等效价值！',
    promptEn: 'Classic 1st-line hane & connect (Black Sente): Black first yields B+4; White first yields W+2 (−2). Compute both Deiri and Gote-Equivalent value!',
    focalOption: {
      id: 'H', name: '上边一路扳粘（黑先手）', nameEn: 'Top 1st-Line Hane (Black Sente)',
      type: YOSE_TYPE.SENTE, blackFirst: 4, whiteFirst: -2,
      diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,1],[1,2],[2,1],[2,2]], white: [[3,1],[3,2],[4,2]], target: [3,0] },
    },
    choices: [
      { id: 'c1', label: '出入 6 目 · 等效 6 目（温度 3.0 目）', labelEn: 'Deiri 6 pts · Equiv 6 pts (Temp 3.0)', deiri: 6, equiv: 6, correct: false },
      { id: 'c2', label: '出入 6 目 · 等效 12 目（温度 6.0 目）', labelEn: 'Deiri 6 pts · Equiv 12 pts (Temp 6.0)', deiri: 6, equiv: 12, correct: true },
      { id: 'c3', label: '出入 8 目 · 等效 16 目（温度 8.0 目）', labelEn: 'Deiri 8 pts · Equiv 16 pts (Temp 8.0)', deiri: 8, equiv: 16, correct: false },
      { id: 'c4', label: '出入 2 目 · 等效 4 目（温度 2.0 目）', labelEn: 'Deiri 2 pts · Equiv 4 pts (Temp 2.0)', deiri: 2, equiv: 4, correct: false },
    ],
    explanation: '出入目数 = 4 - (-2) = 6 目！由于黑棋走完保留先手，按双倍计算法其等效后手价值 = 6 × 2 = 12 目（单手温度 6.0 目），比盘面任何 11 目以内的后手官子都要更大！',
    explanationEn: 'Deiri = 4 − (−2) = 6 pts. Because Black keeps sente, multiply by 2: Gote Equivalent = 12 pts (Miai temperature 6.0 pts)—larger than any 11-pt gote on the board!',
  },
  {
    id: 'yose-10-half-point-finish', mode: 'priority',
    title: '半目胜负终盘：微小官子的精确排序',
    titleEn: 'Half-Point Endgame: Precision Ordering of Small Yose',
    prompt: '终盘细棋半目胜负！盘面最后四处小官子差之毫厘，哪一手必须最先抢下？',
    promptEn: 'Razor-close half-point endgame! Four tiny yose moves remain—which single move MUST be played first?',
    options: [
      { id: 'A', name: '一路单官先手', nameEn: '1st-Line Sente Connection', type: YOSE_TYPE.SENTE, blackFirst: 1, whiteFirst: -1, hint: '黑先手 2 目', hintEn: 'Black Sente 2 pts', diagram: { cols: 6, rows: 4, edge: 'top', black: [[1,1],[2,1]], white: [[3,1],[4,1]], target: [2,0] } },
      { id: 'B', name: '二路逆先手立', nameEn: '2nd-Line Reverse-Sente Descent', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 1.5, whiteFirst: -1, hint: '逆先手 2.5 目', hintEn: 'Reverse Sente 2.5 pts', diagram: { cols: 6, rows: 4, edge: 'bottom', black: [[2,1],[2,2]], white: [[3,2],[4,2]], target: [2,3] } },
      { id: 'C', name: '边上后手粘', nameEn: 'Side Gote Connection', type: YOSE_TYPE.GOTE, blackFirst: 2, whiteFirst: -2, hint: '双方后手 4 目', hintEn: 'Gote 4 pts', diagram: { cols: 6, rows: 4, edge: 'left', black: [[1,1],[2,2]], white: [[1,3],[2,3]], target: [1,2] } },
      { id: 'D', name: '角上双先手打吃', nameEn: 'Corner Double-Sente Atari', type: YOSE_TYPE.DOUBLE_SENTE, blackFirst: 1, whiteFirst: -0.5, hint: '双先手 1.5 目', hintEn: 'Double Sente 1.5 pts', diagram: { cols: 6, rows: 4, edge: 'tr', black: [[3,1],[4,1]], white: [[4,2],[5,2]], target: [5,1] } },
    ],
    explanation: '精确折算见分晓：D 双先手 1.5 目 × 4 = 等效 6.0 目（第一！）；B 逆先手 2.5 目 × 2 = 等效 5.0 目（第二）；A 先手 2 目 × 2 = 4.0 目（第三，同为 4 目先手优先于 C 后手 4 目）。半目胜负全凭此等精算！',
    explanationEn: 'Exact breakdown: D Double Sente 1.5×4 = 6.0 pts (#1) > B Reverse Sente 2.5×2 = 5.0 pts (#2) > A Sente 2×2 = 4.0 pts (#3) > C Gote 4.0 pts (#4). Half-point games are decided right here!',
  },
];
