import * as THREE from 'three';
import type { FlipAxis, FlipMode, LookSettings, MediaItem } from './types';

const VERT = /* glsl */ `
uniform vec2 uRes;
uniform vec2 uTile;
uniform float uGapScale;
uniform float uMode;      // 0 = reveal (180°), 1 = cardback (360°)
uniform float uProgress;  // 0..1 over the whole transition
uniform float uAxis;      // 0 = flip about horizontal axis, 1 = about vertical axis
uniform float uThickness; // tile depth in canvas pixels
uniform float uBounce;    // 0..1 settle overshoot
uniform float uJitter;    // 0..1 mechanical imperfection

attribute vec2 aOrigin;   // tile lower-left corner in canvas pixels (y-up)
attribute float aStart;   // 0..1 — when this tile's flip window opens
attribute float aSpan;    // 0..1 — length of this tile's flip window
attribute float aRand;    // deterministic per-tile random 0..1

varying vec2 vUvFront;
varying vec2 vUvBack;
varying vec2 vTileUV;
varying float vLocal;
varying vec3 vNormal;
varying vec3 vViewDir;
varying float vFace;      // +1 front face, -1 back face, 0 edge
varying float vJit;       // per-tile brightness variation

const float PI = 3.141592653589793;

void main() {
  // per-tile window from the timing table, plus a little random slop that
  // stays inside the window so every tile still lands on time
  float jitterDelay = fract(aRand * 7.13) * 0.05 * uJitter * aSpan;
  float flipSpan = max(aSpan * (1.0 - 0.05 * uJitter), 0.0001);
  float lp = clamp((uProgress - aStart - jitterDelay) / flipSpan, 0.0, 1.0);
  vLocal = lp;

  // ease-out-back: snaps past the rest position by uBounce and settles, like a real flap
  float c1 = 3.0 * uBounce;
  float c3 = c1 + 1.0;
  float tm = lp - 1.0;
  float e = 1.0 + c3 * tm * tm * tm + c1 * tm * tm;

  float turns = uMode > 0.5 ? 2.0 : 1.0;
  float tilt = (fract(aRand * 3.71) - 0.5) * 0.03 * uJitter; // imperfect resting angle
  float ang = e * PI * turns + tilt;
  float c = cos(ang);
  float s = sin(ang);

  vec3 local = vec3(position.xy * uTile * uGapScale, position.z * uThickness);
  vec3 n0 = normal;
  vec3 pos;
  vec3 nrm;
  if (uAxis < 0.5) {
    pos = vec3(local.x, local.y * c - local.z * s, local.y * s + local.z * c);
    nrm = vec3(n0.x, n0.y * c - n0.z * s, n0.y * s + n0.z * c);
  } else {
    pos = vec3(local.x * c - local.z * s, local.y, local.x * s + local.z * c);
    nrm = vec3(n0.x * c - n0.z * s, n0.y, n0.x * s + n0.z * c);
  }

  vec2 center = aOrigin + uTile * 0.5 - uRes * 0.5;
  vec3 world = vec3(center, 0.0) + pos;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(world, 1.0);

  vNormal = nrm;
  vViewDir = cameraPosition - world;
  vFace = n0.z;

  vec2 uvLocal = position.xy + 0.5;
  vTileUV = uvLocal;
  vUvFront = (aOrigin + uvLocal * uTile) / uRes;
  vec2 uvBackLocal = uAxis < 0.5 ? vec2(uvLocal.x, 1.0 - uvLocal.y) : vec2(1.0 - uvLocal.x, uvLocal.y);
  vUvBack = (aOrigin + uvBackLocal * uTile) / uRes;

  vJit = 1.0 + (fract(aRand * 5.37) - 0.5) * 0.1 * uJitter;
}
`;

