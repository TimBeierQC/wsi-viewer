"""Tile server for the WSI Viewer VS Code extension.

Opens one whole-slide image with OpenSlide and serves Deep Zoom tiles on
127.0.0.1. Prints one JSON line to stdout when ready ({"port": ...}) or on
failure ({"error": ..., "message": ...}). Exits when stdin closes, i.e. when
the editor that started it goes away.
"""

import argparse
import io
import json
import math
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


try:
    import openslide
    from openslide.deepzoom import DeepZoomGenerator
    from PIL import Image
except Exception as exc:  # ImportError, or OSError when the C library is missing
    emit({
        "error": "missing_openslide",
        "message": f"{type(exc).__name__}: {exc}",
        "python": sys.executable,
    })
    sys.exit(1)

TILE_SIZE = 254
OVERLAP = 1
TILE_RE = re.compile(r"^/tile/(\d+)/(\d+)_(\d+)\.jpeg$")
ASSOC_RE = re.compile(r"^/associated/(.+)\.jpeg$")


def to_float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def to_jpeg(image, quality):
    if image.mode == "RGBA":  # associated images: flatten onto white
        background = Image.new("RGB", image.size, (255, 255, 255))
        background.paste(image, mask=image.split()[3])
        image = background
    elif image.mode != "RGB":
        image = image.convert("RGB")
    buf = io.BytesIO()
    image.save(buf, "JPEG", quality=quality)
    return buf.getvalue()


def slide_file_bytes(path):
    """Size on disk. MIRAX (.mrxs) keeps its data in a folder next to the index file."""
    total = os.path.getsize(path)
    stem, ext = os.path.splitext(path)
    if ext.lower() == ".mrxs" and os.path.isdir(stem):
        for root, _dirs, files in os.walk(stem):
            for name in files:
                try:
                    total += os.path.getsize(os.path.join(root, name))
                except OSError:
                    pass
    return total


class Slide:
    def __init__(self, path, quality):
        self.slide = openslide.open_slide(path)
        self.dz = DeepZoomGenerator(self.slide, tile_size=TILE_SIZE,
                                    overlap=OVERLAP, limit_bounds=True)
        self.quality = quality
        self.lock = threading.Lock()
        self.thumb = None
        props = self.slide.properties
        width, height = self.dz.level_dimensions[-1]
        self.info = {
            "width": width,
            "height": height,
            "tileSize": TILE_SIZE,
            "overlap": OVERLAP,
            "dzLevels": self.dz.level_count,
            "boundsX": int(props.get(openslide.PROPERTY_NAME_BOUNDS_X, 0) or 0),
            "boundsY": int(props.get(openslide.PROPERTY_NAME_BOUNDS_Y, 0) or 0),
            "slideWidth": self.slide.dimensions[0],
            "slideHeight": self.slide.dimensions[1],
            "levelDimensions": [list(d) for d in self.slide.level_dimensions],
            "levelDownsamples": list(self.slide.level_downsamples),
            "mppX": to_float(props.get(openslide.PROPERTY_NAME_MPP_X)),
            "mppY": to_float(props.get(openslide.PROPERTY_NAME_MPP_Y)),
            "objectivePower": to_float(props.get(openslide.PROPERTY_NAME_OBJECTIVE_POWER)),
            "vendor": props.get(openslide.PROPERTY_NAME_VENDOR) or "unknown",
            "associated": sorted(self.slide.associated_images.keys()),
            "properties": dict(props),
            "openslideVersion": openslide.__library_version__,
            "fileBytes": slide_file_bytes(path),
        }

    def tile(self, level, col, row):
        return to_jpeg(self.dz.get_tile(level, (col, row)), self.quality)

    def thumbnail(self, max_size=512):
        """Overview of exactly the region the viewer shows (respects slide bounds)."""
        bx, by = self.info["boundsX"], self.info["boundsY"]
        bw, bh = self.info["width"], self.info["height"]
        level = self.slide.get_best_level_for_downsample(max(bw, bh) / max_size)
        ds = self.slide.level_downsamples[level]
        size = (max(1, math.ceil(bw / ds)), max(1, math.ceil(bh / ds)))
        image = self.slide.read_region((bx, by), level, size)
        image.thumbnail((max_size, max_size), Image.LANCZOS)
        return to_jpeg(image, 90)

    def associated(self, name):
        image = self.slide.associated_images[name]
        return to_jpeg(image, 90)


def make_handler(slide, token):
    prefix = "/" + token

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # keep stderr quiet
            pass

        def send(self, status, body, content_type, cache=True):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            if cache:
                self.send_header("Cache-Control", "private, max-age=3600")
            self.end_headers()
            self.wfile.write(body)

        def fail(self, status, message):
            self.send(status, message.encode(), "text/plain; charset=utf-8", cache=False)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if not path.startswith(prefix + "/"):
                return self.fail(403, "forbidden")
            path = path[len(prefix):]
            try:
                if path == "/info":
                    body = json.dumps(slide.info).encode()
                    return self.send(200, body, "application/json", cache=False)
                if path == "/thumbnail.jpeg":
                    with slide.lock:
                        if slide.thumb is None:
                            slide.thumb = slide.thumbnail()
                    return self.send(200, slide.thumb, "image/jpeg")
                m = TILE_RE.match(path)
                if m:
                    level, col, row = (int(g) for g in m.groups())
                    return self.send(200, slide.tile(level, col, row), "image/jpeg")
                m = ASSOC_RE.match(path)
                if m:
                    name = unquote(m.group(1))
                    if name not in slide.slide.associated_images:
                        return self.fail(404, "no such associated image")
                    return self.send(200, slide.associated(name), "image/jpeg")
                return self.fail(404, "not found")
            except ValueError as exc:  # bad level / address
                return self.fail(404, str(exc))
            except BrokenPipeError:
                pass
            except Exception as exc:
                return self.fail(500, f"{type(exc).__name__}: {exc}")

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--slide", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--quality", type=int, default=85)
    args = parser.parse_args()

    try:
        slide = Slide(args.slide, max(10, min(100, args.quality)))
    except openslide.OpenSlideUnsupportedFormatError:
        emit({"error": "unsupported", "message": "OpenSlide does not recognise this file format."})
        sys.exit(1)
    except Exception as exc:
        emit({"error": "open_failed", "message": f"{type(exc).__name__}: {exc}"})
        sys.exit(1)

    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(slide, args.token))
    server.daemon_threads = True

    def watch_stdin():
        try:
            while sys.stdin.read(4096):
                pass
        except Exception:
            pass
        server.shutdown()

    threading.Thread(target=watch_stdin, daemon=True).start()
    emit({"port": server.server_address[1], "python": sys.executable})
    try:
        server.serve_forever()
    finally:
        slide.slide.close()


if __name__ == "__main__":
    main()
