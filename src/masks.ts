import type { MaskLayer, MediaItem, TransitionSettings } from './types';

export interface BuiltinMask {
  id: string;
  label: string;
  /** u,v in 0..1 with v measured from the TOP of the frame. Returns flip order 0..1 (0 flips first). */
  fn: (u: number, v: number) => number;
}

const hash = (u: number, v: number): number => {
  const x = Math.sin(u * 127.1 + v * 311.7) * 43758.5453;
  return x - Math.floor(x);
};

export const BUILTIN_MASKS: BuiltinMask[] = [
  { id: 'builtin:ltr', label: 'Wipe left → right', fn: (u) => u },
  { id: 'builtin:rtl', label: 'Wipe right → left', fn: (u) => 1 - u },
  { id: 'builtin:ttb', label: 'Wipe top → bottom', fn: (_u, v) => v },
  { id: 'builtin:btt', label: 'Wipe bottom → top', fn: (_u, v) => 1 - v },
  { id: 'builtin:diag', label: 'Diagonal sweep', fn: (u, v) => (u + v) / 2 },
  { id: 'builtin:radial-out', label: 'Radial, center out', fn: (u, v) => Math.hypot(u - 0.5, v - 0.5) / Math.hypot(0.5, 0.5) },
  { id: 'builtin:radial-in', label: 'Radial, edges in', fn: (u, v) => 1 - Math.hypot(u - 0.5, v - 0.5) / Math.hypot(0.5, 0.5) },
  { id: 'builtin:split', label: 'Split from middle', fn: (u) => Math.abs(u - 0.5) * 2 },
  { id: 'builtin:random', label: 'Random scatter', fn: hash },
];

/**
 * Computes the per-tile flip delay array for the engine's instance order
 * (row-major from the BOTTOM row up, matching the y-up tile grid).
 *
 * Multiple mask layers combine as a weighted sum (each layer normalized 0..1
 * first, optionally inverted), then the sum is normalized. A heavy "sections"
 * layer plus a light "ordering" layer flips section by section, sweeping
 * within each. Image masks are cover-fit sampled; brighter pixels flip first.
 */
export function computeDelays(
  cols: number,
  rows: number,
  layers: MaskLayer[],
  getMedia: (mediaId: string) => MediaItem | null,
): Float32Array {
  const out = new Float32Array(cols * rows);
  const effective = layers.length > 0 ? layers : [{ maskId: 'builtin:ltr', invert: false, weight: 1 }];
  let used = 0;

  for (const layer of effective) {
    const vals = new Float32Array(cols * rows);
    if (layer.maskId.startsWith('media:')) {
      const m = getMedia(layer.maskId.slice('media:'.length));
      if (!m?.source) continue; // mask image missing — skip this layer
      sampleImageMask(vals, cols, rows, m.source);
    } else {
      const mask = BUILTIN_MASKS.find((b) => b.id === layer.maskId) ?? BUILTIN_MASKS[0];
      let k = 0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const u = (c + 0.5) / cols;
          const vTop = 1 - (r + 0.5) / rows;
          vals[k++] = mask.fn(u, vTop);
        }
      }
    }
    normalize(vals);
    const w = Number.isFinite(layer.weight) ? layer.weight : 1;
    for (let i = 0; i < out.length; i++) {
      out[i] += (layer.invert ? 1 - vals[i] : vals[i]) * w;
    }
    used++;
  }

  if (used > 0) normalize(out);
  return out;
}

/** Per-tile flip timing, normalized 0..1 over the transition's total length. */
export interface TileTiming {
  start: Float32Array;
  span: Float32Array;
}

/** The transition's total length: the latest stage end, or plain `duration`. */
export function effectiveTransitionDuration(tr: TransitionSettings): number {
  if (!tr.stages.length) return tr.duration;
  return Math.max(0.2, ...tr.stages.map((s) => s.start + s.duration));
}

/**
 * Resolves a transition into a per-tile (start, span) timing table.
 *
 * Without stages this reproduces the classic behavior: the mask stack orders
 * tiles across a single window spread by `stagger`. With stages, each tile is
 * claimed by the first stage whose selection mask passes (the 'rest' stage
 * takes leftovers) and flips inside that stage's window, ordered by the cue's
 * mask stack re-normalized within the stage.
 */
export function computeTiming(
  cols: number,
  rows: number,
  tr: TransitionSettings,
  getMedia: (mediaId: string) => MediaItem | null,
): TileTiming {
  const n = cols * rows;
  const order = computeDelays(cols, rows, tr.masks, getMedia);
  const start = new Float32Array(n);
  const span = new Float32Array(n);

  if (!tr.stages.length) {
    const st = Math.min(Math.max(tr.stagger, 0), 0.95);
    for (let i = 0; i < n; i++) {
      start[i] = order[i] * st;
      span[i] = 1 - st;
    }
    return { start, span };
  }

  const total = effectiveTransitionDuration(tr);
  const assigned = new Int32Array(n).fill(-1);
  tr.stages.forEach((stage, si) => {
    if (stage.selectionMaskId === 'rest') return;
    const sel = computeDelays(
      cols, rows,
      [{ maskId: stage.selectionMaskId, invert: stage.selectionInvert, weight: 1 }],
      getMedia,
    );
    for (let i = 0; i < n; i++) {
      if (assigned[i] < 0 && sel[i] >= stage.threshold) assigned[i] = si;
    }
  });
  let restIdx = tr.stages.findIndex((s) => s.selectionMaskId === 'rest');
  if (restIdx < 0) restIdx = tr.stages.length - 1;
  for (let i = 0; i < n; i++) {
    if (assigned[i] < 0) assigned[i] = restIdx;
  }

  tr.stages.forEach((stage, si) => {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < n; i++) {
      if (assigned[i] !== si) continue;
      if (order[i] < min) min = order[i];
      if (order[i] > max) max = order[i];
    }
    if (min === Infinity) return; // stage claimed no tiles
    const orderSpan = max - min;
    const stg = Math.min(Math.max(stage.stagger, 0), 0.95);
    const spanSec = Math.max(stage.duration * (1 - stg), 0.02);
    for (let i = 0; i < n; i++) {
      if (assigned[i] !== si) continue;
      const o = orderSpan > 1e-6 ? (order[i] - min) / orderSpan : 0;
      start[i] = (stage.start + o * stg * stage.duration) / total;
      span[i] = spanSec / total;
    }
  });
  return { start, span };
}

function sampleImageMask(
  out: Float32Array,
  cols: number,
  rows: number,
  source: ImageBitmap | HTMLCanvasElement,
): void {
  const canvas = document.createElement('canvas');
  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const sw = source.width;
  const sh = source.height;
  // cover-fit crop of the mask onto the tile grid
  const scale = Math.max(cols / sw, rows / sh);
  const cw = cols / scale;
  const ch = rows / scale;
  ctx.drawImage(source, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, cols, rows);
  const data = ctx.getImageData(0, 0, cols, rows).data;

  let k = 0;
  for (let r = 0; r < rows; r++) {
    const dataRow = rows - 1 - r; // image row 0 is the top; instance row 0 is the bottom
    for (let c = 0; c < cols; c++) {
      const i = (dataRow * cols + c) * 4;
      const lum = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      out[k++] = 1 - lum; // white flips first
    }
  }
}

function normalize(arr: Float32Array): void {
  let min = Infinity;
  let max = -Infinity;
  for (const v of arr) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (span < 1e-6) {
    arr.fill(0);
    return;
  }
  for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] - min) / span;
}
