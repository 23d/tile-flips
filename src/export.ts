import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  type AudioCodec,
  type VideoCodec,
} from 'mediabunny';

export interface ExportOptions {
  width: number;
  height: number;
  fps: number;
  bitrateMbps: number;
  /** Total output length in seconds. */
  duration: number;
  canvas: HTMLCanvasElement;
  /** Must leave the canvas holding the fully rendered frame for time t when it resolves. */
  renderFrame: (t: number) => Promise<void>;
  /** Optional pre-rendered audio to mux in as an AAC/Opus track. */
  audio?: AudioBuffer | null;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * Preference order: H.264 (most compatible playback) → HEVC → VP9 → AV1.
 * Hardware H.264 encoders typically top out around 4K, so very large frames
 * (4096×4096, ultrawide) usually land on one of the fallbacks.
 */
const VIDEO_CODECS: VideoCodec[] = ['avc', 'hevc', 'vp9', 'av1'];
const AUDIO_CODECS: AudioCodec[] = ['aac', 'opus'];
const AUDIO_BITRATE = 192_000;

/**
 * Frame-by-frame deterministic export: render → capture the canvas → encode
 * via WebCodecs → mux into a fast-start MP4 (Mediabunny).
 * Requires a browser with WebCodecs encoders (Chrome or Edge).
 */
export async function exportVideo(o: ExportOptions): Promise<Blob> {
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('Video export needs WebCodecs — use Chrome or Edge.');
  }

  // A bare number passed to Quality means a 0..1 quality level, so the bitrate must be named explicitly.
  const videoQuality = new Quality({ bitrate: Math.round(o.bitrateMbps * 1_000_000), bitrateMode: 'variable' });
  const audioQuality = new Quality({ bitrate: AUDIO_BITRATE });
  const videoCodec = await getFirstEncodableVideoCodec(VIDEO_CODECS, {
    width: o.width, height: o.height, quality: videoQuality, frameRate: o.fps,
  });
  if (!videoCodec) {
    throw new Error(
      `No video encoder available for ${o.width}×${o.height}@${o.fps} in this browser — `
      + 'try a lower resolution or frame rate.',
    );
  }

  const audioCodec = o.audio
    ? await getFirstEncodableAudioCodec(AUDIO_CODECS, {
        numberOfChannels: o.audio.numberOfChannels,
        sampleRate: o.audio.sampleRate,
        quality: audioQuality,
      })
    : null;

  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new BufferTarget(),
  });
  const video = new CanvasSource(o.canvas, {
    codec: videoCodec,
    quality: videoQuality,
    keyFrameInterval: 2,
    latencyMode: 'quality',
  });
  output.addVideoTrack(video, { frameRate: o.fps });

  let audio: AudioBufferSource | null = null;
  if (o.audio && audioCodec) {
    audio = new AudioBufferSource({ codec: audioCodec, quality: audioQuality });
    output.addAudioTrack(audio);
  }

  const total = Math.max(1, Math.round(o.duration * o.fps));
  try {
    await output.start();
    // The click track is small and fully pre-rendered, so it goes in first.
    if (audio && o.audio) {
      await audio.add(o.audio);
      audio.close();
    }
    for (let i = 0; i < total; i++) {
      if (o.signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
      await o.renderFrame(i / o.fps);
      // Awaiting add() applies encoder backpressure, so raw 4K frames never pile up.
      await video.add(i / o.fps, 1 / o.fps);
      o.onProgress?.(i + 1, total);
    }
    video.close();
    await output.finalize();
  } catch (err) {
    if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel();
    throw err;
  }

  const buffer = (output.target as BufferTarget).buffer;
  if (!buffer) throw new Error('Export produced no data.');
  return new Blob([buffer], { type: 'video/mp4' });
}