const FRAG = /* glsl */ `
uniform sampler2D uTexA;    uniform vec2 uCoverA;
uniform sampler2D uTexB;    uniform vec2 uCoverB;
uniform sampler2D uTexBack; uniform vec2 uCoverBack;
uniform vec3 uBackColor;
uniform float uBackUseTex;
uniform float uMode;
uniform vec3 uLightDir;   // direction TO the light, normalized
uniform float uGloss;     // specular intensity
uniform float uBevel;     // edge darkening strength

varying vec2 vUvFront;
varying vec2 vUvBack;
varying vec2 vTileUV;
varying float vLocal;
varying vec3 vNormal;
varying vec3 vViewDir;
varying float vFace;
varying float vJit;

vec3 samp(sampler2D t, vec2 uv, vec2 cover) {
  vec2 cuv = (uv - 0.5) * cover + 0.5;
  return texture2D(t, cuv).rgb;
}

void main() {
  vec3 base;
  if (vFace > 0.5) {
    // front face: outgoing image (cardback swaps to incoming halfway through the 360°)
    if (uMode > 0.5) {
      base = vLocal < 0.5 ? samp(uTexA, vUvFront, uCoverA) : samp(uTexB, vUvFront, uCoverB);
    } else {
      base = samp(uTexA, vUvFront, uCoverA);
    }
  } else if (vFace < -0.5) {
    // back face: the incoming image (reveal) or the configured card back
    if (uMode > 0.5) {
      base = mix(uBackColor, samp(uTexBack, vUvBack, uCoverBack), uBackUseTex);
    } else {
      base = samp(uTexB, vUvBack, uCoverB);
    }
  } else {
    // side face of the tile slab
    base = vec3(0.045);
  }

  // bevel: darken toward tile borders so each tile reads as a separate object
  if (abs(vFace) > 0.5) {
    float d = min(min(vTileUV.x, 1.0 - vTileUV.x), min(vTileUV.y, 1.0 - vTileUV.y));
    float b = smoothstep(0.0, 0.12, d);
    base *= mix(1.0 - 0.55 * uBevel, 1.0, b);
  }

  vec3 n = normalize(vNormal);
  vec3 v = normalize(vViewDir);
  vec3 l = uLightDir;
  float diff = clamp(dot(n, l), 0.0, 1.0);
  float shade = 0.45 + 0.55 * diff;
  vec3 h = normalize(l + v);
  float spec = pow(clamp(dot(n, h), 0.0, 1.0), 48.0) * uGloss;

  gl_FragColor = vec4(base * shade * vJit + vec3(spec), 1.0);
  #include <colorspace_fragment>
}
`;

interface SlotState { width: number; height: number; }

/**
 * Renders a full-frame grid of flippable tile slabs with three.js.
 * Each tile is a thin instanced box lit by a directional light with specular
 * glint, bevel shading, settle-bounce easing, and per-tile mechanical jitter.
 * All animation state comes in through uniforms + per-tile attributes, so a
 * frame is a pure function of (textures, progress) — which keeps export
 * deterministic.
 */
export class TileFlipEngine {
  readonly renderer: THREE.WebGLRenderer;
  readonly canvas: HTMLCanvasElement;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(30, 16 / 9, 1, 100000);
  private mesh: THREE.InstancedMesh | null = null;
  private material: THREE.ShaderMaterial;
  private black: THREE.DataTexture;
  private uniforms: Record<string, THREE.IUniform>;
  private slots: { a: SlotState | null; b: SlotState | null; back: SlotState | null } = {
    a: null, b: null, back: null,
  };

  width = 3840;
  height = 2160;
  tileW = 120;
  tileH = 120;
  cols = 0;
  rows = 0;
  private renderScale = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.black.needsUpdate = true;

