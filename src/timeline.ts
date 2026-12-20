import type { Cue } from './types';

export interface EvalResult {
  /** Outgoing (or currently held) media id. null = black. */
  a: string | null;
  /** Incoming media id while a transition is active, else null. */
  b: string | null;
  /** Transition progress 0..1 (0 when static). */
  p: number;
  /** The cue owning the active transition, if any. */
  cue: Cue | null;
  /** Cue that governs slot A's video clock, if any. */
  aCue: Cue | null;
  /** Cue that governs slot B's video clock, if any. */
  bCue: Cue | null;
}

export function sortedCues(cues: Cue[]): Cue[] {
  return [...cues].sort((x, y) => x.time - y.time);
}

/**
 * Pure timeline evaluation: given a playhead time, decide which media is
 * outgoing/incoming and how far the flip transition has progressed.
 * A cue's `time` is when the transition TO its media begins.
 */
export function evaluate(t: number, cues: Cue[]): EvalResult {
  const sorted = sortedCues(cues);
  let i = -1;
  for (let k = 0; k < sorted.length; k++) {
    if (sorted[k].time <= t) i = k;
    else break;
  }
  if (i < 0) {
    return { a: null, b: null, p: 0, cue: null, aCue: null, bCue: null };
  }
  const cur = sorted[i];
  const prev = i > 0 ? sorted[i - 1] : null;
  const dur = Math.max(cur.tr.duration, 0.001);
  if (t < cur.time + dur) {
    return {
      a: prev?.mediaId ?? null,
      b: cur.mediaId,
      p: (t - cur.time) / dur,
      cue: cur,
      aCue: prev,
      bCue: cur,
    };
  }
  return { a: cur.mediaId, b: null, p: 0, cue: cur, aCue: cur, bCue: null };
}

export function timelineEnd(cues: Cue[]): number {
  if (!cues.length) return 0;
  return Math.max(...cues.map((c) => c.time + c.tr.duration));
}
