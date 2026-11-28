import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  GoBoard,
  EMPTY,
  BLACK,
  WHITE,
  xyToGtp,
  gtpToXy,
  xyToSgf,
  sgfToXy,
  getStarPoints,
} from '../src/go-engine.js';
import {
  parseSgf,
  parseWinrateValue,
  parseLizzieTag,
  parseKataGoJsonTag,
  parseCommentEval,
  extractBlunders,
  extractTsumegoPuzzles,
  importSgfSmart,
  extractSgfFromClipboardText,
  isLikelySgfText,
  parseClipboardSgf,
  DEFAULT_LIZZIEYZY_ENDPOINT,
  validateLizzieYzyEndpoint,
  fetchLizzieYzySgf,
  SAMPLE_KATAGO_SGF,
} from '../src/sgf-katago.js';
import {
  RATING,
  CARD_STATE,
  FSRS_DEFAULT_WEIGHTS,
  createInitialCard,
  computeRetrievability,
  computeIntervalDays,
  previewRatings,
  scheduleCard,
  computeDeckStats,
} from '../src/fsrs.js';
import { createBuiltinDrills, DRILL_CATEGORIES, inferCategoryGroup } from '../src/builtin-puzzles.js';
import {
  YOSE_TYPE,
  computeYoseMetrics,
  rankYoseOptions,
  renderMiniYoseSvg,
  YOSE_EXERCISES,
} from '../src/yose-trainer.js';

// ============================================================================
// 1. Go Rules Engine Tests
// ============================================================================
describe('Go Rules Engine (go-engine.js)', () => {
  it('round-trips GTP and SGF coordinates accurately and skips letter I', () => {
    assert.equal(xyToGtp(0, 0, 19), 'A19');
    assert.equal(xyToGtp(7, 0, 19), 'H19');
    assert.equal(xyToGtp(8, 0, 19), 'J19'); // 'I' skipped!
    assert.equal(xyToGtp(15, 3, 19), 'Q16');
    assert.equal(xyToGtp(18, 18, 19), 'T1');
    assert.equal(gtpToXy('I10', 19), null); // 'I' must be rejected

    for (const size of [9, 13, 19]) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const gtp = xyToGtp(x, y, size);
          const backGtp = gtpToXy(gtp, size);
          assert.deepEqual(backGtp, { x, y });

          const sgf = xyToSgf(x, y, size);
          const backSgf = sgfToXy(sgf, size);
          assert.deepEqual(backSgf, { x, y });
        }
      }
    }
    assert.deepEqual(gtpToXy('PASS', 19), { pass: true });
    assert.deepEqual(sgfToXy('', 19), { pass: true });
    assert.deepEqual(sgfToXy('tt', 19), { pass: true });
    assert.equal(getStarPoints(19).length, 9);
    assert.equal(getStarPoints(13).length, 5);
    assert.equal(getStarPoints(9).length, 5);
  });

  it('computes corner/edge liberties and executes single & multi-group captures', () => {
    const b = new GoBoard(9);
    // Corner stone A9 (0,0) has 2 liberties: B9(1,0) and A8(0,1)
    b.play(0, 0, BLACK);
    assert.equal(b.getGroupAndLiberties(0, 0).liberties.length, 2);

    // White captures corner stone A9 by playing B9 and A8
    b.play(1, 0, WHITE);
    assert.equal(b.getGroupAndLiberties(0, 0).liberties.length, 1);
    b.play(4, 4, BLACK); // elsewhere
    const capRes = b.play(0, 1, WHITE);
    assert.equal(capRes.ok, true);
    assert.equal(capRes.captured.length, 1);
    assert.equal(b.get(0, 0), EMPTY);
    assert.equal(b.captures[WHITE], 1);

    // Multi-group capture: two separate White stones at (4,3) and (5,4) sharing liberty (4,4)
    const m = new GoBoard(9);
    m.setSetupStone(4, 3, WHITE); // surrounded by (4,2), (3,3), (5,3)
    m.setSetupStone(4, 2, BLACK);
    m.setSetupStone(3, 3, BLACK);
    m.setSetupStone(5, 3, BLACK);

    m.setSetupStone(5, 4, WHITE); // surrounded by (6,4), (5,5), (5,3)
    m.setSetupStone(6, 4, BLACK);
    m.setSetupStone(5, 5, BLACK);

    // Also add Black at (3,4) and (4,5) so (4,4) itself would have 0 liberties WITHOUT capture!
    m.setSetupStone(3, 4, BLACK);
    m.setSetupStone(4, 5, BLACK);

    const multi = m.play(4, 4, BLACK);
    assert.equal(multi.ok, true);
    assert.equal(multi.captured.length, 2);
    assert.equal(m.get(4, 3), EMPTY);
    assert.equal(m.get(5, 4), EMPTY);
    assert.equal(m.get(4, 4), BLACK);
    assert.equal(m.captures[BLACK], 2);
  });

  it('rejects suicide moves but allows legal capture-in-eye (non-suicide)', () => {
    const b = new GoBoard(9);
    // White completely surrounds (0,0) corner: B9(1,0) and A8(0,1)
    b.setSetupStone(1, 0, WHITE);
    b.setSetupStone(0, 1, WHITE);
    b.toPlay = BLACK;

    // Playing (0,0) as Black is suicide
    const res = b.play(0, 0, BLACK);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'suicide');
    assert.equal(b.get(0, 0), EMPTY);

    // Now surround White's B9(1,0) so B9 has ONLY liberty (0,0): add Black at C9(2,0) and B8(1,1)
    b.setSetupStone(2, 0, BLACK);
    b.setSetupStone(1, 1, BLACK);
    // Now playing (0,0) as Black captures B9 -> LEGAL!
    const legalCap = b.play(0, 0, BLACK);
    assert.equal(legalCap.ok, true);
    assert.equal(legalCap.captured.length, 1);
    assert.equal(b.get(1, 0), EMPTY);
    assert.equal(b.get(0, 0), BLACK);
  });

  it('enforces simple Ko and clears Ko after an intervening move or pass', () => {
    const b = new GoBoard(9);
    // Classic Ko shape in center:
    // Black: (3,4), (4,3), (4,5)   White: (5,4), (4,4) [in atari at (4,4)? Wait: (4,4) is Black, (5,4) is White]
    // Setup exact Ko:
    //   x: 3 4 5 6
    // y=3: . B W .
    // y=4: B W . W  -> (5,4) is empty; Black plays (5,4) capturing W(4,4)!
    // y=5: . B W .
    b.setSetupStone(4, 3, BLACK);
    b.setSetupStone(3, 4, BLACK);
    b.setSetupStone(4, 5, BLACK);
    b.setSetupStone(4, 4, WHITE); // only liberty is (5,4)

    b.setSetupStone(5, 3, WHITE);
    b.setSetupStone(6, 4, WHITE);
    b.setSetupStone(5, 5, WHITE);
    b.toPlay = BLACK;

    // Black captures W(4,4) by playing (5,4)
    const r1 = b.play(5, 4, BLACK);
    assert.equal(r1.ok, true);
    assert.equal(r1.captured.length, 1);
    assert.deepEqual(b.koPoint, { x: 4, y: 4 });

    // Immediate White recapture at (4,4) MUST be rejected as Ko
    const rKo = b.play(4, 4, WHITE);
    assert.equal(rKo.ok, false);
    assert.equal(rKo.reason, 'ko');

    // White plays a Ko threat elsewhere -> Ko clears
    const threat = b.play(0, 0, WHITE);
    assert.equal(threat.ok, true);
    assert.equal(b.koPoint, null);

    // Black answers elsewhere -> White can now legally recapture (4,4)
    b.play(0, 1, BLACK);
    const recapture = b.play(4, 4, WHITE);
    assert.equal(recapture.ok, true);
    assert.equal(recapture.captured.length, 1);
    assert.deepEqual(b.koPoint, { x: 5, y: 4 });

    // Undo restores previous Ko state cleanly
    assert.equal(b.undo(), true);
    assert.equal(b.get(4, 4), EMPTY);
    assert.equal(b.get(5, 4), BLACK);
    assert.equal(b.redo(), true);
    assert.equal(b.get(4, 4), WHITE);
    assert.equal(b.get(5, 4), EMPTY);
  });
});

