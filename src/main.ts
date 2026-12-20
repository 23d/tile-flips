import { ClickTrack, defaultAudioSettings, deleteSound, listSounds, saveSound, SYNTH_ID, type AudioSettings, type FlipEvent } from './audio';
import { TileFlipEngine } from './engine';
import { downloadBlob } from './download';
import { getFileHandle, pickerSupported, pickMediaFiles, readHandle, saveFileHandle } from './filehandles';
import { BUILTIN_MASKS, computeTiming, effectiveTransitionDuration, type TileTiming } from './masks';
import { disposeMedia, loadMediaFile, makeDemoMedia, seekVideo } from './media';
import { evaluate, sortedCues, timelineEnd } from './timeline';
import { defaultTransition, type Cue, type LookSettings, type MediaItem, type MediaType, type ProjectSettings } from './types';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const media = new Map<string, MediaItem>();
let cues: Cue[] = [];
const settings: ProjectSettings = {
  width: 3840,
  height: 2160,
  tileW: 120,
  tileH: 120,
  gap: 0.06,
  bgColor: '#0a0a0a',
  endHold: 2,
};

const look: LookSettings = {
  lightAzimuth: 35,
  lightElevation: 55,
  gloss: 0.35,
  bevel: 0.35,
  bounce: 0.35,
  jitter: 0.4,
  thickness: 6,
};

const clickTrack = new ClickTrack();
const AUDIO_SETTINGS_KEY = 'tile-flips-audio-settings';
try {
  const stored = localStorage.getItem(AUDIO_SETTINGS_KEY);
  if (stored) {
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    // migrate pre-multi-sound settings ({soundId} → {soundIds})
    if (typeof parsed.soundId === 'string' && !Array.isArray(parsed.soundIds)) {
      parsed.soundIds = [parsed.soundId];
      delete parsed.soundId;
    }
    clickTrack.settings = { ...defaultAudioSettings(), ...parsed };
  }
} catch { /* corrupted settings — keep defaults */ }
let audioDirty = true;

function saveAudioSettings(): void {
  localStorage.setItem(AUDIO_SETTINGS_KEY, JSON.stringify(clickTrack.settings));
}

/** Media a loaded project still needs, keyed by filename → its saved reference. */
const pendingMedia = new Map<string, { id: string; loop: boolean }>();
let refreshSoundPanelUI: (() => void) | null = null;

let playhead = 0;
let playing = false;
let exporting = false;
let scrubbed = false;
let nextCueId = 1;

const delayCache = new Map<string, TileTiming>();

// ---------------------------------------------------------------------------
// DOM handles
// ---------------------------------------------------------------------------

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const canvas = $<HTMLCanvasElement>('view');
const mediaList = $('media-list');
const scrub = $<HTMLInputElement>('scrub');
const timeLabel = $('time-label');
const playBtn = $<HTMLButtonElement>('play-btn');
const loopCheck = $<HTMLInputElement>('loop');
const exportBtn = $<HTMLButtonElement>('export-btn');
const exportCancelBtn = $<HTMLButtonElement>('export-cancel');
const exportStatus = $('export-status');
const exportProgress = $<HTMLProgressElement>('export-progress');

const engine = new TileFlipEngine(canvas);

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  node.append(...children);
  return node;
}

// ---------------------------------------------------------------------------
// Timeline helpers
// ---------------------------------------------------------------------------

function totalDuration(): number {
  return (cues.length ? timelineEnd(cues) : 5) + settings.endHold;
}

function getTiming(cue: Cue): TileTiming {
  const key = `${JSON.stringify([cue.tr.masks, cue.tr.stages, cue.tr.stagger])}|${engine.cols}x${engine.rows}`;
  let timing = delayCache.get(key);
  if (!timing) {
    timing = computeTiming(engine.cols, engine.rows, cue.tr, (id) => media.get(id) ?? null);
    delayCache.set(key, timing);
  }
  return timing;
}

const fract = (x: number): number => x - Math.floor(x);

/**
 * Mirrors the vertex shader's timing math to get every tile's landing time —
 * the moment its flap clacks into place — which drives the click track.
 */
function computeFlipEvents(): FlipEvent[] {
  const events: FlipEvent[] = [];
  const cols = engine.cols;
  for (const cue of sortedCues(cues)) {
    const timing = getTiming(cue);
    const dur = Math.max(cue.tr.duration, 0.001);
    for (let k = 0; k < timing.start.length; k++) {
      const aRand = fract(Math.sin((k + 1) * 12.9898) * 43758.5453);
      const span = timing.span[k];
      const jitterDelay = fract(aRand * 7.13) * 0.05 * look.jitter * span;
      const flipSpan = Math.max(span * (1 - 0.05 * look.jitter), 0.0001);
      events.push({
        t: cue.time + dur * (timing.start[k] + jitterDelay + flipSpan),
        x: ((k % cols) + 0.5) / cols,
      });
    }
  }
  return events;
}

function refreshAudioIfNeeded(): void {
  if (!audioDirty) return;
  clickTrack.setEvents(computeFlipEvents());
  clickTrack.seek(playhead);
  audioDirty = false;
}

/** Pushes the timeline state at time t into the engine and renders one frame. */
function applyFrame(t: number): void {
  const ev = evaluate(t, cues);
  engine.setSlotA(ev.a ? media.get(ev.a) ?? null : null);
  engine.setSlotB(ev.b ? media.get(ev.b) ?? null : null);
  if (ev.cue && ev.b) {
    const tr = ev.cue.tr;
    engine.setTransition(tr.mode, tr.axis);
    engine.setBack(tr.backColor, tr.backMediaId ? media.get(tr.backMediaId) ?? null : null);
    engine.setTiming(getTiming(ev.cue));
    engine.setProgress(ev.p);
  } else {
    engine.setProgress(0);
  }
  engine.render();
}

/** Keep the last frame rather than running off the end of a clip. */
const VIDEO_EPS = 0.05;

/** Maps a cue-local time onto the clip's own clock, wrapping when it loops. */
function videoTimeFor(m: MediaItem, local: number): { time: number; past: boolean; dur: number } {
  const raw = m.video?.duration ?? m.duration ?? 0;
  const dur = Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (dur <= 0) return { time: Math.max(local, 0), past: false, dur: 0 };
  if (m.loop) return { time: ((local % dur) + dur) % dur, past: false, dur };
  return {
    time: Math.min(Math.max(local, 0), Math.max(dur - VIDEO_EPS, 0)),
    past: local >= dur - VIDEO_EPS,
    dur,
  };
}

