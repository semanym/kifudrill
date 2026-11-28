# KifuDrill

Go (Baduk / Weiqi) blunder extractor, tsumego trainer, Yose (endgame) value lab, and FSRS-4.5 spaced-repetition study app — running 100% locally in a single zero-CDN HTML file.

**Live Demo:** https://semanym.github.io/kifudrill/

## Features

- **KataGo / LizzieYzy / KaTrain Blunder Extraction**: Drag-and-drop `.sgf` files, paste SGF directly (`Ctrl+V` / `Cmd+V`), or pull live games from a local LizzieYzy loopback endpoint. Automatically parses `LZ`/`LZOP` tags, KaTrain sibling variation trees, KataGo comments, and non-analyzed tsumego SGF collections.
- **FSRS-4.5 Spaced Repetition**: Full 19-parameter FSRS-4.5 scheduler with Again / Hard / Good / Easy intervals, stability/difficulty/retrievability telemetry, and deck statistics persisted in browser `localStorage`.
- **30 Built-in Legality-Verified Drills**: Covers Life & Death, Tesuji, Shape, Endgame, and Real-Game Blunders across 9×9, 13×13, and 19×19 boards, with local-zoom view, hints, and KataGo principal variation (PV) replay.
- **Yose Value Lab**: 10 interactive endgame exercises covering Deiri calculation, initiative multipliers (Gote 1×, Sente / Reverse-Sente 2×, Double-Sente 4×), and Miai temperature comparison.
- **Offline & Zero Dependencies**: No backend, no external CDNs, bilingual UI (中文 / English), synthesized Web Audio stone-clack sound effects, and full Go rules engine (liberties, multi-group captures, suicide prevention, simple Ko).

## Usage

- **Online**: Open https://semanym.github.io/kifudrill/
- **Offline**: Download `index.html` and open it directly in any modern browser (`file://`).

## Development & Testing

```bash
# Run unit & puzzle legality test suite (Node.js 18+)
node tests/test_kifudrill.mjs

# Rebuild single-file index.html from dev.html + src/*
python3 build_singlefile.py
```

## License

[MIT](LICENSE)
