import type * as THREE from 'three';

export type MediaType = 'image' | 'video';

/** One item in the media library. Images keep a drawable `source` so they can also be used as masks. */
export interface MediaItem {
  id: string;
  name: string;
  type: MediaType;
  url: string;
  texture: THREE.Texture;
  width: number;
  height: number;
  /** Drawable source for images (used for mask sampling). */
  source?: ImageBitmap | HTMLCanvasElement;
  /** Present for videos. */
  video?: HTMLVideoElement;
  duration?: number;
  /** Videos only: repeat the clip for as long as its cue is on screen. */
  loop?: boolean;
}

export type FlipMode = 'reveal' | 'cardback';
export type FlipAxis = 'x' | 'y';

/** One mask contribution to a cue's flip order. */
export interface MaskLayer {
  /** 'builtin:*' or 'media:<mediaId>' (image luminance, white flips first). */
  maskId: string;
  invert: boolean;
  /** Relative influence of this layer; the weighted sum of layers is normalized. */
  weight: number;
}

/**
 * One timing stage of a transition. A stage claims the tiles its selection
 * mask passes (value ≥ threshold) and flips them in its own time window; the
 * mandatory 'rest' stage takes every unclaimed tile. Within a stage, tiles
 * are ordered by the cue's mask stack.
 */
export interface FlipStage {
  /** 'rest' for the catch-all stage, else a mask id selecting tiles. */
  selectionMaskId: string;
  selectionInvert: boolean;
  /** Tile joins this stage when its (possibly inverted) mask value ≥ threshold. */
  threshold: number;
  /** Seconds after the transition starts. */
  start: number;
  /** Length of this stage's flip window in seconds. */
  duration: number;
  /** 0..0.95 — fraction of the window spent staggering tile starts. */
  stagger: number;
}

export interface TransitionSettings {
  /** Total transition length in seconds (stagger + flips). */
  duration: number;
  /** 0..0.95 — fraction of the transition spent staggering tile start times. */
  stagger: number;
  /**
   * 'reveal': tiles flip 180°, the back face IS the incoming image.
   * 'cardback': tiles flip 360°, showing a configurable back (color or image) mid-flip.
   */
  mode: FlipMode;
  /** 'x' flips tiles over a horizontal axis (top/bottom), 'y' over a vertical axis (left/right). */
  axis: FlipAxis;
  /**
   * Flip order = normalized weighted sum of these layers. One layer is a plain
   * wipe/shape; stacking layers staggers sections (e.g. a 3-band mask with high
   * weight + a wipe with low weight flips band by band, sweeping within each).
   */
  masks: MaskLayer[];
  /**
   * Optional timing stages. Empty = classic single-window transition using
   * `duration`/`stagger`. Non-empty = each tile flips in the window of the
   * first stage that selects it (the trailing 'rest' stage takes the rest),
   * and `duration` mirrors the latest stage end.
   */
  stages: FlipStage[];
  /** Back face color, used in 'cardback' mode when no back image is set. */
  backColor: string;
  /** Optional image media id used as the tile backs in 'cardback' mode. */
  backMediaId: string | null;
}

export interface Cue {
  id: string;
  /** Time in seconds at which the transition TO this media starts. */
  time: number;
  mediaId: string;
  tr: TransitionSettings;
}

export interface ProjectSettings {
  width: number;
  height: number;
  tileW: number;
  tileH: number;
  gap: number;
  bgColor: string;
  endHold: number;
}

export interface LookSettings {
  /** Light direction around the screen in degrees; 0 = from above, 90 = from the right. */
  lightAzimuth: number;
  /** Light elevation toward the viewer in degrees; higher = more frontal. */
  lightElevation: number;
  /** Specular glint intensity 0..1. */
  gloss: number;
  /** Edge darkening strength 0..1. */
  bevel: number;
  /** Flip settle overshoot 0..1. */
  bounce: number;
  /** Per-tile timing/brightness/tilt imperfection 0..1. */
  jitter: number;
  /** Tile slab depth in canvas pixels. */
  thickness: number;
}

export function defaultTransition(): TransitionSettings {
  return {
    duration: 2,
    stagger: 0.6,
    mode: 'reveal',
    axis: 'x',
    masks: [{ maskId: 'builtin:ltr', invert: false, weight: 1 }],
    stages: [],
    backColor: '#1c1c22',
    backMediaId: null,
  };
}