/** Keeps preview video elements playing/paused/seeked to match the playhead. */
function syncPreviewVideos(t: number): void {
  const ev = evaluate(t, cues);
  const active = new Map<string, number>();
  if (ev.aCue) active.set(ev.aCue.mediaId, t - ev.aCue.time);
  if (ev.bCue) active.set(ev.bCue.mediaId, t - ev.bCue.time);

  for (const m of media.values()) {
    const video = m.video;
    if (!video) continue;
    const local = active.get(m.id);
    if (local === undefined) {
      if (!video.paused) video.pause();
      continue;
    }
    video.loop = !!m.loop;
    const { time, past, dur } = videoTimeFor(m, local);

    // Drift measured the short way around, so a looping clip doesn't read as
    // wildly out of sync each time it wraps.
    const raw = Math.abs(video.currentTime - time);
    const drift = m.loop && dur > 0 ? Math.min(raw, dur - raw) : raw;
    // `ended` sticks until the element is seeked; re-seeking is what lets a
    // finished clip play again on a loop, a scrub back, or a later cue.
    const needsSeek = scrubbed || video.ended || drift > 0.35;

    if (!playing || past) {
      if (!video.paused) video.pause();
      if (needsSeek) {
        video.currentTime = time;
        m.texture.needsUpdate = true;
      }
      continue;
    }
    if (needsSeek) video.currentTime = time;
    if (video.paused) void video.play().catch(() => {});
  }
  scrubbed = false;
}

async function applyFrameForExport(t: number): Promise<void> {
  const ev = evaluate(t, cues);
  const seeked: MediaItem[] = [];
  const seeks: Array<Promise<void>> = [];
  // Incoming cue first: when both slots share one video element (an effect
  // flip onto the same media) it can only show a single frame, and the frame
  // the tiles land on is the one that matters.
  for (const cue of [ev.bCue, ev.aCue]) {
    if (!cue) continue;
    const m = media.get(cue.mediaId);
    if (!m?.video || seeked.includes(m)) continue;
    seeked.push(m);
    seeks.push(seekVideo(m.video, videoTimeFor(m, t - cue.time).time));
  }
  await Promise.all(seeks);
  // The frame callback that normally flags the texture may not have run yet.
  for (const m of seeked) m.texture.needsUpdate = true;
  applyFrame(t);
}

// ---------------------------------------------------------------------------
// Media UI
// ---------------------------------------------------------------------------

function addMedia(items: MediaItem[]): void {
  for (const m of items) {
    media.set(m.id, m);
    // re-link a loaded project's references when its missing file arrives
    const saved = pendingMedia.get(m.name);
    if (saved) {
      remapMediaId(saved.id, m.id);
      m.loop = saved.loop;
      pendingMedia.delete(m.name);
      audioDirty = true;
    }
  }
  updateProjectStatus();
  renderMediaList();
  renderCueList();
  updateTransport();
}

function remapMediaId(oldId: string, newId: string): void {
  for (const c of cues) {
    if (c.mediaId === oldId) c.mediaId = newId;
    if (c.tr.backMediaId === oldId) c.tr.backMediaId = newId;
    for (const layer of c.tr.masks) {
      if (layer.maskId === `media:${oldId}`) layer.maskId = `media:${newId}`;
    }
    for (const stage of c.tr.stages) {
      if (stage.selectionMaskId === `media:${oldId}`) stage.selectionMaskId = `media:${newId}`;
    }
  }
}

function updateProjectStatus(): void {
  const status = $('project-status');
  status.replaceChildren();
  if (!pendingMedia.size) return;
  status.append(
    el('div', {}, `Missing media — add these files: ${[...pendingMedia.keys()].join(', ')}`),
  );
  const reconnect = el('button', { class: 'btn subtle' }, 'Reconnect saved files');
  reconnect.addEventListener('click', () => void reconnectPendingMedia(true));
  status.append(reconnect);
}

/**
 * Reopens missing project media from file handles remembered in the browser.
 * Non-interactive first (works when permission is still granted); the
 * "Reconnect saved files" button retries with a permission prompt.
 */
async function reconnectPendingMedia(interactive: boolean): Promise<void> {
  const loaded: MediaItem[] = [];
  for (const name of [...pendingMedia.keys()]) {
    const handle = await getFileHandle(name);
    if (!handle) continue;
    const result = await readHandle(handle, interactive);
    if (result instanceof File) {
      try {
        loaded.push(await loadMediaFile(result));
      } catch { /* undecodable — leave it in the missing list */ }
    }
  }
  if (loaded.length) addMedia(loaded); // re-links cues by name and refreshes the status
}

function removeMedia(id: string): void {
  const m = media.get(id);
  if (!m) return;
  disposeMedia(m);
  media.delete(id);
  cues = cues.filter((c) => c.mediaId !== id);
  for (const c of cues) {
    if (c.tr.backMediaId === id) c.tr.backMediaId = null;
    for (const layer of c.tr.masks) {
      if (layer.maskId === `media:${id}`) layer.maskId = 'builtin:ltr';
    }
    for (const stage of c.tr.stages) {
      if (stage.selectionMaskId === `media:${id}`) stage.selectionMaskId = 'builtin:radial-out';
    }
  }
  delayCache.clear();
  audioDirty = true;
  renderMediaList();
  renderCueList();
  updateTransport();
}