// ============================================================================
// 2. SGF + KataGo Parser & Blunder Extractor Tests
// ============================================================================
describe('SGF & KataGo Parser + Blunder Extractor (sgf-katago.js)', () => {
  it('parses nested SGF variations and escaped brackets inside comments', () => {
    const sgf = `(;GM[1]FF[4]SZ[19]PB[Alpha]PW[Beta]C[Escaped \\] bracket and \\\\ slash]
      ;B[pd]
      (;W[dd];B[pp])
      (;W[dp];B[pq]C[Alt variation])
    )`;
    const trees = parseSgf(sgf);
    assert.equal(trees.length, 1);
    const root = trees[0];
    assert.equal(root.props.PB[0], 'Alpha');
    assert.equal(root.props.C[0], 'Escaped ] bracket and \\ slash');
    assert.equal(root.children.length, 1);
    const b1 = root.children[0];
    assert.equal(b1.props.B[0], 'pd');
    assert.equal(b1.children.length, 2);
    assert.equal(b1.children[0].props.W[0], 'dd');
    assert.equal(b1.children[1].props.W[0], 'dp');
  });

  it('parses LizzieYzy LZ tags accurately (winrate inversion & scoreMean perspective + PV)', () => {
    // Node where White just moved, so nextToPlay = BLACK
    // LizzieYzy header: engine=KataGo, wrHeader=51.1 (White's WR -> Black toPlay WR = 48.9), playouts=900, scoreMean=-0.2 (Black toPlay score)
    const tag = `KataGo 51.1 900 -0.2 10.4
info move O17 visits 620 winrate 4920 scoreMean -0.1 pv O17 R16 Q15 R15 pvVisits 620 400 200 100 info move R14 visits 280 winrate 4860 scoreMean -0.3 pv R14 O17 ownership 0.1 -0.2`;
    const ev = parseLizzieTag(tag, BLACK, 19);
    assert.ok(ev);
    assert.equal(ev.engine, 'KataGo');
    assert.equal(ev.playouts, 900);
    assert.ok(Math.abs(ev.blackWinrate - 48.9) < 0.01);
    assert.ok(Math.abs(ev.blackScoreLead - -0.2) < 0.01);
    assert.equal(ev.bestMoves.length, 2);
    assert.equal(ev.bestMoves[0].gtp, 'O17');
    assert.equal(ev.bestMoves[0].pv.length, 4);
    assert.deepEqual(
      ev.bestMoves[0].pv.map((p) => p.gtp),
      ['O17', 'R16', 'Q15', 'R15']
    );
  });

  it('parses KaTrain and generic Chinese/English KataGo comments', () => {
    const kt = parseCommentEval(
      'Move 42: B Q16\nScore: W+2.4\nWinrate: B 41.2%\nEstimated point loss: 4.8\nPredicted top move was R14 (B+2.4)\nPV: R14 Q14 R15',
      BLACK,
      WHITE,
      19
    );
    assert.ok(kt);
    assert.equal(kt.blackWinrate, 41.2);
    assert.equal(kt.blackScoreLead, -2.4);
    assert.equal(kt.pointLoss, 4.8);
    assert.equal(kt.bestMoves[0].gtp, 'R14');
    assert.deepEqual(
      kt.bestMoves[0].pv.map((p) => p.gtp),
      ['R14', 'Q14', 'R15']
    );

    const zh = parseCommentEval('黑胜率: 61.5% 目数: +3.2 变化图: Q16 R14 Q14', BLACK, WHITE, 19);
    assert.ok(zh);
    assert.equal(zh.blackWinrate, 61.5);
    assert.equal(zh.blackScoreLead, 3.2);
    assert.equal(zh.bestMoves[0].gtp, 'Q16');
  });

  it('extracts exact blunders above threshold from LizzieYzy/KataGo SGF and ignores minor moves', () => {
    const blunders = extractBlunders(SAMPLE_KATAGO_SGF, {
      minWinrateDrop: 8.0,
      minScoreDrop: 3.0,
      side: 'both',
    });
    // SAMPLE_KATAGO_SGF has exactly 2 major Black blunders: move 9 (R12/qh vs O17) and move 15 (R15/qe vs Q14)
    assert.equal(blunders.length, 2);

    assert.equal(blunders[0].moveNumber, 9);
    assert.equal(blunders[0].blunderMove.gtp, 'R12');
    assert.equal(blunders[0].bestMove.gtp, 'O17');
    assert.ok(blunders[0].blunderMove.wrDrop >= 13);
    assert.ok(blunders[0].blunderMove.scoreDrop >= 4.5);
    assert.ok(blunders[0].pv.length >= 3);
    // Opponent's curNode LZ move R17 is stored as refutationMove and NEVER in acceptedMoves
    assert.equal(blunders[0].refutationMove?.gtp, 'R17');
    assert.equal(blunders[0].refutationMove?.color, WHITE);
    assert.ok(!blunders[0].acceptedMoves.some((m) => m.gtp === 'R17'));

    assert.equal(blunders[1].moveNumber, 15);
    assert.equal(blunders[1].blunderMove.gtp, 'R15');
    assert.equal(blunders[1].bestMove.gtp, 'Q14');
    assert.ok(blunders[1].blunderMove.wrDrop >= 13);

    // Side filter 'W' should return 0 since only Black blundered
    const whiteOnly = extractBlunders(SAMPLE_KATAGO_SGF, {
      minWinrateDrop: 8.0,
      minScoreDrop: 3.0,
      side: 'W',
    });
    assert.equal(whiteOnly.length, 0);
  });

  it('extracts blunders from KaTrain sibling SGF variation branches', () => {
    const katrainSgf = `(;GM[1]FF[4]SZ[19]PB[Me]PW[Opp]
      ;B[pd]C[Winrate: B 50.0% Score: B+0.2]
      ;W[dd]C[Winrate: B 50.2% Score: B+0.3]
      (;B[pp]C[Winrate: B 38.0% Score: W+4.1 Estimated point loss: 4.4])
      (;B[dp]C[AI top variation];W[pp];B[qf])
    )`;
    const blunders = extractBlunders(katrainSgf, { minWinrateDrop: 8, minScoreDrop: 3 });
    assert.equal(blunders.length, 1);
    assert.equal(blunders[0].blunderMove.gtp, 'Q4');
    assert.equal(blunders[0].bestMove.gtp, 'D4');
    assert.deepEqual(
      blunders[0].pv.map((p) => p.gtp),
      ['D4', 'Q4', 'R14']
    );
  });

  it('extracts non-analyzed tsumego SGF puzzles via smart importer', () => {
    const tsumego = `(;GM[1]FF[4]SZ[9]GN[Corner Kill]AB[fa][fb][bc][cc][dc][ec][fc][ad][bd]AW[ca][ea][bb][cb][db][eb][ac]
      (;B[aa]C[RIGHT];W[ba];B[ab])
      (;B[ba]C[WRONG];W[aa])
    )`;
    const res = importSgfSmart(tsumego);
    assert.equal(res.mode, 'tsumego');
    assert.equal(res.drills.length, 1);
    assert.equal(res.drills[0].bestMove.gtp, 'A9');
    assert.equal(res.drills[0].blunderMove.gtp, 'B9');
    assert.deepEqual(
      res.drills[0].pv.map((p) => p.gtp),
      ['A9', 'B9', 'A8']
    );
  });

  it('Regression Bug-1: handles extreme <= 1.0% and >= 99% winrates accurately per explicit format', () => {
    // Explicit format semantics in parseWinrateValue
    assert.equal(parseWinrateValue('50', 'lizzie-info'), 0.5);
    assert.equal(parseWinrateValue('45', 'lizzie-info'), 0.45);
    assert.equal(parseWinrateValue('80', 'lizzie-info'), 0.8);
    assert.equal(parseWinrateValue('100', 'lizzie-info'), 1.0);
    assert.equal(parseWinrateValue('0', 'lizzie-info'), 0.0);
    assert.equal(parseWinrateValue('9950', 'lizzie-info'), 99.5);
    assert.equal(parseWinrateValue('10000', 'lizzie-info'), 100.0);
    assert.equal(parseWinrateValue('0.50%', 'lizzie-info'), 0.5);
    assert.equal(parseWinrateValue('0.45%', 'lizzie-info'), 0.45);
    assert.equal(parseWinrateValue('0.50', 'lizzie-info'), 50.0); // KataGo kata-analyze 0..1 float
    assert.equal(parseWinrateValue('0.0045', 'lizzie-info'), 0.45);

    assert.equal(parseWinrateValue('0.45', 'lizzie-header'), 0.45);
    assert.equal(parseWinrateValue('0.80', 'lizzie-header'), 0.8);
    assert.equal(parseWinrateValue('99.5', 'lizzie-header'), 99.5);

    assert.equal(parseWinrateValue(0.0045, 'katago-decimal'), 0.45);
    assert.equal(parseWinrateValue(0.008, 'katago-decimal'), 0.8);
    assert.equal(parseWinrateValue(0.5, 'katago-decimal'), 50.0);
    assert.equal(parseWinrateValue(0.995, 'katago-decimal'), 99.5);

    assert.equal(parseWinrateValue('0.45%', 'percent'), 0.45);
    assert.equal(parseWinrateValue('0.80%', 'percent'), 0.8);
    assert.equal(parseWinrateValue('99.5%', 'percent'), 99.5);

    // Lizzie LZ tag: White just moved, nextToPlay = BLACK; Black has 0.50% winrate (headerWr = 99.50)
    const lzExtreme = `KataGo 99.50 1200 -24.5 8.1
info move Q16 visits 800 winrate 50 scoreMean -24.5 pv Q16 D16 info move D4 visits 300 winrate 45 scoreMean -25.0 pv D4 Q4 info move R14 visits 100 winrate 80 scoreMean -24.2 pv R14`;
    const ev = parseLizzieTag(lzExtreme, BLACK, 19);
    assert.ok(ev);
    assert.ok(Math.abs(ev.blackWinrate - 0.5) < 1e-6);
    assert.ok(Math.abs(ev.bestMoves[0].toPlayWinrate - 0.5) < 1e-6);
    assert.ok(Math.abs(ev.bestMoves[0].blackWinrate - 0.5) < 1e-6);
    assert.ok(Math.abs(ev.bestMoves[1].toPlayWinrate - 0.45) < 1e-6);
    assert.ok(Math.abs(ev.bestMoves[2].toPlayWinrate - 0.8) < 1e-6);

    // Engine name containing spaces in LZ header
    const spacedEngineTag = `KataGo 1.15 Metal 0.80 1.2k 21.4
info move Q16 visits 900 winrate 9920 scoreMean 21.4 pv Q16 D4`;
    const spacedEv = parseLizzieTag(spacedEngineTag, BLACK, 19);
    assert.ok(spacedEv);
    assert.equal(spacedEv.engine, 'KataGo 1.15 Metal');
    assert.equal(spacedEv.playouts, 1200);
    assert.ok(Math.abs(spacedEv.blackWinrate - 99.2) < 1e-6);
    assert.ok(Math.abs(spacedEv.bestMoves[0].blackWinrate - 99.2) < 1e-6);

    // Comment extreme winrate parsing
    const cLow = parseCommentEval('Winrate: B 0.45% | Score: W+24.5', BLACK, WHITE, 19);
    assert.ok(cLow);
    assert.equal(cLow.blackWinrate, 0.45);
    const cHigh = parseCommentEval('Winrate: B 99.5% | Score: B+24.5', BLACK, WHITE, 19);
    assert.ok(cHigh);
    assert.equal(cHigh.blackWinrate, 99.5);

    // KataGo JSON decimal KT tag (0.005 -> 0.50%, NOT 50%)
    const ktJson = parseKataGoJsonTag(
      JSON.stringify({
        rootInfo: { winrate: 0.005, scoreLead: -22.0, visits: 400 },
        moveInfos: [{ move: 'Q16', visits: 300, winrate: 0.005, scoreLead: -22.0, pv: ['Q16', 'D4'] }],
      }),
      BLACK,
      19
    );
    assert.ok(ktJson);
    assert.ok(Math.abs(ktJson.blackWinrate - 0.5) < 1e-6);
    assert.ok(Math.abs(ktJson.bestMoves[0].blackWinrate - 0.5) < 1e-6);

    // Endgame SGF where Black's winrate stays ~0.50% -> 0.45% (winrate 50 -> 45): MUST NOT produce a fake blunder!
    const endgameSgf = `(;GM[1]FF[4]SZ[19]
      ;W[dd]LZ[KataGo 99.50 800 -24.5
info move Q16 visits 600 winrate 50 scoreMean -24.5 pv Q16 D4]
      ;B[pp]LZ[KataGo 0.45 800 24.8
info move D4 visits 600 winrate 9955 scoreMean 24.8 pv D4 Q16]
    )`;
    const falseBlunders = extractBlunders(endgameSgf, { minWinrateDrop: 8.0, minScoreDrop: 3.0 });
    assert.equal(falseBlunders.length, 0);
  });

  it('Regression Bug-2: strictly separates prevNode player LZ candidates from curNode opponent refutation moves', () => {
    // Case A: prevNode has header-only LZ (no line2 bestMoves), curNode has opponent refutation R17 in LZ.
    // Must NEVER promote opponent's refutation R17 into player's bestMove!
    const headerOnlyPrevSgf = `(;GM[1]FF[4]SZ[19]
      ;W[qf]LZ[KataGo 50.0 900 0.0]
      ;B[qh]LZ[KataGo 30.0 900 5.5
info move R17 visits 750 winrate 7000 scoreMean 5.5 pv R17 Q17 R16]
    )`;
    const drillsA = extractBlunders(headerOnlyPrevSgf, { minWinrateDrop: 8.0, minScoreDrop: 3.0 });
    assert.equal(drillsA.length, 0);

    // Case B: prevNode has player's best move O17; curNode has opponent's refutation R17
    // (even with an artificially close blackWinrate that previously polluted acceptedMoves!)
    const bothLzSgf = `(;GM[1]FF[4]SZ[19]
      ;W[qf]LZ[KataGo 50.0 900 0.0
info move O17 visits 620 winrate 5000 scoreMean 0.0 pv O17 R16 Q15]
      ;B[qh]LZ[KataGo 32.0 900 5.0
info move R17 visits 710 winrate 5050 scoreMean 0.1 pv R17 Q17 R16]
    )`;
    const drillsB = extractBlunders(bothLzSgf, { minWinrateDrop: 8.0, minScoreDrop: 3.0 });
    assert.equal(drillsB.length, 1);
    assert.equal(drillsB[0].bestMove.gtp, 'O17');
    assert.deepEqual(
      drillsB[0].acceptedMoves.map((m) => m.gtp),
      ['O17']
    );
    assert.ok(!drillsB[0].acceptedMoves.some((m) => m.gtp === 'R17'));
    assert.equal(drillsB[0].refutationMove?.gtp, 'R17');
    assert.equal(drillsB[0].refutationMove?.color, WHITE);

    // Case C: prevNode has header-only LZ, curNode has BOTH LZ (White refutation R17)
    // AND KaTrain comment ("Predicted top move was O17").
    // Must use commentBestMoves O17 as Black's answer and keep R17 strictly as refutationMove!
    const mixedCommentAndLzSgf = `(;GM[1]FF[4]SZ[19]
      ;W[qf]LZ[KataGo 50.0 900 0.0]
      ;B[qh]C[Winrate: B 32.0% | Estimated point loss: 5.2 | Predicted top move was O17 | PV: O17 R16 Q15]LZ[KataGo 32.0 900 5.2
info move R17 visits 710 winrate 6800 scoreMean 5.2 pv R17 Q17 R16]
    )`;
    const drillsC = extractBlunders(mixedCommentAndLzSgf, { minWinrateDrop: 8.0, minScoreDrop: 3.0 });
    assert.equal(drillsC.length, 1);
    assert.equal(drillsC[0].bestMove.gtp, 'O17');
    assert.deepEqual(
      drillsC[0].acceptedMoves.map((m) => m.gtp),
      ['O17']
    );
    assert.equal(drillsC[0].refutationMove?.gtp, 'R17');
    assert.equal(drillsC[0].refutationMove?.color, WHITE);
  });

  it('Clipboard SGF helper detects, cleans, and parses valid SGF while rejecting non-SGF text', () => {
    // Reject empty / plain non-SGF text
    assert.equal(isLikelySgfText(''), false);
    assert.equal(isLikelySgfText('Just a normal note from chat'), false);
    assert.equal(isLikelySgfText('(not really an sgf tree)'), false);
    assert.equal(extractSgfFromClipboardText('plain text').ok, false);
    assert.equal(parseClipboardSgf('plain text').ok, false);

    // Accept LizzieYzy clipboard copy even with UTF-8 BOM and accidental surrounding lines
    const wrapped = `${String.fromCharCode(0xfeff)}  LizzieYzy export:\n${SAMPLE_KATAGO_SGF}\n  copied from clipboard  `;
    assert.equal(isLikelySgfText(wrapped), true);
    const extracted = extractSgfFromClipboardText(wrapped);
    assert.equal(extracted.ok, true);
    assert.equal(extracted.treeCount, 1);
    assert.ok(extracted.sgf.startsWith('(;'));
    assert.ok(extracted.sgf.endsWith(')'));

    const parsed = parseClipboardSgf(wrapped, { minWinrateDrop: 8.0, minScoreDrop: 3.0 });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'blunder');
    assert.equal(parsed.drills.length, 2);
    assert.equal(parsed.drills[0].gameInfo.source, 'Clipboard.sgf');
    assert.equal(parsed.drills[0].bestMove.gtp, 'O17');
    assert.equal(parsed.drills[0].refutationMove?.gtp, 'R17');

    // Accept tsumego SGF pasted via clipboard
    const tsumegoClip = `(;GM[1]FF[4]SZ[9]AB[fa][fb][bc][cc][dc][ec][fc][ad][bd]AW[ca][ea][bb][cb][db][eb][ac](;B[aa]C[RIGHT];W[ba];B[ab])(;B[ba]C[WRONG];W[aa]))`;
    const parsedTsumego = parseClipboardSgf(tsumegoClip);
    assert.equal(parsedTsumego.ok, true);
    assert.equal(parsedTsumego.mode, 'tsumego');
    assert.equal(parsedTsumego.drills.length, 1);
    assert.equal(parsedTsumego.drills[0].bestMove.gtp, 'A9');
  });
});

