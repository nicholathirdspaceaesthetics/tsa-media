# Reel kit (Social Content Studio)

Studio page: https://claude.ai/artifact/EK3nozdyXBq5EYfzeSZ1TD (requests + taste in its database).

- `fx.css`, `fx.js`: the effects layer. The studio preview and the renderer share them, so what the team previews is what gets rendered.
- `stickers.json` / `stickers/`: fine-line cream sticker set (replaces the rejected `_studio/stickers`).
- `render.html` + `render.js`: `node render.js timeline.json outdir` renders 1080x1920 frames at 30 fps.
  - `"image": "x.jpg"` renders a moving still with effects (JPEG frames).
  - `"transparent": true` renders only the effects layer as PNGs with alpha, to overlay on video cut with ffmpeg:
    `ffmpeg -i base.mp4 -framerate 30 -i fx/f%05d.png -filter_complex "[0][1]overlay" ...`
- `src.html` + `build.py`: studio page source (build.py inlines fx/stickers into index.html).
