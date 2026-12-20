import * as THREE from 'three';
import type { MediaItem } from './types';

let nextId = 1;
const makeId = (): string => `m${nextId++}-${Date.now().toString(36)}`;

export async function loadMediaFile(file: File): Promise<MediaItem> {
  const url = URL.createObjectURL(file);
  if (file.type.startsWith('video/')) {
    return loadVideo(url, file.name);
  }
  // Decode to a canvas rather than using the ImageBitmap directly: three.js
  // ignores texture.flipY for ImageBitmap sources, which renders them upside
  // down in our shader. Canvas sources upload with the expected orientation
  // and double as the mask-sampling source.
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return imageItem(canvas, file.name, url);
}

function imageItem(source: ImageBitmap | HTMLCanvasElement, name: string, url: string): MediaItem {
  const texture = new THREE.Texture(source as unknown as HTMLImageElement);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return {
    id: makeId(),
    name,
    type: 'image',
    url,
    texture,
    width: source.width,
    height: source.height,
    source,
  };
}

function loadVideo(url: string, name: string): Promise<MediaItem> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.src = url;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    video.addEventListener('loadedmetadata', () => {
      const texture = new THREE.VideoTexture(video);
      texture.colorSpace = THREE.SRGBColorSpace;
      resolve({
        id: makeId(),
        name,
        type: 'video',
        url,
        texture,
        width: video.videoWidth,
        height: video.videoHeight,
        video,
        duration: video.duration,
      });
    }, { once: true });
    video.addEventListener('error', () => reject(new Error(`Could not load video: ${name}`)), { once: true });
  });
}

export function disposeMedia(m: MediaItem): void {
  m.texture.dispose();
  if (m.video) {
    m.video.pause();
    m.video.removeAttribute('src');
    m.video.load();
  }
  if (m.url.startsWith('blob:')) URL.revokeObjectURL(m.url);
}

/** Seeks a video and resolves once the frame is actually available (with a safety timeout). */
export function seekVideo(video: HTMLVideoElement, time: number): Promise<void> {
  const max = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.001) : time;
  const target = Math.min(Math.max(time, 0), max);
  if (Math.abs(video.currentTime - target) < 1 / 240) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', done);
      resolve();
    };
    video.addEventListener('seeked', done);
    video.currentTime = target;
    setTimeout(done, 1000);
  });
}

/** Procedurally generated demo images so the app works before any files are added. */
export function makeDemoMedia(): MediaItem[] {
  const w = 1920;
  const h = 1080;

  const paintings: Array<{ name: string; paint: (ctx: CanvasRenderingContext2D) => void }> = [
    {
      name: 'Demo — Sunset',
      paint: (ctx) => {
        const g = ctx.createLinearGradient(0, 0, 0, h);
        g.addColorStop(0, '#2b1055');
        g.addColorStop(0.6, '#e96443');
        g.addColorStop(1, '#f5c469');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#ffe9b0';
        ctx.beginPath();
        ctx.arc(w * 0.5, h * 0.62, 160, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(20,10,40,0.85)';
        ctx.fillRect(0, h * 0.78, w, h * 0.22);
      },
    },
    {
      name: 'Demo — Grid',
      paint: (ctx) => {
        ctx.fillStyle = '#04303a';
        ctx.fillRect(0, 0, w, h);
        ctx.strokeStyle = '#18e0c8';
        ctx.lineWidth = 3;
        for (let x = 0; x <= w; x += 120) {
          ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
        }
        for (let y = 0; y <= h; y += 120) {
          ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
        }
        ctx.fillStyle = '#18e0c8';
        ctx.font = 'bold 220px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('TWO', w / 2, h / 2);
      },
    },
    {
      name: 'Demo — Stripes',
      paint: (ctx) => {
        ctx.fillStyle = '#33021f';
        ctx.fillRect(0, 0, w, h);
        ctx.save();
        ctx.translate(w / 2, h / 2);
        ctx.rotate(-Math.PI / 6);
        for (let i = -12; i < 12; i++) {
          ctx.fillStyle = i % 2 === 0 ? '#ff2e88' : '#ffb3d1';
          ctx.fillRect(-w, i * 90, w * 2, 55);
        }
        ctx.restore();
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 200px "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('THREE', w / 2, h / 2);
      },
    },
  ];

  return paintings.map(({ name, paint }) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    paint(canvas.getContext('2d')!);
    return imageItem(canvas, name, '');
  });
}
