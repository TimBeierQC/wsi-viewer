# WSI Viewer for VS Code

Open whole-slide images directly in VS Code with smooth pan and zoom.

Supported (anything [OpenSlide](https://openslide.org) reads): Aperio `.svs`, Hamamatsu `.ndpi` / `.vms` / `.vmu`, MIRAX `.mrxs`, Leica `.scn`, Ventana `.bif`, Sakura `.svslide`, and tiled pyramidal `.tif` / `.tiff`.

## Features

- Deep-zoom pan/zoom (scroll, drag, double-click, `+` / `-`, `0` to fit)
- Minimap: click or drag to move, double-click to fit the whole slide
- Magnification readout and presets (1× … 40×) from the scanner's objective power
- Scale bar in µm / mm from the slide's microns-per-pixel
- Cursor position in level-0 pixels and µm
- **Copy view** puts an OpenSlide `read_region(...)` call for the visible area on the clipboard
- **Info** (`i`): vendor, pixel size, file size in GB, pyramid levels, label / macro / thumbnail images, searchable property list.
  Drag its left edge to resize (double-click resets); the width is remembered.

## Requirements

A Python 3 interpreter with OpenSlide:

```bash
python -m pip install openslide-python openslide-bin pillow
```

`openslide-bin` ships the OpenSlide C library, so no Homebrew install is needed.

The extension uses, in order:
1. the `wsiViewer.pythonPath` setting, if set
2. the interpreter selected in the Python extension (`Python: Select Interpreter`)
3. `python3` (`python` on Windows)

If no usable Python is found, the extension offers to install the Python extension for you.
**WSI Viewer: Select Python Interpreter** (command palette, or the button on the error page) lists
the interpreters it finds — workspace `.venv`s, conda/mamba envs, pyenv, `PATH` — marks which ones
have OpenSlide, and also lets you browse for or type a path. It works without the Python extension.
The chosen path is saved per machine, so a cluster and a laptop can each keep their own.
If OpenSlide is missing, the editor shows a button to install it into that interpreter.

## Usage

`.svs`, `.ndpi`, `.mrxs`, `.scn`, `.bif`, `.vms`, `.vmu`, `.svslide` open in the viewer automatically.
For `.tif` / `.tiff`, right-click the file → **Open in WSI Viewer** (or *Reopen Editor With… → WSI Viewer*).

## How it works

Each open slide starts `server/wsi_server.py`, which serves Deep Zoom tiles over `127.0.0.1` on a random port behind a random token. The webview displays them with [OpenSeadragon](https://openseadragon.github.io) (BSD-3-Clause, bundled in `media/openseadragon`). The server stops when the editor tab closes.

Works in Remote-SSH / WSL / containers too: the server runs next to the files and VS Code forwards the port to the webview. The remote side needs Python with OpenSlide.

## Settings

| Setting | Default | |
|---|---|---|
| `wsiViewer.pythonPath` | `""` | Python with OpenSlide; empty = Python extension's interpreter |
| `wsiViewer.jpegQuality` | `85` | JPEG quality of tiles |