// ============================================================================
// 3. FSRS-4.5 Math Tests
// ============================================================================
describe('FSRS-4.5 Scheduler (fsrs.js)', () => {
  it('uses 19 default weights and enforces retrievability bounds (0, 1]', () => {
    assert.equal(FSRS_DEFAULT_WEIGHTS.length, 19);

    assert.equal(computeRetrievability(0, 5), 1.0);
    // At t = S, R(S, S) = (1 + 1/9)^(-1) = 0.9 exactly
    assert.ok(Math.abs(computeRetrievability(10, 10) - 0.9) < 1e-12);
    // At r = 0.9, I(0.9, S) = S exactly
    assert.ok(Math.abs(computeIntervalDays(12.5, 0.9) - 12.5) < 1e-9);

    for (const t of [0, 0.5, 1, 10, 100, 10000]) {
      for (const s of [0.1, 1, 5, 50]) {
        const r = computeRetrievability(t, s);
        assert.ok(r > 0 && r <= 1, `R(${t}, ${s})=${r} out of (0,1]`);
      }
    }
  });

  it('maintains strict monotonicity Again < Hard < Good < Easy for new and review cards', () => {
    const t0 = 1_700_000_000_000;
    const newCard = createInitialCard(t0);
    const pNew = previewRatings(newCard, t0);

    assert.ok(pNew[RATING.AGAIN].intervalMs < pNew[RATING.HARD].intervalMs);
    assert.ok(pNew[RATING.HARD].intervalMs < pNew[RATING.GOOD].intervalMs);
    assert.ok(pNew[RATING.GOOD].intervalMs < pNew[RATING.EASY].intervalMs);

    // Advance to due date after Good review, then check review monotonicity
    const afterGood = pNew[RATING.GOOD].card;
    const pRev = previewRatings(afterGood, afterGood.due);
    assert.ok(pRev[RATING.AGAIN].intervalMs < pRev[RATING.HARD].intervalMs);
    assert.ok(pRev[RATING.HARD].intervalMs < pRev[RATING.GOOD].intervalMs);
    assert.ok(pRev[RATING.GOOD].intervalMs < pRev[RATING.EASY].intervalMs);
  });

  it('grows stability on repeated Good recalls and drops stability on Again lapse', () => {
    let t = 1_700_000_000_000;
    let card = createInitialCard(t);

    const stabilities = [];
    for (let i = 0; i < 4; i++) {
      const res = scheduleCard(card, RATING.GOOD, t);
      card = res.card;
      stabilities.push(card.stability);
      t = card.due;
    }

    assert.equal(card.state, CARD_STATE.REVIEW);
    assert.equal(card.reps, 4);
    assert.equal(card.lapses, 0);
    for (let i = 1; i < stabilities.length; i++) {
      assert.ok(
        stabilities[i] > stabilities[i - 1],
        `Expected stability growth: ${stabilities[i - 1]} -> ${stabilities[i]}`
      );
    }

    // Now lapse (Again) at due date
    const preLapseS = card.stability;
    const lapsed = scheduleCard(card, RATING.AGAIN, t).card;
    assert.equal(lapsed.state, CARD_STATE.RELEARNING);
    assert.equal(lapsed.lapses, 1);
    assert.ok(lapsed.stability < preLapseS, `Expected stability drop: ${preLapseS} -> ${lapsed.stability}`);
    assert.ok(lapsed.difficulty >= card.difficulty);
  });

  it('computes deck stats cleanly', () => {
    const drills = createBuiltinDrills();
    const stats = computeDeckStats(drills, [], Date.now());
    assert.equal(stats.totalCards, 30);
    assert.equal(stats.dueCount, 30);
    assert.equal(stats.reviewedCount, 0);
  });
});

