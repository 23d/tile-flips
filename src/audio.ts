/**
 * Click-track audio for tile flips.
 *
 * Every tile's landing time is derived from the same math that drives the
 * shader (mask delay + stagger + jitter), then clustered into short time
 * buckets so a 500-tile transition sounds like a dense mechanical clatter
 * instead of white noise. Each bucket plays one click with volume scaled by
 * how many tiles landed in it, panned by their average screen position, with
 * deterministic pitch variation — so the live preview and the offline render
 * used for export are sample-identical.
 *
 * Uploaded sounds are persisted in IndexedDB so they survive reloads.
 */

export interface AudioSettings {
  enabled: boolean;
  /**
   * Active click sounds — 'synth' and/or stored sound ids. Each click picks
   * one deterministically, so multiple sounds give natural variation.
   */
  soundIds: string[];
  volume: number;   // 0..1
  density: number;  // 0..1 → bucket size 34ms..8ms
  pitchVar: number; // 0..1 → up to ±20% playback rate
  /**
   * Shifts all clicks relative to the animation, in milliseconds (negative =
   * earlier). Applied in preview AND export — use it to compensate for a click
   * sample with a slow attack, or to taste. Device output latency in preview
   * is compensated automatically and separately.
   */
  offsetMs: number;
}

export const SYNTH_ID = 'synth';

export function defaultAudioSettings(): AudioSettings {
  return { enabled: true, soundIds: [SYNTH_ID], volume: 0.8, density: 0.6, pitchVar: 0.5, offsetMs: 0 };
}

/** One tile landing: time in timeline seconds, x = 0..1 across the screen. */
export interface FlipEvent { t: number; x: number; }

interface ClickOp {
  t: number;
  pan: number;
  gain: number;
  rate: number;
  /** 0..1 — maps onto the active sound list to pick this click's sample. */
  pick: number;
}

const fract = (x: number): number => x - Math.floor(x);
const hash = (i: number): number => fract(Math.sin((i + 1) * 127.1) * 43758.5453);

// ---------------------------------------------------------------------------
// Persistent sound library (IndexedDB)
// ---------------------------------------------------------------------------

export interface StoredSound { id: string; name: string; }

const DB_NAME = 'tile-flips-audio';
const STORE = 'sounds';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveSound(name: string, blob: Blob): Promise<StoredSound> {
  const db = await openDB();
  const id = crypto.randomUUID();
  await idbRequest(db.transaction(STORE, 'readwrite').objectStore(STORE).put({ id, name, blob }));
  db.close();
  return { id, name };
}

export async function listSounds(): Promise<StoredSound[]> {
  const db = await openDB();
  const all = await idbRequest(
    db.transaction(STORE, 'readonly').objectStore(STORE).getAll() as IDBRequest<Array<StoredSound & { blob: Blob }>>,
  );
  db.close();
  return all.map(({ id, name }) => ({ id, name }));
}

export async function getSoundBlob(id: string): Promise<Blob | null> {
  const db = await openDB();
  const rec = await idbRequest(
    db.transaction(STORE, 'readonly').objectStore(STORE).get(id) as IDBRequest<{ blob: Blob } | undefined>,
  );
  db.close();
  return rec?.blob ?? null;
}

export async function deleteSound(id: string): Promise<void> {
  const db = await openDB();
  await idbRequest(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id));
  db.close();
}

// ---------------------------------------------------------------------------
// Generated click
// ---------------------------------------------------------------------------

/** Procedural split-flap click: a sharp filtered-noise snap plus a low thump. Deterministic. */
export function synthClickBuffer(sampleRate = 48000): AudioBuffer {
  const dur = 0.055;
  const n = Math.round(dur * sampleRate);
  const buf = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate });
  const d = buf.getChannelData(0);
  let seed = 1;
  const rnd = (): number => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const noise = rnd();
    const hp = noise - prev; // crude highpass for a plasticky snap
    prev = noise;
    d[i] = hp * Math.exp(-t * 900) * 0.9 + Math.sin(2 * Math.PI * 170 * t) * Math.exp(-t * 120) * 0.55;
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Click track
// ---------------------------------------------------------------------------

export class ClickTrack {
  settings: AudioSettings = defaultAudioSettings();

  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private buffers: AudioBuffer[] = [];
  private buffersKey: string | null = null;
  private ops: ClickOp[] = [];
  private nextIdx = 0;

  /** Recomputes the clustered click ops from raw per-tile landing events. */
  setEvents(events: FlipEvent[]): void {
    const sorted = [...events].sort((a, b) => a.t - b.t);
    const windowSec = (34 - 26 * this.settings.density) / 1000;
    const ops: ClickOp[] = [];
    let i = 0;
    while (i < sorted.length) {
      const t0 = sorted[i].t;
      let sumX = 0;
      let n = 0;
      while (i < sorted.length && sorted[i].t < t0 + windowSec) {
        sumX += sorted[i].x;
        n++;
        i++;
      }
      const bucket = ops.length;
      ops.push({
        t: t0,
        pan: Math.min(Math.max(((sumX / n) - 0.5) * 1.6, -1), 1),
        gain: Math.min(0.25 + 0.16 * Math.sqrt(n), 1),
        rate: 1 + (hash(bucket) - 0.5) * 0.4 * this.settings.pitchVar,
        pick: hash(bucket * 2 + 1),
      });
    }
    this.ops = ops;
    this.nextIdx = ops.length; // caller must seek() to a playhead before scheduling
  }

