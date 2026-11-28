#!/usr/bin/env python3
"""
Build standalone zero-CDN single-file index.html from dev.html and src/*.
Works directly over file:// or GitHub Pages without any local server or external assets.
"""

from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "src"

MODULE_ORDER = [
    "go-engine.js",
    "fsrs.js",
    "sgf-katago.js",
    "builtin-puzzles-extra.js",
    "builtin-puzzles.js",
    "yose-trainer.js",
    "audio.js",
    "i18n.js",
    "board-renderer.js",
    "app.js",
]

IMPORT_RE = re.compile(
    r"^\s*import\s+(?:[\s\S]*?)\s+from\s+['\"][^'\"]+['\"];?\s*$",
    re.MULTILINE,
)
EXPORT_DECL_RE = re.compile(
    r"^(\s*)export\s+(?=(?:const|let|var|function|class|async\s+function)\b)",
    re.MULTILINE,
)


def strip_esm(code: str) -> str:
    code = IMPORT_RE.sub("", code)
    code = EXPORT_DECL_RE.sub(r"\1", code)
    return code.strip()


def build() -> Path:
    html = (ROOT / "dev.html").read_text(encoding="utf-8")
    css = (SRC / "styles.css").read_text(encoding="utf-8")

    bundled_parts = ["(function () {", "'use strict';"]
    for mod in MODULE_ORDER:
        raw = (SRC / mod).read_text(encoding="utf-8")
        cleaned = strip_esm(raw)
        bundled_parts.append(f"\n// ===== {mod} =====\n{cleaned}")
    bundled_parts.append("\n})();")
    js_bundle = "\n".join(bundled_parts)

    # Escape </script> if any ever occurred inside string literals
    js_bundle = js_bundle.replace("</script>", "<\\/script>")

    css_tag = '<link rel="stylesheet" href="./src/styles.css" />'
    js_tag = '<script type="module" src="./src/app.js"></script>'

    if css_tag not in html:
        raise RuntimeError(f"Missing expected stylesheet link tag: {css_tag}")
    if js_tag not in html:
        raise RuntimeError(f"Missing expected script tag: {js_tag}")

    out_html = html.replace(css_tag, f"<style>\n{css}\n</style>")
    out_html = out_html.replace(js_tag, f"<script>\n{js_bundle}\n</script>")

    # Sanity check: verify zero external CDN references (http:// or https:// in tags)
    ext_refs = re.findall(r"(?:src|href)=[\"']https?://[^\"']+[\"']", out_html, re.IGNORECASE)
    if ext_refs:
        raise RuntimeError(f"External CDN references detected: {ext_refs}")

    out_path = ROOT / "index.html"
    out_path.write_text(out_html, encoding="utf-8")
    print(f"Built {out_path} ({len(out_html):,} bytes, zero external CDN refs)")
    return out_path


if __name__ == "__main__":
    build()