// ============================================================================
// 4. Built-in 30 Puzzles Legality & Tactical Audit
// ============================================================================
describe('Built-in 30 Puzzles Legality Audit (builtin-puzzles.js + extra)', () => {
  const drills = createBuiltinDrills();

  it('contains exactly 30 distinct built-in puzzles spanning all 5 training categories', () => {
    assert.equal(drills.length, 30);
    const ids = new Set(drills.map((d) => d.id));
    assert.equal(ids.size, 30);

    const validGroups = new Set(DRILL_CATEGORIES.filter((c) => c.id !== 'all').map((c) => c.id));
    const counts = {};
    for (const d of drills) {
      const grp = inferCategoryGroup(d);
      assert.ok(validGroups.has(grp), `[${d.id}] Invalid categoryGroup: ${grp}`);
      counts[grp] = (counts[grp] || 0) + 1;
    }
    for (const grp of validGroups) {
      assert.ok((counts[grp] || 0) >= 4, `Expected >= 4 drills in category ${grp}, got ${counts[grp] || 0}`);
    }
  });

  it('proves EVERY built-in puzzle setup, blunder move, best move, and full PV are 100% legal', () => {
    for (const drill of drills) {
      const board = GoBoard.fromPosition({
        size: drill.boardSize,
        setupBlack: drill.setupBlack,
        setupWhite: drill.setupWhite,
        toPlay: drill.toPlay,
        lastMove: drill.lastMove,
      });

      // 1. Setup integrity: no overlapping stones and zero dead (0-liberty) groups on initial board
      const occupied = new Set();
      for (const s of [...drill.setupBlack, ...drill.setupWhite]) {
        const key = `${s.x},${s.y}`;
        assert.ok(!occupied.has(key), `[${drill.id}] Overlapping setup stone at ${key}`);
        occupied.add(key);
        const grp = board.getGroupAndLiberties(s.x, s.y);
        assert.ok(
          grp.liberties.length >= 1,
          `[${drill.id}] Setup stone at ${xyToGtp(s.x, s.y, drill.boardSize)} has 0 liberties!`
        );
      }

      // 2. Blunder move is legal and distinct from best move
      assert.ok(drill.blunderMove, `[${drill.id}] Missing blunderMove`);
      assert.ok(
        !(drill.blunderMove.x === drill.bestMove.x && drill.blunderMove.y === drill.bestMove.y),
        `[${drill.id}] Blunder equals best move`
      );
      const blunderCheck = board.clone().play(drill.blunderMove.x, drill.blunderMove.y, drill.toPlay);
      assert.equal(
        blunderCheck.ok,
        true,
        `[${drill.id}] Blunder move ${drill.blunderMove.gtp} is ILLEGAL: ${blunderCheck.reason}`
      );

      // 3. Best move is legal and matches PV[0]
      const bestCheck = board.clone().play(drill.bestMove.x, drill.bestMove.y, drill.toPlay);
      assert.equal(
        bestCheck.ok,
        true,
        `[${drill.id}] Best move ${drill.bestMove.gtp} is ILLEGAL: ${bestCheck.reason}`
      );
      assert.ok(drill.pv.length >= 3, `[${drill.id}] PV should have at least 3 moves`);
      assert.equal(drill.pv[0].x, drill.bestMove.x);
      assert.equal(drill.pv[0].y, drill.bestMove.y);

      // 4. Entire PV sequence plays out 100% legally on the real Go rules engine
      const sim = board.clone();
      for (let i = 0; i < drill.pv.length; i++) {
        const step = drill.pv[i];
        const res = sim.play(step.x, step.y, step.color);
        assert.equal(
          res.ok,
          true,
          `[${drill.id}] PV step #${i + 1} (${step.gtp}) ILLEGAL: ${res.reason}`
        );
      }
    }
  });

  it('verifies actual tactical captures happen in capture-based built-in puzzles', () => {
    const byId = Object.fromEntries(drills.map((d) => [d.id, d]));

    const runPv = (drill) => {
      const b = GoBoard.fromPosition({
        size: drill.boardSize,
        setupBlack: drill.setupBlack,
        setupWhite: drill.setupWhite,
        toPlay: drill.toPlay,
      });
      for (const step of drill.pv) {
        const r = b.play(step.x, step.y, step.color);
        assert.equal(r.ok, true);
      }
      return b;
    };

    // P01 Net: captures 3 White stones (E5, F5, E6)
    assert.equal(runPv(byId['builtin-01-geta-net']).captures[BLACK], 3);
    // P02 Snapback: White captures 1 Black stone, then Black snaps back and captures 5 White stones!
    const p02 = runPv(byId['builtin-02-snapback']);
    assert.equal(p02.captures[WHITE], 1);
    assert.equal(p02.captures[BLACK], 5);
    // P04 Corner Vital: Black captures White A7
    assert.equal(runPv(byId['builtin-04-corner-vital']).captures[BLACK], 1);
    // P05 Wedge Cut: Black E8 captures E7 (1 stone), then after W F9, B E9 captures F8,G8,F9 (3 stones) -> 4 total!
    const p05 = runPv(byId['builtin-05-wedge-cut']);
    assert.equal(p05.captures[BLACK], 4);
    // P06 Damezumari Connect-and-Die: Black captures ALL 9 White stones!
    assert.equal(runPv(byId['builtin-06-damezumari']).captures[BLACK], 9);
    // P10 Ko Capture: Black captures G8 Ko stone on move 1 (creating real Ko at G8!)
    const p10Board = GoBoard.fromPosition({
      size: 9,
      setupBlack: byId['builtin-10-ko-capture'].setupBlack,
      setupWhite: byId['builtin-10-ko-capture'].setupWhite,
      toPlay: BLACK,
    });
    const koRes = p10Board.play(byId['builtin-10-ko-capture'].pv[0].x, byId['builtin-10-ko-capture'].pv[0].y, BLACK);
    assert.equal(koRes.captured.length, 1);
    assert.ok(koRes.koPoint, 'P10 move 1 should establish a real Ko point');
    // P11 Squeeze (Shibori): White captures Black Q16 on move 2
    assert.equal(runPv(byId['builtin-11-shibori-squeeze']).captures[WHITE], 1);
    // P12 Double Atari: Black captures 2 White stones (G5, G6)
    assert.equal(runPv(byId['builtin-12-double-atari']).captures[BLACK], 2);
    // P13 Straight Three Kill: Black captures all 8 White stones
    assert.equal(runPv(byId['builtin-13-straight-three-kill']).captures[BLACK], 8);
    // P14 Bulky Five Kill: Black captures all 8 White stones
    assert.equal(runPv(byId['builtin-14-bulky-five-kill']).captures[BLACK], 8);
    // P15 Golden Chicken on One Leg: Black captures all 7 White stones
    assert.equal(runPv(byId['builtin-15-golden-chicken']).captures[BLACK], 7);
    // P16 Corner Live at 1-2: Black captures White B9 throw-in to secure 2nd eye
    assert.equal(runPv(byId['builtin-16-corner-live-descent']).captures[BLACK], 1);
    // P17 Ko for Life: Move 1 captures W B8 and triggers real Ko point at B8
    const p17Board = GoBoard.fromPosition({
      size: 9,
      setupBlack: byId['builtin-17-ko-live-capture'].setupBlack,
      setupWhite: byId['builtin-17-ko-live-capture'].setupWhite,
      toPlay: BLACK,
    });
    const p17Ko = p17Board.play(byId['builtin-17-ko-live-capture'].pv[0].x, byId['builtin-17-ko-live-capture'].pv[0].y, BLACK);
    assert.equal(p17Ko.captured.length, 1);
    assert.ok(p17Ko.koPoint, 'P17 move 1 should establish a real Ko point');
    assert.equal(xyToGtp(p17Ko.koPoint.x, p17Ko.koPoint.y, 9), 'B8');
    // P18 Edge Clamp Counter-Atari: Black captures 4 White stones
    assert.equal(runPv(byId['builtin-18-edge-clamp-atari']).captures[BLACK], 4);
    // P19 Severing Cut Atari: Black captures 6 White stones
    assert.equal(runPv(byId['builtin-19-sever-cut-atari']).captures[BLACK], 6);
    // P26 Endgame Edge Cut: Black captures 4 White stones
    assert.equal(runPv(byId['builtin-26-edge-wedge-yose']).captures[BLACK], 4);
  });
});