  /** Points live scheduling at the given playhead time. */
  seek(t: number): void {
    const target = t - this.settings.offsetMs / 1000;
    let lo = 0;
    let hi = this.ops.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ops[mid].t < target) lo = mid + 1;
      else hi = mid;
    }
    this.nextIdx = lo;
  }

  /** Call once per animation frame while previewing; schedules upcoming clicks. */
  tick(playhead: number, playing: boolean): void {
    if (!playing || !this.settings.enabled || !this.ctx || !this.master || this.buffers.length === 0) return;
    const ahead = 0.18;
    const offset = this.settings.offsetMs / 1000;
    // Schedule earlier by the device's output latency so what you HEAR lines
    // up with what you SEE. (The export path needs no compensation.)
    const latency = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
    while (this.nextIdx < this.ops.length && this.ops[this.nextIdx].t + offset < playhead + ahead) {
      const op = this.ops[this.nextIdx++];
      const te = op.t + offset;
      if (te < playhead - 0.03) continue;
      const when = this.ctx.currentTime + Math.max(te - playhead - latency, 0);
      this.playOp(this.ctx, this.master, op, when);
    }
  }

  /** Creates/resumes the AudioContext and loads the active sounds. Call from a user gesture. */
  async activate(): Promise<void> {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
    }
    this.master!.gain.value = this.settings.volume;
    void this.ctx.resume();
    await this.ensureBuffers();
  }

  applyVolume(): void {
    if (this.master) this.master.gain.value = this.settings.volume;
  }

  /** Invalidate the decoded buffers after the active sound set changes. */
  invalidateBuffers(): void {
    this.buffersKey = null;
    this.buffers = [];
  }

  /** Plays a short demo clatter so the active sounds can be auditioned without running the timeline. */
  async playTest(): Promise<void> {
    await this.activate();
    if (!this.ctx || !this.master || this.buffers.length === 0) return;
    for (let i = 0; i < 14; i++) {
      this.playOp(this.ctx, this.master, {
        t: 0,
        pan: (hash(i * 3 + 1) - 0.5) * 1.6,
        gain: 0.5 + hash(i * 5 + 2) * 0.4,
        rate: 1 + (hash(i * 7 + 3) - 0.5) * 0.4 * this.settings.pitchVar,
        pick: hash(i * 11 + 5),
      }, this.ctx.currentTime + i * 0.045 * (1 + hash(i) * 0.5));
    }
  }

  /** Renders the whole click track deterministically for export. */
  async renderOffline(duration: number): Promise<AudioBuffer | null> {
    if (!this.settings.enabled || this.ops.length === 0) return null;
    const sr = 48000;
    const off = new OfflineAudioContext(2, Math.max(1, Math.ceil(duration * sr)), sr);
    const master = off.createGain();
    master.gain.value = this.settings.volume;
    master.connect(off.destination);
    const bufs = await this.loadBuffers();
    if (bufs.length === 0) return null;
    const offset = this.settings.offsetMs / 1000;
    for (const op of this.ops) {
      const te = op.t + offset;
      if (te >= duration) break;
      this.playOpInto(off, master, bufs, op, Math.max(te, 0));
    }
    return off.startRendering();
  }

  private playOp(ctx: BaseAudioContext, dest: AudioNode, op: ClickOp, when: number): void {
    if (this.buffers.length > 0) this.playOpInto(ctx, dest, this.buffers, op, when);
  }

  private playOpInto(
    ctx: BaseAudioContext,
    dest: AudioNode,
    bufs: AudioBuffer[],
    op: ClickOp,
    when: number,
  ): void {
    const src = ctx.createBufferSource();
    src.buffer = bufs[Math.min(Math.floor(op.pick * bufs.length), bufs.length - 1)];
    src.playbackRate.value = op.rate;
    const g = ctx.createGain();
    g.gain.value = op.gain;
    const p = ctx.createStereoPanner();
    p.pan.value = op.pan;
    src.connect(g);
    g.connect(p);
    p.connect(dest);
    src.start(when);
  }

  private async ensureBuffers(): Promise<void> {
    const key = this.settings.soundIds.join(',');
    if (this.buffersKey === key && this.buffers.length > 0) return;
    this.buffers = await this.loadBuffers();
    this.buffersKey = key;
  }

  /** Decodes the active sound set, in soundIds order (shared by preview and export). */
  private async loadBuffers(): Promise<AudioBuffer[]> {
    const out: AudioBuffer[] = [];
    for (const id of this.settings.soundIds) {
      if (id === SYNTH_ID) {
        out.push(synthClickBuffer());
        continue;
      }
      const blob = await getSoundBlob(id);
      if (!blob) continue;
      const decodeCtx = new OfflineAudioContext(1, 1, 48000);
      try {
        out.push(await decodeCtx.decodeAudioData(await blob.arrayBuffer()));
      } catch { /* undecodable file — skip it */ }
    }
    if (out.length === 0) out.push(synthClickBuffer());
    return out;
  }
}