    this.uniforms = {
      uRes: { value: new THREE.Vector2(this.width, this.height) },
      uTile: { value: new THREE.Vector2(this.tileW, this.tileH) },
      uGapScale: { value: 0.94 },
      uMode: { value: 0 },
      uProgress: { value: 0 },
      uAxis: { value: 0 },
      uThickness: { value: 6 },
      uBounce: { value: 0.35 },
      uJitter: { value: 0.4 },
      uLightDir: { value: new THREE.Vector3(0.3, 0.45, 0.85).normalize() },
      uGloss: { value: 0.35 },
      uBevel: { value: 0.35 },
      uTexA: { value: this.black }, uCoverA: { value: new THREE.Vector2(1, 1) },
      uTexB: { value: this.black }, uCoverB: { value: new THREE.Vector2(1, 1) },
      uTexBack: { value: this.black }, uCoverBack: { value: new THREE.Vector2(1, 1) },
      uBackColor: { value: new THREE.Color('#1c1c22') },
      uBackUseTex: { value: 0 },
    };

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: this.uniforms,
      side: THREE.FrontSide,
    });
  }

  /** Rebuilds the tile grid. Call when resolution or tile size changes. */
  configure(width: number, height: number, tileW: number, tileH: number, gap: number): void {
    this.width = width;
    this.height = height;
    this.tileW = tileW;
    this.tileH = tileH;
    (this.uniforms.uRes.value as THREE.Vector2).set(width, height);
    (this.uniforms.uTile.value as THREE.Vector2).set(tileW, tileH);
    this.uniforms.uGapScale.value = 1 - gap;

    this.cols = Math.ceil(width / tileW);
    this.rows = Math.ceil(height / tileH);
    const count = this.cols * this.rows;

    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
    }

    const geo = new THREE.BoxGeometry(1, 1, 1);
    const origins = new Float32Array(count * 2);
    const rands = new Float32Array(count);
    let k = 0;
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        origins[k * 2] = c * tileW;
        origins[k * 2 + 1] = r * tileH;
        // deterministic hash so preview and export always agree
        rands[k] = fract(Math.sin((k + 1) * 12.9898) * 43758.5453);
        k++;
      }
    }
    geo.setAttribute('aOrigin', new THREE.InstancedBufferAttribute(origins, 2));
    geo.setAttribute('aStart', new THREE.InstancedBufferAttribute(new Float32Array(count), 1));
    const spans = new Float32Array(count);
    spans.fill(1);
    geo.setAttribute('aSpan', new THREE.InstancedBufferAttribute(spans, 1));
    geo.setAttribute('aRand', new THREE.InstancedBufferAttribute(rands, 1));

    this.mesh = new THREE.InstancedMesh(geo, this.material, count);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const dist = height / 2 / Math.tan(fovRad / 2);
    this.camera.aspect = width / height;
    this.camera.near = dist / 10;
    this.camera.far = dist * 10;
    this.camera.position.set(0, 0, dist);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateProjectionMatrix();

    this.setRenderScale(this.renderScale);
    this.recomputeCovers();
  }

  /** Applies the surface/lighting/motion look controls. */
  setLook(look: LookSettings): void {
    const az = (look.lightAzimuth * Math.PI) / 180;
    const el = (look.lightElevation * Math.PI) / 180;
    (this.uniforms.uLightDir.value as THREE.Vector3)
      .set(Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el))
      .normalize();
    this.uniforms.uGloss.value = look.gloss;
    this.uniforms.uBevel.value = look.bevel;
    this.uniforms.uBounce.value = look.bounce;
    this.uniforms.uJitter.value = look.jitter;
    this.uniforms.uThickness.value = look.thickness;
  }

  /** Drawing-buffer scale relative to project resolution (1 for export). */
  setRenderScale(scale: number): void {
    this.renderScale = scale;
    this.renderer.setSize(Math.round(this.width * scale), Math.round(this.height * scale), false);
  }

  setBackground(cssColor: string): void {
    this.renderer.setClearColor(new THREE.Color().setStyle(cssColor), 1);
  }

  setSlotA(m: MediaItem | null): void { this.setSlot('A', m); }
  setSlotB(m: MediaItem | null): void { this.setSlot('B', m); }

  setBack(cssColor: string, backMedia: MediaItem | null): void {
    (this.uniforms.uBackColor.value as THREE.Color).setStyle(cssColor);
    this.uniforms.uBackUseTex.value = backMedia ? 1 : 0;
    this.setSlot('Back', backMedia);
  }

  setTransition(mode: FlipMode, axis: FlipAxis): void {
    this.uniforms.uMode.value = mode === 'cardback' ? 1 : 0;
    this.uniforms.uAxis.value = axis === 'y' ? 1 : 0;
  }

  setProgress(p: number): void {
    this.uniforms.uProgress.value = Math.min(Math.max(p, 0), 1);
  }

  /** Uploads the per-tile flip windows (normalized 0..1 over the transition). */
  setTiming(timing: { start: Float32Array; span: Float32Array }): void {
    if (!this.mesh) return;
    const startAttr = this.mesh.geometry.getAttribute('aStart') as THREE.InstancedBufferAttribute;
    (startAttr.array as Float32Array).set(timing.start.subarray(0, startAttr.count));
    startAttr.needsUpdate = true;
    const spanAttr = this.mesh.geometry.getAttribute('aSpan') as THREE.InstancedBufferAttribute;
    (spanAttr.array as Float32Array).set(timing.span.subarray(0, spanAttr.count));
    spanAttr.needsUpdate = true;
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  private setSlot(which: 'A' | 'B' | 'Back', m: MediaItem | null): void {
    const key = which.toLowerCase() as 'a' | 'b' | 'back';
    this.uniforms[`uTex${which}`].value = m ? m.texture : this.black;
    this.slots[key] = m ? { width: m.width, height: m.height } : null;
    this.updateCover(which, this.slots[key]);
  }

  private recomputeCovers(): void {
    this.updateCover('A', this.slots.a);
    this.updateCover('B', this.slots.b);
    this.updateCover('Back', this.slots.back);
  }

  /** Cover-fit UV transform: scales full-canvas UVs into the centered crop of the texture. */
  private updateCover(which: 'A' | 'B' | 'Back', slot: SlotState | null): void {
    const v = this.uniforms[`uCover${which}`].value as THREE.Vector2;
    if (!slot || slot.width <= 0 || slot.height <= 0) {
      v.set(1, 1);
      return;
    }
    const s = Math.max(this.width / slot.width, this.height / slot.height);
    v.set(this.width / (slot.width * s), this.height / (slot.height * s));
  }
}

function fract(x: number): number {
  return x - Math.floor(x);
}