function renderMediaList(): void {
  mediaList.replaceChildren();
  if (media.size === 0) {
    mediaList.append(el('div', { class: 'status' }, 'No media yet — add files or load the demo.'));
    return;
  }
  for (const m of media.values()) {
    const del = el('button', { class: 'del', title: 'Remove' }, '✕');
    del.addEventListener('click', () => removeMedia(m.id));

    const extras: HTMLElement[] = [];
    if (m.type === 'video') {
      const loop = el('input', { type: 'checkbox' }) as HTMLInputElement;
      loop.checked = !!m.loop;
      loop.addEventListener('change', () => { m.loop = loop.checked; });
      extras.push(el('label', {
        class: 'check',
        title: 'Repeat this clip for as long as its cue is on screen (otherwise it holds its last frame)',
      }, loop, 'loop'));
    }

    mediaList.append(
      el('div', { class: 'media-item' },
        el('span', { class: 'badge' }, m.type === 'video' ? 'vid' : 'img'),
        el('span', { class: 'name', title: m.name }, m.name),
        ...extras,
        del,
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Cue UI
// ---------------------------------------------------------------------------

let selectedCueId: string | null = null;
let pxPerSec = 60;

const cueInspector = $('cue-inspector');
const tlScroll = $('tl-scroll');
const tlContent = $('tl-content');
const tlRuler = $('tl-ruler');
const tlTrack = $('tl-track');
const tlPlayhead = $('tl-playhead');
const rippleCheck = $<HTMLInputElement>('ripple');

function selectedCue(): Cue | null {
  return cues.find((c) => c.id === selectedCueId) ?? null;
}

function addCue(): void {
  const first = media.values().next().value as MediaItem | undefined;
  if (!first) {
    alert('Add some media first.');
    return;
  }
  const lastEnd = cues.length ? timelineEnd(cues) : -3;
  const cue: Cue = {
    id: `cue-${nextCueId++}`,
    time: Math.max(0, lastEnd + 3),
    mediaId: first.id,
    tr: defaultTransition(),
  };
  cues.push(cue);
  selectedCueId = cue.id;
  audioDirty = true;
  renderCueList();
  updateTransport();
}

function cueChanged(_cue: Cue): void {
  delayCache.clear();
  audioDirty = true;
  updateTransport();
}

/** Ripple edit: shift every cue that starts after refTime by delta (if enabled). */
function rippleShift(refTime: number, delta: number, exclude: Cue): void {
  if (!rippleCheck.checked || Math.abs(delta) < 1e-9) return;
  for (const c of cues) {
    if (c !== exclude && c.time > refTime + 1e-9) {
      c.time = Math.max(0, Math.round((c.time + delta) * 100) / 100);
    }
  }
}

function mediaOptions(selected: string | null, imagesOnly: boolean, allowNone: boolean): HTMLOptionElement[] {
  const opts: HTMLOptionElement[] = [];
  if (allowNone) {
    opts.push(el('option', { value: '' }, '— none (color) —'));
  }
  for (const m of media.values()) {
    if (imagesOnly && m.type !== 'image') continue;
    const o = el('option', { value: m.id }, m.name);
    if (m.id === selected) o.selected = true;
    opts.push(o);
  }
  return opts;
}

function labeledRow(label: string, input: HTMLElement): HTMLElement {
  return el('div', { class: 'row' }, el('label', {}, label), input);
}

function renderCueList(): void {
  renderTimeline();
  renderCueInspector();
}

// --- timeline strip -------------------------------------------------------

function tickStep(): number {
  for (const s of [0.2, 0.5, 1, 2, 5, 10, 30, 60]) {
    if (s * pxPerSec >= 64) return s;
  }
  return 60;
}

function renderTimeline(): void {
  const total = totalDuration();
  const width = Math.max(total * pxPerSec + 80, tlScroll.clientWidth - 2);
  tlContent.style.width = `${Math.ceil(width)}px`;

  tlRuler.replaceChildren();
  const step = tickStep();
  for (let t = 0; t * pxPerSec <= width; t += step) {
    const tick = el('div', { class: 'tl-tick' }, `${+t.toFixed(1)}`);
    tick.style.left = `${t * pxPerSec}px`;
    tlRuler.append(tick);
  }

  tlTrack.replaceChildren();
  const sorted = sortedCues(cues);
  sorted.forEach((cue, idx) => {
    const next = sorted[idx + 1];
    const start = cue.time;
    const dur = cue.tr.duration;
    const end = next ? Math.max(next.time, start + dur) : start + dur + settings.endHold;

    const wrap = el('div', { class: `tl-cue${cue.id === selectedCueId ? ' selected' : ''}` });
    wrap.style.left = `${start * pxPerSec}px`;
    wrap.style.width = `${Math.max((end - start) * pxPerSec, 10)}px`;

    const label = media.get(cue.mediaId)?.name ?? '(missing media)';
    const trans = el('div', { class: 'tl-trans', title: `${label} — flip ${dur}s` }, label);
    trans.style.width = `${Math.max(dur * pxPerSec, 6)}px`;
    const handle = el('div', { class: 'tl-handle', title: 'Drag to change flip duration' });
    trans.append(handle);
    const holdHandle = el('div', {
      class: 'tl-hold-handle',
      title: next ? 'Drag to change how long this image holds' : 'Drag to change the end hold',
    });
    wrap.append(trans, el('div', { class: 'tl-hold' }), holdHandle);
    attachCueDrag(wrap, handle, holdHandle, cue);
    tlTrack.append(wrap);
  });
  updatePlayheadUI();
}

function updatePlayheadUI(): void {
  tlPlayhead.style.transform = `translateX(${playhead * pxPerSec}px)`;
}

function attachCueDrag(wrap: HTMLElement, handle: HTMLElement, holdHandle: HTMLElement, cue: Cue): void {
  const begin = (mode: 'move' | 'resize' | 'hold') => (ev: PointerEvent): void => {
    ev.stopPropagation();
    ev.preventDefault();
    if (selectedCueId !== cue.id) {
      selectedCueId = cue.id;
      renderCueList();
    }
    const startX = ev.clientX;
    const snap = cues.map((c) => ({ c, t: c.time }));
    const origT = cue.time;
    const origD = cue.tr.duration;
    const origStages = cue.tr.stages.map((s) => ({ start: s.start, duration: s.duration }));
    const origEndHold = settings.endHold;
    const sorted = sortedCues(cues);
    const next = sorted[sorted.findIndex((c) => c.id === cue.id) + 1] ?? null;
    const origNextT = next?.time ?? 0;
    const ripple = rippleCheck.checked;

    const onMove = (e: PointerEvent): void => {
      const delta = (e.clientX - startX) / pxPerSec;
      if (mode === 'hold') {
        // hold = gap until the next cue; dragging moves the next cue (or the end hold)
        if (next) {
          const newT = Math.max(cue.time + cue.tr.duration, Math.round((origNextT + delta) * 100) / 100);
          const shift = newT - origNextT;
          next.time = newT;
          if (ripple) {
            for (const { c, t } of snap) {
              if (c !== next && t > origNextT + 1e-9) {
                c.time = Math.max(0, Math.round((t + shift) * 100) / 100);
              }
            }
          }
        } else {
          settings.endHold = Math.max(0, Math.round((origEndHold + delta) * 100) / 100);
          $<HTMLInputElement>('end-hold').value = String(settings.endHold);
        }
      } else {
        let shift: number;
        if (mode === 'move') {
          cue.time = Math.max(0, Math.round((origT + delta) * 100) / 100);
          shift = cue.time - origT;
        } else {
          cue.tr.duration = Math.max(0.2, Math.round((origD + delta) * 100) / 100);
          shift = cue.tr.duration - origD;
          // stages scale proportionally so the whole choreography stretches
          const factor = cue.tr.duration / origD;
          cue.tr.stages.forEach((s, i) => {
            s.start = Math.round(origStages[i].start * factor * 100) / 100;
            s.duration = Math.max(0.1, Math.round(origStages[i].duration * factor * 100) / 100);
          });
          if (cue.tr.stages.length) delayCache.clear();
        }
        if (ripple) {
          for (const { c, t } of snap) {
            if (c !== cue && t > origT + 1e-9) {
              c.time = Math.max(0, Math.round((t + shift) * 100) / 100);
            }
          }
        }
      }
      audioDirty = true;
      renderTimeline();
      updateTransport();
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      renderCueList();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  wrap.addEventListener('pointerdown', begin('move'));
  handle.addEventListener('pointerdown', begin('resize'));
  holdHandle.addEventListener('pointerdown', begin('hold'));
}

function seekFromPointer(e: PointerEvent): void {
  const rect = tlContent.getBoundingClientRect();
  playhead = Math.min(Math.max((e.clientX - rect.left) / pxPerSec, 0), totalDuration());
  scrubbed = true;
  refreshAudioIfNeeded();
  clickTrack.seek(playhead);
  updateTransport();
  updatePlayheadUI();
}

function wireTimeline(): void {
  tlContent.addEventListener('pointerdown', (e) => {
    seekFromPointer(e);
    const onMove = (ev: PointerEvent): void => seekFromPointer(ev);
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
  $('tl-zoom-in').addEventListener('click', () => {
    pxPerSec = Math.min(400, pxPerSec * 1.5);
    renderTimeline();
  });
  $('tl-zoom-out').addEventListener('click', () => {
    pxPerSec = Math.max(10, pxPerSec / 1.5);
    renderTimeline();
  });
  window.addEventListener('resize', renderTimeline);
}

// --- selected-cue inspector -----------------------------------------------

function renderCueInspector(): void {
  cueInspector.replaceChildren();
  const cue = selectedCue();
  if (!cue) {
    cueInspector.append(el('div', { class: 'status' },
      cues.length ? 'Click a cue on the timeline to edit it.' : 'Add media, then "+ Add cue" on the timeline.'));
    return;
  }
  const tr = cue.tr;
  const sorted = sortedCues(cues);
  const idx = sorted.findIndex((c) => c.id === cue.id);

  const time = el('input', { type: 'number', min: '0', step: '0.1', value: String(cue.time) });
  time.addEventListener('change', () => {
    const old = cue.time;
    cue.time = Math.max(0, Number(time.value) || 0);
    rippleShift(old, cue.time - old, cue);
    cueChanged(cue);
    renderCueList();
  });

  const mediaSel = el('select', {}, ...mediaOptions(cue.mediaId, false, false));
  mediaSel.addEventListener('change', () => { cue.mediaId = mediaSel.value; cueChanged(cue); renderTimeline(); });

  const dur = el('input', { type: 'number', min: '0.2', step: '0.1', value: String(tr.duration) });
  if (tr.stages.length) {
    dur.disabled = true;
    dur.title = 'With stages, the transition length is the latest stage end — edit the stages below.';
  }
  dur.addEventListener('change', () => {
    const old = tr.duration;
    tr.duration = Math.max(0.2, Number(dur.value) || 2);
    rippleShift(cue.time, tr.duration - old, cue);
    cueChanged(cue);
    renderCueList();
  });

  // Hold = how long this image stays after its transition, i.e. the gap to the
  // next cue (or the project end hold for the last cue). Editing it moves the
  // next cue and ripples the rest.
  const next = sorted[idx + 1] ?? null;
  const holdValue = next
    ? Math.max(0, next.time - (cue.time + tr.duration))
    : settings.endHold;
  const hold = el('input', { type: 'number', min: '0', step: '0.1', value: String(+holdValue.toFixed(2)) });
  hold.addEventListener('change', () => {
    const newHold = Math.max(0, Number(hold.value) || 0);
    if (next) {
      const oldNextT = next.time;
      next.time = Math.round((cue.time + tr.duration + newHold) * 100) / 100;
      rippleShift(oldNextT, next.time - oldNextT, next);
    } else {
      settings.endHold = newHold;
      $<HTMLInputElement>('end-hold').value = String(newHold);
    }
    cueChanged(cue);
    renderCueList();
  });

  const mode = el('select', {},
    el('option', { value: 'reveal' }, 'Reveal (180° flip)'),
    el('option', { value: 'cardback' }, 'Card back (360° flip)'),
  );
  mode.value = tr.mode;

  const axis = el('select', {},
    el('option', { value: 'x' }, 'Flip up/down'),
    el('option', { value: 'y' }, 'Flip left/right'),
  );
  axis.value = tr.axis;
  axis.addEventListener('change', () => { tr.axis = axis.value as Cue['tr']['axis']; cueChanged(cue); });

  const stagger = el('input', { type: 'range', min: '0', max: '0.95', step: '0.05', value: String(tr.stagger) });
  stagger.addEventListener('input', () => { tr.stagger = Number(stagger.value); cueChanged(cue); });

  const backColor = el('input', { type: 'color', value: tr.backColor });
  backColor.addEventListener('input', () => { tr.backColor = backColor.value; cueChanged(cue); });

  const backImg = el('select', {}, ...mediaOptions(tr.backMediaId, true, true));
  backImg.addEventListener('change', () => { tr.backMediaId = backImg.value || null; cueChanged(cue); });

  const backRows = [
    labeledRow('Back color', backColor),
    labeledRow('Back image', backImg),
  ];
  const setBackVisible = (): void => {
    for (const r of backRows) r.style.display = tr.mode === 'cardback' ? '' : 'none';
  };
  setBackVisible();
  mode.addEventListener('change', () => {
    tr.mode = mode.value as Cue['tr']['mode'];
    setBackVisible();
    cueChanged(cue);
  });

  const del = el('button', { class: 'del', title: 'Delete cue' }, '✕');
  del.addEventListener('click', () => {
    cues = cues.filter((c) => c.id !== cue.id);
    selectedCueId = null;
    audioDirty = true;
    renderCueList();
    updateTransport();
  });

  // Duplicate right after this cue — point it at the same media + card-back
  // mode for an "effect flip" that keeps the image on screen.
  const dup = el('button', { class: 'btn subtle', title: 'Duplicate this cue right after itself (same media = flip-in-place effect)' }, '⧉');
  dup.addEventListener('click', () => {
    const copy: Cue = {
      id: `cue-${nextCueId++}`,
      time: Math.round((cue.time + tr.duration) * 100) / 100,
      mediaId: cue.mediaId,
      tr: JSON.parse(JSON.stringify(tr)) as Cue['tr'],
    };
    rippleShift(cue.time, tr.duration, cue);
    cues.push(copy);
    selectedCueId = copy.id;
    audioDirty = true;
    renderCueList();
    updateTransport();
  });

  const jump = el('button', { class: 'btn subtle', title: 'Jump playhead here' }, '⤓');
  jump.addEventListener('click', () => {
    playhead = cue.time;
    scrubbed = true;
    clickTrack.seek(playhead);
    updatePlayheadUI();
  });

  const staggerRow = labeledRow('Stagger', stagger);
  if (tr.stages.length) staggerRow.style.display = 'none'; // per-stage staggers apply

  cueInspector.append(
    el('div', { class: 'cue-head' },
      el('span', {}, `Cue ${idx + 1} of ${sorted.length}`),
      el('span', {}, jump, ' ', dup, ' ', del),
    ),
    labeledRow('Start (s)', time),
    labeledRow('Media', mediaSel),
    labeledRow('Duration (s)', dur),
    labeledRow('Hold (s)', hold),
    labeledRow('Mode', mode),
    labeledRow('Direction', axis),
    staggerRow,
    ...backRows,
    renderMaskLayers(cue),
    renderStages(cue),
  );
}

/** Keeps tr.duration mirroring the latest stage end (rippling later cues). */
function syncStageDuration(cue: Cue): void {
  const eff = Math.round(effectiveTransitionDuration(cue.tr) * 100) / 100;
  const old = cue.tr.duration;
  if (Math.abs(eff - old) > 1e-9) {
    cue.tr.duration = eff;
    rippleShift(cue.time, eff - old, cue);
  }
}

function renderStages(cue: Cue): HTMLElement {
  const tr = cue.tr;
  const container = el('div', {},
    el('div', { class: 'mask-hint' },
      'Stages (optional): a selection mask claims tiles for an early/late group; the Rest stage flips everything left over at its own time'),
  );

  if (!tr.stages.length) {
    const enable = el('button', { class: 'btn subtle' }, '+ Split timing into stages');
    enable.addEventListener('click', () => {
      const d = tr.duration;
      tr.stages = [
        {
          selectionMaskId: 'builtin:radial-out', selectionInvert: true, threshold: 0.5,
          start: 0, duration: Math.round(d * 50) / 100, stagger: tr.stagger,
        },
        {
          selectionMaskId: 'rest', selectionInvert: false, threshold: 0,
          start: Math.round(d * 60) / 100, duration: Math.round(d * 40) / 100, stagger: tr.stagger,
        },
      ];
      syncStageDuration(cue);
      cueChanged(cue);
      renderCueList();
    });
    container.append(enable);
    return container;
  }

  const numInput = (value: number, min: string, step: string, title: string, apply: (v: number) => void): HTMLInputElement => {
    const input = el('input', { type: 'number', min, step, value: String(value), title });
    input.addEventListener('change', () => {
      apply(Number(input.value) || 0);
      syncStageDuration(cue);
      cueChanged(cue);
      renderCueList();
    });
    return input;
  };

  tr.stages.forEach((stage, i) => {
    const isRest = stage.selectionMaskId === 'rest';
    const box = el('div', { class: 'stage-box' });

    if (isRest) {
      box.append(el('div', { class: 'stage-title' }, 'Rest of the tiles'));
    } else {
      const sel = el('select', {}, ...maskLayerOptions(stage.selectionMaskId));
      if (sel.selectedIndex < 0) sel.value = 'builtin:radial-out';
      sel.addEventListener('change', () => { stage.selectionMaskId = sel.value; cueChanged(cue); });

      const inv = el('input', { type: 'checkbox', title: 'Invert selection' });
      inv.checked = stage.selectionInvert;
      inv.addEventListener('change', () => { stage.selectionInvert = inv.checked; cueChanged(cue); });

      const th = numInput(stage.threshold, '0', '0.05', 'Selection threshold (tile joins when mask ≥ this)', (v) => {
        stage.threshold = Math.min(1, Math.max(0, v));
      });

      const rm = el('button', { class: 'del', title: 'Remove stage' }, '✕');
      rm.addEventListener('click', () => {
        tr.stages.splice(i, 1);
        if (!tr.stages.some((s) => s.selectionMaskId !== 'rest')) tr.stages = [];
        else syncStageDuration(cue);
        cueChanged(cue);
        renderCueList();
      });

      box.append(el('div', { class: 'mask-row' }, sel, inv, th, rm));
    }

    box.append(el('div', { class: 'mask-row' },
      el('span', { class: 'stage-label' }, 'start'),
      numInput(stage.start, '0', '0.1', 'Stage start (s after transition begins)', (v) => { stage.start = Math.max(0, v); }),
      el('span', { class: 'stage-label' }, 'dur'),
      numInput(stage.duration, '0.1', '0.1', 'Stage flip window (s)', (v) => { stage.duration = Math.max(0.1, v); }),
      el('span', { class: 'stage-label' }, 'stag'),
      numInput(stage.stagger, '0', '0.05', 'Stagger within the stage (0..0.95)', (v) => { stage.stagger = Math.min(0.95, Math.max(0, v)); }),
    ));
    container.append(box);
  });

  const add = el('button', { class: 'btn subtle' }, '+ Add stage');
  add.addEventListener('click', () => {
    const restIdx = tr.stages.findIndex((s) => s.selectionMaskId === 'rest');
    const stage = {
      selectionMaskId: 'builtin:split', selectionInvert: false, threshold: 0.5,
      start: 0, duration: 1, stagger: 0.5,
    };
    if (restIdx >= 0) tr.stages.splice(restIdx, 0, stage);
    else tr.stages.push(stage);
    syncStageDuration(cue);
    cueChanged(cue);
    renderCueList();
  });
  const clear = el('button', { class: 'btn subtle' }, 'Remove stages');
  clear.addEventListener('click', () => {
    tr.stages = [];
    cueChanged(cue);
    renderCueList();
  });
  container.append(el('div', { class: 'btn-row' }, add, clear));
  return container;
}

function maskLayerOptions(selected: string): HTMLOptionElement[] {
  const opts = [
    ...BUILTIN_MASKS.map((m) => el('option', { value: m.id }, m.label)),
    ...[...media.values()]
      .filter((m) => m.type === 'image')
      .map((m) => el('option', { value: `media:${m.id}` }, `Image: ${m.name}`)),
  ];
  for (const o of opts) if (o.value === selected) o.selected = true;
  return opts;
}

function renderMaskLayers(cue: Cue): HTMLElement {
  const tr = cue.tr;
  const container = el('div', {},
    el('div', { class: 'mask-hint' },
      'Masks (flip order = weighted mix; invert ⇄, weight = influence)'),
  );

  tr.masks.forEach((layer, i) => {
    const sel = el('select', {}, ...maskLayerOptions(layer.maskId));
    if (sel.selectedIndex < 0) sel.value = 'builtin:ltr';
    sel.addEventListener('change', () => { layer.maskId = sel.value; cueChanged(cue); });

    const inv = el('input', { type: 'checkbox', title: 'Invert this mask' });
    inv.checked = layer.invert;
    inv.addEventListener('change', () => { layer.invert = inv.checked; cueChanged(cue); });

    const wt = el('input', { type: 'number', min: '0', max: '5', step: '0.1', value: String(layer.weight), title: 'Weight' });
    wt.addEventListener('change', () => {
      layer.weight = Math.min(5, Math.max(0, Number(wt.value) || 1));
      cueChanged(cue);
    });

    const rm = el('button', { class: 'del', title: 'Remove mask layer' }, '✕');
    rm.addEventListener('click', () => {
      tr.masks.splice(i, 1);
      if (tr.masks.length === 0) tr.masks.push({ maskId: 'builtin:ltr', invert: false, weight: 1 });
      cueChanged(cue);
      renderCueInspector();
    });

    container.append(el('div', { class: 'mask-row' }, sel, inv, wt, rm));
  });

  const add = el('button', { class: 'btn subtle' }, '+ Add mask layer');
  add.addEventListener('click', () => {
    tr.masks.push({ maskId: 'builtin:random', invert: false, weight: 0.3 });
    cueChanged(cue);
    renderCueInspector();
  });
  container.append(add);
  return container;
}

// ---------------------------------------------------------------------------
// Transport / playback
// ---------------------------------------------------------------------------

const fmt = (t: number): string => t.toFixed(2);

function updateTransport(): void {
  const total = totalDuration();
  scrub.max = String(total);
  if (!exporting) scrub.value = String(playhead);
  timeLabel.textContent = `${fmt(playhead)} / ${fmt(total)}`;
  updatePlayheadUI();
}

function setPlaying(v: boolean): void {
  playing = v;
  playBtn.textContent = v ? '⏸' : '▶';
}

let lastTick = performance.now();
function tick(now: number): void {
  const dt = (now - lastTick) / 1000;
  lastTick = now;
  if (!exporting) {
    if (playing) {
      playhead += dt;
      const total = totalDuration();
      if (playhead >= total) {
        if (loopCheck.checked) {
          playhead = 0;
          scrubbed = true;
          clickTrack.seek(0);
        } else {
          playhead = total;
          setPlaying(false);
        }
      }
      refreshAudioIfNeeded();
      clickTrack.tick(playhead, playing);
    }
    syncPreviewVideos(playhead);
    applyFrame(playhead);
    updateTransport();
  }
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

let exportAbort: AbortController | null = null;

/**
 * Freezes every control that could change the canvas or timeline while frames
 * are being encoded (a resize mid-export breaks the encoder). Only the export
 * panel's Cancel button stays usable.
 */
function setUiLocked(locked: boolean): void {
  const exportPanel = exportBtn.closest('.panel');
  for (const panel of document.querySelectorAll<HTMLElement>('#sidebar .panel')) {
    if (panel !== exportPanel) panel.inert = locked;
  }
  for (const node of exportPanel?.querySelectorAll<HTMLElement>('input, select') ?? []) {
    (node as HTMLInputElement).disabled = locked;
  }
  $('timeline').inert = locked;
  $('transport').inert = locked;
  document.body.classList.toggle('exporting', locked);
}

async function runExport(): Promise<void> {
  if (!cues.length) {
    exportStatus.textContent = 'Add at least one cue before exporting.';
    return;
  }
  const fps = Number($<HTMLSelectElement>('export-fps').value);
  const bitrateMbps = Number($<HTMLInputElement>('export-bitrate').value) || 45;
  const filename = $<HTMLInputElement>('export-name').value.trim() || 'tile-flips.mp4';
  const duration = totalDuration();

  exporting = true;
  setPlaying(false);
  for (const m of media.values()) m.video?.pause();
  exportAbort = new AbortController();
  setUiLocked(true);
  exportBtn.disabled = true;
  exportCancelBtn.hidden = false;
  exportProgress.hidden = false;
  exportProgress.value = 0;
  const prevScale = Number($<HTMLSelectElement>('preview-scale').value);
  engine.setRenderScale(1);

  try {
    let audio: AudioBuffer | null = null;
    if (clickTrack.settings.enabled) {
      exportStatus.textContent = 'Rendering audio…';
      refreshAudioIfNeeded();
      audio = await clickTrack.renderOffline(duration);
    }
    // The encoder/muxer stack is large, so it loads only when an export starts.
    const { exportVideo } = await import('./export');
    const blob = await exportVideo({
      width: settings.width,
      height: settings.height,
      fps,
      bitrateMbps,
      duration,
      canvas,
      audio,
      renderFrame: applyFrameForExport,
      signal: exportAbort.signal,
      onProgress: (done, total) => {
        exportProgress.value = done / total;
        exportStatus.textContent = `Rendering frame ${done} / ${total}…`;
      },
    });
    downloadBlob(blob, filename.endsWith('.mp4') ? filename : `${filename}.mp4`);
    exportStatus.textContent = `Done — ${(blob.size / 1e6).toFixed(1)} MB saved as ${filename}`;
  } catch (err) {
    exportStatus.textContent = err instanceof DOMException && err.name === 'AbortError'
      ? 'Export cancelled.'
      : `Export failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    engine.setRenderScale(prevScale);
    exportBtn.disabled = false;
    exportCancelBtn.hidden = true;
    exportProgress.hidden = true;
    exporting = false;
    exportAbort = null;
    setUiLocked(false);
  }
}

// ---------------------------------------------------------------------------
// Settings wiring
// ---------------------------------------------------------------------------

function reconfigure(): void {
  delayCache.clear();
  audioDirty = true;
  engine.configure(settings.width, settings.height, settings.tileW, settings.tileH, settings.gap);
  canvas.style.aspectRatio = `${settings.width} / ${settings.height}`;
}

function wireSettings(): void {
  $<HTMLSelectElement>('resolution').addEventListener('change', (e) => {
    const [w, h] = (e.target as HTMLSelectElement).value.split('x').map(Number);
    settings.width = w;
    settings.height = h;
    reconfigure();
  });
  const clampTile = (v: string): number => Math.min(600, Math.max(10, Number(v) || 120));
  $<HTMLInputElement>('tile-width').addEventListener('change', (e) => {
    settings.tileW = clampTile((e.target as HTMLInputElement).value);
    reconfigure();
  });
  $<HTMLInputElement>('tile-height').addEventListener('change', (e) => {
    settings.tileH = clampTile((e.target as HTMLInputElement).value);
    reconfigure();
  });
  $<HTMLInputElement>('gap').addEventListener('input', (e) => {
    settings.gap = Number((e.target as HTMLInputElement).value);
    engine.configure(settings.width, settings.height, settings.tileW, settings.tileH, settings.gap);
  });

  const bindLook = (id: string, key: keyof LookSettings, clamp?: (v: number) => number): void => {
    $<HTMLInputElement>(id).addEventListener('input', (e) => {
      const raw = Number((e.target as HTMLInputElement).value) || 0;
      look[key] = clamp ? clamp(raw) : raw;
      engine.setLook(look);
    });
  };
  bindLook('light-azimuth', 'lightAzimuth');
  bindLook('light-elevation', 'lightElevation');
  bindLook('gloss', 'gloss');
  bindLook('bevel', 'bevel');
  bindLook('bounce', 'bounce');
  bindLook('jitter', 'jitter');
  $<HTMLInputElement>('jitter').addEventListener('input', () => { audioDirty = true; });
  bindLook('thickness', 'thickness', (v) => Math.min(60, Math.max(0, v)));
  $<HTMLInputElement>('bg-color').addEventListener('input', (e) => {
    settings.bgColor = (e.target as HTMLInputElement).value;
    engine.setBackground(settings.bgColor);
  });
  $<HTMLSelectElement>('preview-scale').addEventListener('change', (e) => {
    if (!exporting) engine.setRenderScale(Number((e.target as HTMLSelectElement).value));
  });
  $<HTMLInputElement>('end-hold').addEventListener('change', (e) => {
    settings.endHold = Math.max(0, Number((e.target as HTMLInputElement).value) || 0);
    updateTransport();
  });

  const fileInput = $<HTMLInputElement>('file-input');
  $('add-media').addEventListener('click', () => {
    // Prefer the File System Access picker: its handles are remembered, so
    // loading a project later can reopen the same files from disk.
    if (pickerSupported()) {
      void (async () => {
        const handles = await pickMediaFiles();
        const loaded: MediaItem[] = [];
        for (const handle of handles) {
          try {
            const file = await handle.getFile();
            loaded.push(await loadMediaFile(file));
            void saveFileHandle(file.name, handle);
          } catch (err) {
            alert(err instanceof Error ? err.message : String(err));
          }
        }
        if (loaded.length) addMedia(loaded);
      })();
    } else {
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', async () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = '';
    const loaded: MediaItem[] = [];
    for (const f of files) {
      try {
        loaded.push(await loadMediaFile(f));
      } catch (err) {
        alert(err instanceof Error ? err.message : String(err));
      }
    }
    addMedia(loaded);
  });

  $('load-demo').addEventListener('click', () => {
    // Demo images are the only media without a source URL; reuse them rather than piling up copies.
    const existing = [...media.values()].filter((m) => m.url === '' && m.type === 'image');
    const demo = existing.length ? existing : makeDemoMedia();
    if (!existing.length) addMedia(demo);
    if (!cues.length) {
      const trs: Array<Partial<Cue['tr']>> = [
        { masks: [{ maskId: 'builtin:radial-out', invert: false, weight: 1 }], mode: 'reveal', axis: 'x' },
        { masks: [{ maskId: 'builtin:ltr', invert: false, weight: 1 }], mode: 'cardback', axis: 'y' },
        {
          // layered demo: three vertical bands (via split mask) staggered by a diagonal sweep
          masks: [
            { maskId: 'builtin:split', invert: false, weight: 1 },
            { maskId: 'builtin:diag', invert: false, weight: 0.35 },
          ],
          mode: 'reveal',
          axis: 'x',
        },
      ];
      demo.forEach((m, i) => {
        cues.push({
          id: `cue-${nextCueId++}`,
          time: i * 3.5,
          mediaId: m.id,
          tr: { ...defaultTransition(), ...trs[i % trs.length] },
        });
      });
      selectedCueId = cues[0]?.id ?? null;
      renderCueList();
      updateTransport();
    }
  });

  $('add-cue').addEventListener('click', addCue);

  playBtn.addEventListener('click', () => {
    if (!playing && playhead >= totalDuration()) {
      playhead = 0;
      scrubbed = true;
    }
    setPlaying(!playing);
    if (playing && clickTrack.settings.enabled) {
      refreshAudioIfNeeded();
      clickTrack.seek(playhead);
      void clickTrack.activate();
    }
  });
  scrub.addEventListener('input', () => {
    playhead = Number(scrub.value);
    scrubbed = true;
    refreshAudioIfNeeded();
    clickTrack.seek(playhead);
  });

  exportBtn.addEventListener('click', () => void runExport());
  exportCancelBtn.addEventListener('click', () => exportAbort?.abort());

  $('save-project').addEventListener('click', saveProject);
  $('save-template').addEventListener('click', saveTemplate);
  const projectInput = $<HTMLInputElement>('project-file-input');
  // Both load buttons share one picker; the handler tells the formats apart,
  // so picking the "wrong" one still does the right thing.
  $('load-project').addEventListener('click', () => projectInput.click());
  $('load-template').addEventListener('click', () => projectInput.click());
  projectInput.addEventListener('change', async () => {
    const file = projectInput.files?.[0];
    projectInput.value = '';
    if (file) await loadConfigFile(file);
  });

  wireSoundPanel();

  window.addEventListener('keydown', (e) => {
    if (exporting) return;
    if (e.code === 'Space' && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLSelectElement)) {
      e.preventDefault();
      playBtn.click();
    }
  });
}

// ---------------------------------------------------------------------------
// Project save / load
// ---------------------------------------------------------------------------

interface ProjectFile {
  version: 1;
  kind?: 'tile-flips-project';
  settings: ProjectSettings;
  look: LookSettings;
  audio: AudioSettings;
  export: { fps: number; bitrateMbps: number; filename: string };
  /** Media are referenced by filename — the files themselves are re-added on load. */
  media: Array<{ id: string; name: string; type: MediaType; loop?: boolean }>;
  cues: Cue[];
}

/**
 * A template is the reusable half of a project: output format and tile look,
 * with no media, cues or timing. Load one to start new content that matches
 * the style of an existing piece.
 */
interface TemplateFile {
  version: 1;
  kind: 'tile-flips-template';
  settings: ProjectSettings;
  look: LookSettings;
  /** Optional so templates written before these fields existed still load. */
  audio?: AudioSettings;
  export?: { fps: number; bitrateMbps: number };
}

function saveTemplate(): void {
  const template: TemplateFile = {
    version: 1,
    kind: 'tile-flips-template',
    settings: { ...settings },
    look: { ...look },
    audio: { ...clickTrack.settings },
    // Encoder settings travel with the style; the output filename does not —
    // that belongs to the individual piece.
    export: {
      fps: Number($<HTMLSelectElement>('export-fps').value),
      bitrateMbps: Number($<HTMLInputElement>('export-bitrate').value) || 45,
    },
  };
  const blob = new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' });
  downloadBlob(blob, 'tile-flips-template.json');
}

/** Applies format, look, sound and encoder settings; media and cues are untouched. */
function applyTemplate(t: TemplateFile): void {
  Object.assign(settings, t.settings);
  Object.assign(look, t.look);
  if (t.audio) {
    // Sound ids missing from this browser get dropped when the panel
    // rebuilds, which falls back to the generated click.
    Object.assign(clickTrack.settings, defaultAudioSettings(), t.audio);
    clickTrack.invalidateBuffers();
    saveAudioSettings();
    refreshSoundPanelUI?.();
  }
  engine.setBackground(settings.bgColor);
  engine.setLook(look);
  reconfigure(); // rebuilds the tile grid, drops cached timings, flags audio
  syncControlsFromState(t.export);
  renderCueList();
  updateTransport();
}

function saveProject(): void {
  const project: ProjectFile = {
    version: 1,
    kind: 'tile-flips-project',
    settings,
    look,
    audio: clickTrack.settings,
    export: {
      fps: Number($<HTMLSelectElement>('export-fps').value),
      bitrateMbps: Number($<HTMLInputElement>('export-bitrate').value) || 45,
      filename: $<HTMLInputElement>('export-name').value,
    },
    media: [...media.values()].map((m) => ({ id: m.id, name: m.name, type: m.type, loop: !!m.loop })),
    cues,
  };
  const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
  downloadBlob(blob, 'tile-flips-project.json');
}

function applyProject(p: ProjectFile): void {
  setPlaying(false);
  playhead = 0;
  scrubbed = true;

  Object.assign(settings, p.settings);
  Object.assign(look, p.look);
  Object.assign(clickTrack.settings, defaultAudioSettings(), p.audio);
  clickTrack.invalidateBuffers();
  saveAudioSettings();

  cues = p.cues.map((c) => {
    const raw = c.tr as Cue['tr'] & { maskId?: string; invertMask?: boolean };
    const tr: Cue['tr'] = { ...defaultTransition(), ...raw };
    // migrate pre-mask-layer projects ({maskId, invertMask} → masks[])
    if (!Array.isArray(raw.masks) || raw.masks.length === 0) {
      tr.masks = [{ maskId: raw.maskId ?? 'builtin:ltr', invert: !!raw.invertMask, weight: 1 }];
    }
    if (!Array.isArray(tr.stages)) tr.stages = [];
    delete (tr as unknown as Record<string, unknown>).maskId;
    delete (tr as unknown as Record<string, unknown>).invertMask;
    return { ...c, tr };
  });
  selectedCueId = cues[0]?.id ?? null;
  let maxCueNum = 0;
  for (const c of cues) {
    const m = /^cue-(\d+)$/.exec(c.id);
    if (m) maxCueNum = Math.max(maxCueNum, Number(m[1]));
  }
  nextCueId = maxCueNum + 1;

  // re-link media references: match already-loaded files by name, queue the rest
  pendingMedia.clear();
  for (const ref of p.media) {
    const existing = [...media.values()].find((x) => x.name === ref.name);
    if (existing) {
      remapMediaId(ref.id, existing.id);
      existing.loop = !!ref.loop;
    } else {
      pendingMedia.set(ref.name, { id: ref.id, loop: !!ref.loop });
    }
  }

  engine.setBackground(settings.bgColor);
  engine.setLook(look);
  reconfigure(); // also clears delay cache and marks audio dirty
  syncControlsFromState(p.export);
  refreshSoundPanelUI?.();
  updateProjectStatus();
  renderMediaList();
  renderCueList();
  updateTransport();
}

/** Pushes loaded state back into the sidebar inputs. */
function syncControlsFromState(exp?: { fps: number; bitrateMbps: number; filename?: string }): void {
  const resSel = $<HTMLSelectElement>('resolution');
  const resValue = `${settings.width}x${settings.height}`;
  resSel.value = resValue;
  if (resSel.selectedIndex < 0) {
    resSel.append(el('option', { value: resValue }, `${settings.width} × ${settings.height}`));
    resSel.value = resValue;
  }
  $<HTMLInputElement>('tile-width').value = String(settings.tileW);
  $<HTMLInputElement>('tile-height').value = String(settings.tileH);
  $<HTMLInputElement>('gap').value = String(settings.gap);
  $<HTMLInputElement>('bg-color').value = settings.bgColor;
  $<HTMLInputElement>('end-hold').value = String(settings.endHold);
  $<HTMLInputElement>('light-azimuth').value = String(look.lightAzimuth);
  $<HTMLInputElement>('light-elevation').value = String(look.lightElevation);
  $<HTMLInputElement>('gloss').value = String(look.gloss);
  $<HTMLInputElement>('bevel').value = String(look.bevel);
  $<HTMLInputElement>('bounce').value = String(look.bounce);
  $<HTMLInputElement>('jitter').value = String(look.jitter);
  $<HTMLInputElement>('thickness').value = String(look.thickness);
  if (exp) {
    $<HTMLSelectElement>('export-fps').value = String(exp.fps);
    $<HTMLInputElement>('export-bitrate').value = String(exp.bitrateMbps);
    // templates carry no filename — keep whatever this session is using
    if (exp.filename) $<HTMLInputElement>('export-name').value = exp.filename;
  }
}

/** Loads either a full project or a template, detecting which it is. */
async function loadConfigFile(file: File): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    alert('Not a valid JSON file.');
    return;
  }
  const data = parsed as Partial<Omit<ProjectFile, 'kind'>> & { kind?: string };
  if (!data || data.version !== 1 || !data.settings || !data.look) {
    alert('Not a Tile Flips project or template file.');
    return;
  }
  // Templates carry no media/cues; anything that does is a full project.
  if (data.kind === 'tile-flips-template' || !Array.isArray(data.cues) || !Array.isArray(data.media)) {
    applyTemplate(data as unknown as TemplateFile);
    $('project-status').textContent =
      `Template applied — ${settings.width}×${settings.height}, tiles ${settings.tileW}×${settings.tileH}`;
    return;
  }
  applyProject(data as unknown as ProjectFile);
  // silently reopen whatever files the browser still has permission for
  await reconnectPendingMedia(false);
}

// ---------------------------------------------------------------------------
// Sound panel
// ---------------------------------------------------------------------------

function wireSoundPanel(): void {
  const enabled = $<HTMLInputElement>('sound-enabled');
  const soundList = $('sound-list');
  const uploadBtn = $<HTMLButtonElement>('sound-upload');
  const fileInput = $<HTMLInputElement>('sound-file-input');
  const testBtn = $<HTMLButtonElement>('sound-test');
  const volume = $<HTMLInputElement>('sound-volume');
  const density = $<HTMLInputElement>('sound-density');
  const pitch = $<HTMLInputElement>('sound-pitch');
  const offset = $<HTMLInputElement>('sound-offset');
  const offsetLabel = $('sound-offset-label');

  const s = clickTrack.settings;
  enabled.checked = s.enabled;
  volume.value = String(s.volume);
  density.value = String(s.density);
  pitch.value = String(s.pitchVar);
  offset.value = String(s.offsetMs);
  offsetLabel.textContent = String(s.offsetMs);

  const soundsChanged = (): void => {
    clickTrack.invalidateBuffers();
    saveAudioSettings();
  };

  const rebuildSoundList = async (): Promise<void> => {
    const stored = await listSounds();
    // drop ids whose files no longer exist
    const valid = new Set([SYNTH_ID, ...stored.map((snd) => snd.id)]);
    s.soundIds = s.soundIds.filter((id) => valid.has(id));
    if (s.soundIds.length === 0) s.soundIds = [SYNTH_ID];

    const row = (id: string, name: string, deletable: boolean): HTMLElement => {
      const check = el('input', { type: 'checkbox' }) as HTMLInputElement;
      check.checked = s.soundIds.includes(id);
      check.addEventListener('change', () => {
        if (check.checked) {
          s.soundIds.push(id);
        } else {
          s.soundIds = s.soundIds.filter((x) => x !== id);
          if (s.soundIds.length === 0) {
            s.soundIds = [SYNTH_ID];
            void rebuildSoundList();
          }
        }
        soundsChanged();
      });
      const children: Array<Node | string> = [
        check,
        el('span', { class: 'name', title: name }, name),
      ];
      if (deletable) {
        const del = el('button', { class: 'del', title: 'Delete sound' }, '✕');
        del.addEventListener('click', async () => {
          await deleteSound(id);
          s.soundIds = s.soundIds.filter((x) => x !== id);
          if (s.soundIds.length === 0) s.soundIds = [SYNTH_ID];
          soundsChanged();
          void rebuildSoundList();
        });
        children.push(del);
      }
      return el('div', { class: 'media-item' }, ...children);
    };

    soundList.replaceChildren(
      row(SYNTH_ID, 'Generated click', false),
      ...stored.map((snd) => row(snd.id, snd.name, true)),
    );
  };
  void rebuildSoundList();

  refreshSoundPanelUI = (): void => {
    enabled.checked = s.enabled;
    volume.value = String(s.volume);
    density.value = String(s.density);
    pitch.value = String(s.pitchVar);
    offset.value = String(s.offsetMs);
    offsetLabel.textContent = String(s.offsetMs);
    void rebuildSoundList();
  };

  enabled.addEventListener('change', () => {
    s.enabled = enabled.checked;
    saveAudioSettings();
  });
  uploadBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = '';
    for (const file of files) {
      const stored = await saveSound(file.name, file);
      s.soundIds.push(stored.id);
    }
    if (files.length === 0) return;
    soundsChanged();
    await rebuildSoundList();
    void clickTrack.playTest();
  });
  testBtn.addEventListener('click', () => void clickTrack.playTest());
  volume.addEventListener('input', () => {
    s.volume = Number(volume.value);
    clickTrack.applyVolume();
    saveAudioSettings();
  });
  density.addEventListener('input', () => {
    s.density = Number(density.value);
    audioDirty = true; // bucket size changed → recluster
    saveAudioSettings();
  });
  pitch.addEventListener('input', () => {
    s.pitchVar = Number(pitch.value);
    audioDirty = true;
    saveAudioSettings();
  });
  offset.addEventListener('input', () => {
    s.offsetMs = Number(offset.value);
    offsetLabel.textContent = String(s.offsetMs);
    clickTrack.seek(playhead); // rebase live scheduling on the shifted times
    saveAudioSettings();
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

engine.setBackground(settings.bgColor);
engine.setLook(look);
reconfigure();
wireTimeline();
// Debug/scripting hook (also handy for driving the app from the console).
Object.assign(window, { __tileflips: { engine, applyFrame, media, getCues: () => cues, setPlayhead: (t: number) => { playhead = t; scrubbed = true; } } });
wireSettings();
renderMediaList();
renderCueList();
updateTransport();
engine.setRenderScale(Number($<HTMLSelectElement>('preview-scale').value));
requestAnimationFrame((t) => {
  lastTick = t;
  requestAnimationFrame(tick);
});