// ============================================================================
// 5. Yose Value Lab Math Engine & 10 Exercises Audit (yose-trainer.js)
// ============================================================================
describe('Yose Value Lab Math Engine & Exercises (yose-trainer.js)', () => {
  it('computes exact Deiri, Gote-Equivalent, and Miai Temperature across all 4 initiative types', () => {
    const gote = computeYoseMetrics({ type: YOSE_TYPE.GOTE, blackFirst: -2, whiteFirst: -11 });
    assert.equal(gote.deiri, 9);
    assert.equal(gote.multiplier, 1);
    assert.equal(gote.goteEquivalent, 9);
    assert.equal(gote.temperature, 4.5);

    const sente = computeYoseMetrics({ type: YOSE_TYPE.SENTE, blackFirst: 3, whiteFirst: -2 });
    assert.equal(sente.deiri, 5);
    assert.equal(sente.multiplier, 2);
    assert.equal(sente.goteEquivalent, 10);
    assert.equal(sente.temperature, 5);

    const revSente = computeYoseMetrics({ type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 4, whiteFirst: -2 });
    assert.equal(revSente.deiri, 6);
    assert.equal(revSente.multiplier, 2);
    assert.equal(revSente.goteEquivalent, 12);
    assert.equal(revSente.temperature, 6);

    const dblSente = computeYoseMetrics({ type: YOSE_TYPE.DOUBLE_SENTE, blackFirst: 2, whiteFirst: -2 });
    assert.equal(dblSente.deiri, 4);
    assert.equal(dblSente.multiplier, 4);
    assert.equal(dblSente.goteEquivalent, 16);
    assert.equal(dblSente.temperature, 8);
  });

  it('orders competing endgame moves accurately including Double-Sente > Sente > Reverse-Sente > Gote tie-break', () => {
    // 5-pt sente (equiv 10) beats 8-pt gote (equiv 8), while 13-pt gote beats 5-pt reverse sente (equiv 10)
    const r1 = rankYoseOptions([
      { id: 'G8', type: YOSE_TYPE.GOTE, blackFirst: 4, whiteFirst: -4 },
      { id: 'S5', type: YOSE_TYPE.SENTE, blackFirst: 3, whiteFirst: -2 },
    ]);
    assert.equal(r1[0].id, 'S5');

    const r2 = rankYoseOptions([
      { id: 'RS5', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 2.5, whiteFirst: -2.5 },
      { id: 'G13', type: YOSE_TYPE.GOTE, blackFirst: 7, whiteFirst: -6 },
    ]);
    assert.equal(r2[0].id, 'G13');

    // Exact 10-pt equivalent tie-break: Double-Sente (2.5x4) > Sente (5x2) > Reverse-Sente (5x2) > Gote (10x1)
    const tied = rankYoseOptions([
      { id: 'G', type: YOSE_TYPE.GOTE, blackFirst: 5, whiteFirst: -5 },
      { id: 'RS', type: YOSE_TYPE.REVERSE_SENTE, blackFirst: 2.5, whiteFirst: -2.5 },
      { id: 'S', type: YOSE_TYPE.SENTE, blackFirst: 2.5, whiteFirst: -2.5 },
      { id: 'DS', type: YOSE_TYPE.DOUBLE_SENTE, blackFirst: 1.25, whiteFirst: -1.25 },
    ]);
    assert.deepEqual(
      tied.map((x) => x.id),
      ['DS', 'S', 'RS', 'G']
    );
  });

  it('validates all 10 Yose Value Lab exercises and offline SVG mini-goban rendering', () => {
    assert.equal(YOSE_EXERCISES.length, 10);
    const ids = new Set(YOSE_EXERCISES.map((e) => e.id));
    assert.equal(ids.size, 10);

    for (const ex of YOSE_EXERCISES) {
      assert.ok(ex.title && ex.titleEn && ex.explanation && ex.explanationEn, `[${ex.id}] Missing bilingual text`);
      if (ex.mode === 'priority') {
        assert.ok(ex.options.length >= 3, `[${ex.id}] Expected >= 3 options`);
        const ranked = rankYoseOptions(ex.options);
        for (const opt of ranked) {
          assert.ok(opt.metrics.deiri > 0, `[${ex.id}/${opt.id}] Deiri must be > 0`);
          const svg = renderMiniYoseSvg(opt.diagram, opt.id);
          assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
          assert.ok(!/https?:\/\//i.test(svg), 'Mini SVG must have zero external URLs');
        }
        // Top #1 move must be strictly unique (no identical equiv + tiePriority tie at the top)
        assert.ok(
          ranked[0].metrics.goteEquivalent > ranked[1].metrics.goteEquivalent ||
            ranked[0].metrics.tiePriority > ranked[1].metrics.tiePriority,
          `[${ex.id}] Ambiguous #1 winner between ${ranked[0].id} and ${ranked[1].id}`
        );
      } else if (ex.mode === 'deiri') {
        const m = computeYoseMetrics(ex.focalOption);
        const correctChoices = ex.choices.filter((c) => c.correct);
        assert.equal(correctChoices.length, 1, `[${ex.id}] Expected exactly 1 correct choice`);
        assert.equal(correctChoices[0].deiri, m.deiri, `[${ex.id}] Correct choice Deiri mismatch`);
        assert.equal(correctChoices[0].equiv, m.goteEquivalent, `[${ex.id}] Correct choice Equiv mismatch`);
        const svg = renderMiniYoseSvg(ex.focalOption.diagram, ex.focalOption.id);
        assert.ok(svg.startsWith('<svg') && svg.endsWith('</svg>'));
      } else {
        assert.fail(`[${ex.id}] Unknown mode: ${ex.mode}`);
      }
    }
  });
});

// ============================================================================
// 6. LizzieYzy Localhost URL Validator & Live Fetcher Safety Audit
// ============================================================================
describe('LizzieYzy Localhost Endpoint Validator & Fetcher (sgf-katago.js)', () => {
  it('accepts strictly loopback endpoints and rejects external/LAN/spoofed/non-HTTP URLs', () => {
    assert.equal(validateLizzieYzyEndpoint(DEFAULT_LIZZIEYZY_ENDPOINT).ok, true);
    assert.equal(validateLizzieYzyEndpoint('http://localhost:8080/api/current.sgf').ok, true);
    assert.equal(validateLizzieYzyEndpoint('http://127.0.0.1:9090/sgf').ok, true);
    assert.equal(validateLizzieYzyEndpoint('http://[::1]:8080/api/current.sgf').ok, true);
    assert.equal(validateLizzieYzyEndpoint('https://127.0.0.1:8443/api/current.sgf').ok, true);

    const rejected = [
      '',
      '   ',
      'not-a-url',
      'https://example.com/api/current.sgf',
      'http://localhost.evil.com:8080/api/current.sgf',
      'http://127.0.0.1.evil.com/api/current.sgf',
      'http://192.168.1.5:8080/api/current.sgf',
      'http://10.0.0.2:8080/api/current.sgf',
      'http://0.0.0.0:8080/api/current.sgf',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://user:pass@127.0.0.1:8080/api/current.sgf',
    ];
    for (const bad of rejected) {
      assert.equal(validateLizzieYzyEndpoint(bad).ok, false, `Should reject unsafe URL: ${bad}`);
    }
  });

  it('fetches live SGF over loopback and blocks non-loopback requests before hitting fetch', async () => {
    let fetchCalled = false;
    const blocked = await fetchLizzieYzySgf('https://evil.example/api/current.sgf', {
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true, text: async () => SAMPLE_KATAGO_SGF };
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorType, 'invalid_url');
    assert.equal(fetchCalled, false);

    // Valid loopback SGF response
    const okRes = await fetchLizzieYzySgf(DEFAULT_LIZZIEYZY_ENDPOINT, {
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => SAMPLE_KATAGO_SGF }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.treeCount, 1);
    assert.ok(okRes.sgf.startsWith('(;'));

    // HTTP 500 error handling
    const httpErr = await fetchLizzieYzySgf(DEFAULT_LIZZIEYZY_ENDPOINT, {
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'err' }),
    });
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.errorType, 'http_error');
    assert.equal(httpErr.status, 500);

    // Non-SGF response body handling
    const badBody = await fetchLizzieYzySgf(DEFAULT_LIZZIEYZY_ENDPOINT, {
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>Not SGF</html>' }),
    });
    assert.equal(badBody.ok, false);
    assert.equal(badBody.errorType, 'invalid_sgf');

    // Network connection refused handling
    const netErr = await fetchLizzieYzySgf(DEFAULT_LIZZIEYZY_ENDPOINT, {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(netErr.ok, false);
    assert.equal(netErr.errorType, 'network_error');
  });
});
