#!/usr/bin/env python3
"""Create a local Overtune Slides deck folder from a multi-page PDF.

Renders one JPEG per source page with the already-installed `pdftoppm` (poppler),
keeping each page's aspect ratio and capping the page's longer side, and writes a
deterministic Slides-contract folder: `deck.json`, `index.html` and one standalone
`page-N.html` per page. Every image is embedded as a UTF-8/ASCII JPEG data URI, so
the whole deck can be passed to `artifact_create` or `artifact_update` through the
`files` map (text only) as well as via `directory`.

No third-party Python packages and no network access are used. The output folder is
always new: an existing path is refused. Contents are deterministic for the same PDF,
max side and quality. Artifact limits are checked from rendered file sizes before any
JPEG is read into RAM: 513-page pdftoppm cap (Slides allows 512), 25 MiB per file and
100 MiB across all files. Both `index.html` and each `page-N.html` embed their pages
as data URIs, so the duplicated images count toward those limits.

Usage:
  python3 skills/overtune-artifacts/scripts/pdf_to_slides.py <source.pdf> \\
    [--out NEW_FOLDER] [--max-side 1280] [--quality 80]
"""

import argparse
import base64
import html
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

MAX_PAGES = 512
MAX_FILE_BYTES = 25 * 1024 * 1024
MAX_TOTAL_BYTES = 100 * 1024 * 1024
DATA_URI_PREFIX = "data:image/jpeg;base64,"

CSS = """
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 100%; height: 100%; background: #eef2f8; }
  main { display: grid; place-items: center; width: 100%; height: 100dvh; margin: 0; padding: 0; }
  section[data-slide] { width: min(100vw, 177.77778dvh); aspect-ratio: 16 / 9; display: grid; place-items: center; background: #fff; overflow: hidden; }
  section[data-slide][hidden] { display: none !important; }
  section[data-slide] img { display: block; width: 100%; height: 100%; object-fit: contain; }
"""


