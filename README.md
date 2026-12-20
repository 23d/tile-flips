# Tile Flips

**[Live demo](https://23d.github.io/tile-flips/)** · MIT licensed · runs entirely in the browser

![A radial tile-flip transition mid-flight](docs/hero.jpg)

A 4K Solari-board-style transition app. Give it images and videos, sequence them on a
timeline, and each transition flips a grid of tiles from the old frame to the new one —
with a mask (built-in shape or any image) controlling which tiles flip first. Exports
real 4K MP4 (H.264 + AAC click track) straight from the browser — no server, no uploads.

**Highlights**

- 3D tile slabs with lighting, gloss, bevel, bounce, jitter and real thickness — tuned for projection mapping
- Reveal (180°) and card-back (360°) flips, up/down or left/right, any tile size from squares to split-flap slats
- Stackable masks (wipes, radial, random, or any image) plus multi-stage choreography
- Timeline with ripple edits, video clips with loop/hold, and a generated or sampled mechanical click track
- Deterministic frame-by-frame export: the MP4 matches the preview on any machine
- Project and style-template save/load, with files reopened from disk automatically

![The editor: sidebar controls, canvas preview and timeline](docs/screenshot.png)

## Run it

Requires Node.js 20.19 or newer.

```bash
git clone https://github.com/23d/tile-flips.git
cd tile-flips
npm install
npm run dev
```

Open http://localhost:5173 in **Chrome or Edge** (export uses WebCodecs encoders and the
file-handle features use the File System Access API, both Chromium-only today). Click
**Load demo** to see it working immediately with generated images.

`npm run build` writes a static site to `dist/` that can be hosted anywhere — asset
paths are relative, so it works from a sub-path too.

### Deploy to GitHub Pages

The included workflow (`.github/workflows/deploy.yml`) builds and publishes the app on
every push to `main`. One-time setup: in the repository's **Settings → Pages**, set
**Source** to **GitHub Actions**. The app then lives at `https://<user>.github.io/tile-flips/`.

## How to use

1. **Media** — add images and/or videos. Any image in the library can also be used as a mask.
2. **Timeline** — the strip under the canvas. "+ Add cue" appends a cue; drag a block to
   move it, drag its bright right edge to change the flip duration, drag the amber handle
   at the block's far right to change how long the image holds (on the last cue this sets
   the end hold), click empty space or the ruler to seek, − / + to zoom. The inspector's
   **Hold (s)** field edits the same thing numerically. With **Ripple edits** on (default), changing a cue's
   time or duration shifts every later cue with it, keeping the gaps you built. Click a
   block to edit it in the **Selected cue** panel:
   - **Duration** — total transition length (stagger + flip time).
   - **Mode** — *Reveal* (tiles flip 180°; the back of each tile IS the incoming image) or
     *Card back* (tiles flip a full 360°, flashing a configurable back — solid color or an
     image — before landing on the incoming picture).
   - **Direction** — flip up/down or left/right.
   - **Masks** — a stack of layers; flip order is their normalized weighted mix. One layer
     is a plain wipe/radial/random or any image in your library (brighter flips first,
     *invert* to reverse). Stack layers to stagger sections: e.g. a banded image mask at
     weight 1 (which sections flip when) plus a wipe at weight 0.3 (ordering within each
     section) flips band by band with a sweep inside each band.
   - **Stagger** — how much of the duration is spread between the first and last tile
     starting (0 = all tiles flip together, high = long rolling wave).
   - **Stages** — "+ Split timing into stages" turns one transition into a controlled
     choreography: each stage has a selection mask (+ invert/threshold) claiming a group
     of tiles and its own start/duration/stagger window; the mandatory *Rest* stage flips
     every unclaimed tile at the time you set. E.g. a logo-shaped mask flips the logo
     tiles at 0s, the rest of the frame at 2s. The cue's Duration mirrors the latest
     stage end; resizing the block on the timeline scales the whole choreography.
   - **⧉ Duplicate** — copies the cue right after itself. Pointed at the *same media* in
     Card back mode, the duplicate is an "effect flip": every tile flips 360°, flashes
     the back, and lands on the same image — great as a punctuation ripple between real
     transitions.
3. **Transport** — space bar or ▶ to play, drag the scrubber, loop toggle.
4. **Export** — pick fps/bitrate and hit *Export MP4*. Rendering is deterministic and
   frame-by-frame (videos are seeked per frame), so the output is identical to the preview
   regardless of machine speed. 4K30 and 4K60 both work with hardware encoding. The
   rest of the UI is locked while an export runs (only *Cancel* stays live), so a
   mid-render settings change can't corrupt the file. The whole file is assembled in
   memory, so very long 4K exports need a correspondingly large amount of RAM.

Resolutions cover 16:9, 1:1 (4096²/2048²/1024²), 4:5, 9:16, and 21:9. Media is
cover-cropped to fill whatever frame you pick. The exporter prefers H.264 and falls
back to HEVC → VP9 → AV1 when the browser's encoder can't handle a size or frame rate
(on some GPUs the 4096×4096 and 5040×2160 sizes land on VP9-in-MP4, which plays fine
in browsers and VLC).