def render_pages(pdf: Path, max_side: int, quality: int, temp_dir: Path) -> list[Path]:
    pdftoppm = shutil.which("pdftoppm")
    if not pdftoppm:
        raise RuntimeError("pdftoppm is not available on PATH; install poppler or use another existing PDF renderer")
    prefix = temp_dir / "page"
    cmd = [
        pdftoppm,
        "-f",
        "1",
        "-l",
        str(MAX_PAGES + 1),
        "-jpeg",
        "-scale-to",
        str(max_side),
        "-jpegopt",
        f"quality={quality}",
        str(pdf),
        str(prefix),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise RuntimeError(f"pdftoppm failed ({result.returncode}): {detail}")
    rendered = sorted(
        temp_dir.glob("page-*.jpg"),
        key=lambda p: int(p.stem.rsplit("-", 1)[1]),
    )
    if not rendered:
        raise RuntimeError("pdftoppm produced no pages for this PDF")
    if len(rendered) > MAX_PAGES:
        raise RuntimeError(f"PDF has more than {MAX_PAGES} pages; Slides supports 1..{MAX_PAGES}")
    return rendered


def section(index: int, data_uri: str, hidden: bool) -> str:
    hidden_attr = " hidden" if hidden else ""
    return (
        f'<section data-slide="page-{index}"{hidden_attr}>'
        f'<img src="{data_uri}" alt="Source PDF page {index}"></section>'
    )


def page_doc(index: int, slide: str, safe_title: str) -> str:
    return f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{safe_title} — page {index}</title>
<style>{CSS}</style></head>
<body><main>
{slide}
</main></body>
</html>
"""


def index_doc(slides: list[str], safe_title: str) -> str:
    return f"""<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{safe_title}</title>
<style>{CSS}</style></head>
<body><main>
{chr(10).join(slides)}
</main></body>
</html>
"""


def data_uri_len(jpeg_bytes: int) -> int:
    return len(DATA_URI_PREFIX) + 4 * ((jpeg_bytes + 2) // 3)


def plan_sizes(paths: list[Path], title: str) -> tuple[str, str]:
    """Check artifact file and total limits from disk sizes before reading JPEGs."""
    safe_title = html.escape(title)
    order = [f"page-{i}" for i in range(1, len(paths) + 1)]
    deck = {"v": 4, "title": title, "cover": "page-1", "order": order}
    deck_text = json.dumps(deck, ensure_ascii=False, separators=(",", ":")) + "\n"
    total = len(deck_text.encode("utf-8"))
    index_size = len(index_doc([], safe_title).encode("utf-8"))
    for i, path in enumerate(paths, 1):
        uri_len = data_uri_len(path.stat().st_size)
        s_len_visible = len(section(i, "", False)) + uri_len
        s_len_index = len(section(i, "", i != 1)) + uri_len
        index_size += s_len_index + (1 if i > 1 else 0)
        p_size = len(page_doc(i, "", safe_title).encode("utf-8")) + s_len_visible
        name = f"page-{i}.html"
        if p_size > MAX_FILE_BYTES:
            raise RuntimeError(
                f"{name} is {p_size} bytes, over the {MAX_FILE_BYTES} byte per-file artifact limit; "
                "lower --max-side or --quality"
            )
        total += p_size
    if index_size > MAX_FILE_BYTES:
        raise RuntimeError(
            f"index.html is {index_size} bytes, over the {MAX_FILE_BYTES} byte per-file artifact limit; "
            "lower --max-side, --quality, or split the source PDF"
        )
    total += index_size
    if total > MAX_TOTAL_BYTES:
        raise RuntimeError(
            f"deck is {total} bytes, over the {MAX_TOTAL_BYTES} byte total artifact limit; "
            "lower --max-side, --quality, or split the source PDF"
        )
    return deck_text, safe_title


def build_files(paths: list[Path], deck_text: str, safe_title: str) -> dict[str, str]:
    sections: list[str] = []
    files: dict[str, str] = {"deck.json": deck_text}
    for i, path in enumerate(paths, 1):
        jpeg = path.read_bytes()
        uri = DATA_URI_PREFIX + base64.b64encode(jpeg).decode("ascii")
        del jpeg
        sections.append(section(i, uri, i != 1))
        files[f"page-{i}.html"] = page_doc(i, section(i, uri, False), safe_title)
    files["index.html"] = index_doc(sections, safe_title)
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description="Render a multi-page PDF into a deterministic Overtune Slides deck folder.")
    parser.add_argument("pdf", type=Path, help="source multi-page PDF")
    parser.add_argument("--out", type=Path, help="new output folder (must not already exist); default: a new temp folder in cwd")
    parser.add_argument("--max-side", "--width", dest="max_side", type=int, default=1280, help="maximum rendered page side in px, preserving aspect ratio (default: 1280)")
    parser.add_argument("--quality", type=int, default=80, help="JPEG quality 1..100 (default: 80)")
    args = parser.parse_args()

    if not args.pdf.is_file():
        print(f"pdf_to_slides: not a file: {args.pdf}", file=sys.stderr)
        return 2
    if not (320 <= args.max_side <= 4096):
        print("pdf_to_slides: --max-side must be between 320 and 4096", file=sys.stderr)
        return 2
    if not (1 <= args.quality <= 100):
        print("pdf_to_slides: --quality must be between 1 and 100", file=sys.stderr)
        return 2
    if args.out is not None and os.path.lexists(args.out.expanduser()):
        print(f"pdf_to_slides: refusing to overwrite existing path: {args.out}", file=sys.stderr)
        return 2

    try:
        with tempfile.TemporaryDirectory(prefix="overtune-pdf-pages-") as temp_dir:
            paths = render_pages(args.pdf.expanduser(), args.max_side, args.quality, Path(temp_dir))
            title = args.pdf.stem
            deck_text, safe_title = plan_sizes(paths, title)
            files = build_files(paths, deck_text, safe_title)
            total = sum(len(text.encode("utf-8")) for text in files.values())
            if args.out is None:
                dest = Path(tempfile.mkdtemp(prefix="overtune-pdf-slides-", dir=Path.cwd()))
            else:
                dest = args.out.expanduser()
                dest.mkdir(parents=True, exist_ok=False)
            for name, text in files.items():
                (dest / name).write_text(text, encoding="utf-8", newline="\n")
    except (OSError, RuntimeError) as error:
        print(f"pdf_to_slides: {error}", file=sys.stderr)
        return 1

    print(f"deck folder: {dest.resolve()}")
    print(f"slides: {len(paths)}")
    print(f"total bytes: {total}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