Tile width and height are independent (square by default) — set a wide, short tile
(e.g. 240 × 60) for a classic split-flap slat look.

The **Look** panel controls physical realism, tuned for projection mapping: a
directional light (angle + height) with diffuse shading and a specular glint that
sweeps across tiles as they rotate, bevel (edge darkening so each tile reads as a
separate object), bounce (flaps overshoot and settle mechanically), jitter (per-tile
timing/brightness/resting-tilt imperfection), and thickness (tiles are real thin slabs —
you see their dark edge faces mid-flip). All are live sliders so you can calibrate on
the target surface.

Videos start playing from their cue's start time. If the cue outlasts the clip it holds
its last frame, or repeats when the video's **loop** checkbox (in the Media list) is
ticked. Clips restart correctly whenever the playhead returns to them — a timeline loop,
a scrub backwards, or a later cue reusing the same video. (Source videos' own audio is
not carried into the export — the exported audio track is the click track.)

The **Sound** panel adds a mechanical click track. Every tile's landing time comes from
the same math that drives the animation, clustered into short buckets so hundreds of
flips sound like a dense clatter (volume follows how many tiles land together, stereo
pan follows their screen position, pitch varies per click). Use the built-in generated
click and/or upload wav/mp3 files — every checked sound in the list joins the rotation,
with each click deterministically picking one, so a few different samples give a
natural, non-repetitive clatter. Uploads are stored in the browser (IndexedDB), so they
survive reloads and you can keep a library of sounds to mix and match. The click track is rendered
offline for export and muxed into the MP4 as AAC, sample-identical to the preview.
Browser autoplay rules mean preview audio starts after your first click on the page.

**Save/Load project** (Project panel) writes everything — resolution, tiles, look,
timeline cues, sound settings, export settings — to a small JSON file. Media files are
referenced by filename rather than embedded (videos would make the file enormous).
When media is added through the file picker, the browser remembers each file's handle,
so loading a project reopens the same files from disk automatically — silently when
permission is still granted, otherwise via one click on **Reconnect saved files**. If a
file was never picked in this browser (or was moved/renamed), the panel lists it and
re-adding it by hand re-links it to its cues by name. Uploaded click sounds live in the
browser's IndexedDB and reconnect by id.

**Save/Load template** (top of the Project panel) writes only the reusable half — the
output format (resolution, tile size, gap, background, end hold), the whole Look panel,
the whole Sound panel, and the encoder settings (frame rate, bitrate) — to a tiny JSON
file holding no media, cues or timing. The export *filename* is deliberately left out,
since that belongs to the individual piece. Loading one restyles the current session in
place: the timeline and media are left exactly as they are. Use it to keep a series of
pieces identical in style while the content changes. Click sounds are referenced by id,
so a template opened in a browser that lacks them falls back to the generated click.
Templates saved before sound/encoder settings existed still load, and leave those
settings untouched. Either load button accepts either file type, so a mis-click still
does the right thing.

## Architecture (for extending)

| File | Role |
| --- | --- |
| `src/engine.ts` | three.js renderer: one `InstancedMesh` of thin tile boxes, custom shader does the flip rotation, cover-fit sampling, per-tile delay, directional light + specular + bevel shading, bounce easing, and jitter. A frame is a pure function of `(textures, progress, delays)`. |
| `src/masks.ts` | Built-in mask functions + image-mask sampling → per-tile flip-order array. Add a new entry to `BUILTIN_MASKS` to add a mask. |
| `src/timeline.ts` | Pure cue evaluation: playhead time → outgoing/incoming media + transition progress. |
| `src/media.ts` | File loading (images → textures + mask sources, videos → `VideoTexture`), deterministic video seeking, demo image generation. |
| `src/export.ts` | [Mediabunny](https://mediabunny.dev) on top of WebCodecs: canvas → H.264 (or HEVC/VP9/AV1) + AAC click track → fast-start MP4. Lazy-loaded the first time you export. |
| `src/download.ts` | Saves a Blob as a browser download. |
| `src/filehandles.ts` | File System Access handles stored in IndexedDB so a loaded project can reopen its media from disk. |
| `src/types.ts` | Shared data model: media items, cues, transitions, mask layers, stages, project and look settings. |
| `src/audio.ts` | Click track: per-tile landing times → clustered click ops, live Web Audio scheduling, deterministic `OfflineAudioContext` render for export, synth click, IndexedDB sound library. |
| `src/main.ts` | UI wiring, playback loop, export orchestration. Exposes `window.__tileflips` for console scripting. |
| `vite.config.ts` | Relative `base` for sub-path hosting, plus a dev-only `/__shot` endpoint that saves debug screenshots to `shots/` (git-ignored). |
| `.github/workflows/deploy.yml` | Builds and publishes `dist/` to GitHub Pages. |

Ideas for enhancement: per-tile flip easing curves, animated masks (sample a video per
transition frame), carrying source-video audio into the export, streaming export to
disk for very long renders, and undo/redo.

## License

[MIT](LICENSE) © 23d
