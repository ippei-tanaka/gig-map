import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import type { Contribution } from "./contributions";
import { GlyphAtlas, cleanMessage, tileChars } from "./glyphs";

// ---------- tunables ----------
// NOTE: GRID_W/GRID_H are part of the stored format — a saved point's (x, y)
// maps back to a grid cell, which decides which letter of the message it shows.
const GRID_W = 60; // letters across — fewer = bigger letters, less image detail
const GRID_H = 45; // letters down (4:3)
const MIRROR_W = 4.8; // world units
const MIRROR_H = MIRROR_W * (GRID_H / GRID_W);
const CELL = MIRROR_W / GRID_W;
const RELEASE_POINTS = 360;
const MAX_CLUSTERS = 900;
const CLUSTER_SCALE = 0.42; // half-width of a portrait inside the galaxy
const GALAXY_RADIUS = 12;
const GALAXY_POS = new THREE.Vector3(0, -1.2, -17);
const MIRROR_CAM = new THREE.Vector3(0, 0, 6);
const EXPLORE_CAM = new THREE.Vector3(0, 9, -3);
const HOVER_RADIUS_PX = 36;

// ---------- shaders ----------
// Soft glowing disc, for the galaxy dust and background stars.
const softPointFrag = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.0, d);
    a *= a;
    if (a * vAlpha < 0.002) discard;
    gl_FragColor = vec4(vColor * a * vAlpha, 1.0);
  }
`;

// A letter from the atlas, rotated in the screen plane and squashed
// horizontally to fake a flip around its vertical axis.
const letterFrag = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform float uCols;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vGlyph;
  varying vec2 vSpin; // x = in-plane rotation, y = flip angle
  void main() {
    vec2 p = gl_PointCoord - 0.5;
    float c = cos(vSpin.x);
    float s = sin(vSpin.x);
    p = mat2(c, -s, s, c) * p;
    p.x /= max(abs(cos(vSpin.y)), 0.06);
    if (abs(p.x) > 0.5 || abs(p.y) > 0.5) discard;
    float g = floor(vGlyph + 0.5);
    vec2 cell = vec2(mod(g, uCols), floor(g / uCols));
    float a = texture2D(uAtlas, (cell + p + 0.5) / uCols).a;
    if (a * vAlpha < 0.01) discard;
    gl_FragColor = vec4(vColor * a * vAlpha, 1.0);
  }
`;

const mirrorVert = /* glsl */ `
  attribute float aLum;
  attribute float aMotion;
  attribute float aGlyph;
  attribute vec2 aSpin;
  attribute vec3 aColor;
  uniform float uScale;
  uniform float uOpacity;
  uniform float uCell;
  uniform float uTime;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vGlyph;
  varying vec2 vSpin;
  void main() {
    vec3 p = position;
    // a slow wave rippling through the letters, even when you're still
    float wave = sin(uTime * 0.9 + p.x * 1.4 + p.y * 0.6);
    p.z += wave * 0.05;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float size = uCell * (0.75 + aLum * 0.65) * (1.0 + aMotion * 0.5);
    gl_PointSize = size * uScale / -mv.z;
    vColor = aColor * (1.0 + aMotion * 1.5);
    vAlpha = smoothstep(0.06, 0.4, aLum) * uOpacity;
    vGlyph = aGlyph;
    vSpin = aSpin + vec2(0.0, wave * 0.25);
  }
`;

const dustVert = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aPhase;
  uniform float uScale;
  uniform float uTime;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float tw = 0.75 + 0.25 * sin(uTime * 1.3 + aPhase);
    gl_PointSize = aSize * tw * uScale / -mv.z;
    vColor = aColor;
    vAlpha = 1.0;
  }
`;

// Clusters are billboards: each letter = cluster center + a camera-facing
// offset, so every portrait in the galaxy always faces you.
const clusterVert = /* glsl */ `
  attribute vec3 aOffset;   // x, y in portrait space, z = brightness
  attribute vec3 aColor;
  attribute float aBirth;
  attribute float aPhase;
  attribute float aGlyph;
  uniform float uScale;
  uniform float uTime;
  uniform float uClusterScale;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vGlyph;
  varying vec2 vSpin;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float age = max(uTime - aBirth, 0.0);
    float flash = exp(-age * 0.7);
    float breathe = 1.0 + 0.04 * sin(uTime * 0.8 + aPhase);
    mv.xy += aOffset.xy * uClusterScale * breathe;
    gl_Position = projectionMatrix * mv;
    float tw = 0.85 + 0.15 * sin(uTime * 2.1 + aPhase * 7.0);
    float size = (0.035 + aOffset.z * 0.04) * tw * (1.0 + flash * 1.5);
    gl_PointSize = size * uScale / -mv.z;
    vColor = aColor * (1.0 + flash * 4.0);
    vAlpha = 1.0;
    vGlyph = aGlyph;
    vSpin = vec2(0.0, 0.25 * sin(uTime * 0.7 + aPhase + aOffset.x * 3.0));
  }
`;

const flightVert = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aGlyph;
  attribute float aSpinSpeed;
  uniform float uScale;
  uniform float uTime;
  uniform float uSpinAmount;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vGlyph;
  varying vec2 vSpin;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uScale / -mv.z;
    vColor = aColor;
    vAlpha = 1.0;
    vGlyph = aGlyph;
    vSpin = vec2(uTime * aSpinSpeed, uTime * aSpinSpeed * 1.7) * uSpinAmount;
  }
`;

// ---------- helpers ----------
function hashString(s: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967295;
}

function randn(): number {
  return Math.sqrt(-2 * Math.log(Math.random() + 1e-9)) * Math.cos(2 * Math.PI * Math.random());
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function additive(vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
}

/** Where a contribution lives in the galaxy — stable for everyone, derived from its id. */
function clusterCenter(id: string): THREE.Vector3 {
  const arm = Math.floor(hashString(id, 1) * 3);
  const r = 1.8 + Math.pow(hashString(id, 2), 0.8) * (GALAXY_RADIUS - 2.8);
  const angle = (arm * Math.PI * 2) / 3 + r * 0.45 + (hashString(id, 3) - 0.5) * 0.6;
  const y = (hashString(id, 4) - 0.5) * 0.5;
  return new THREE.Vector3(Math.cos(angle) * r, y, Math.sin(angle) * r);
}

/** Grid cell a stored, quantized (x, y) came from. */
function cellOf(qx: number, qy: number): number {
  const i = Math.round((qx / 255) * (GRID_W - 1));
  const j = Math.round((qy / 255) * (GRID_H - 1));
  return j * GRID_W + i;
}

type Flight = {
  contribution: Contribution;
  start: Float32Array;
  ctrl: Float32Array;
  delay: Float32Array;
  points: THREE.Points;
  center: THREE.Vector3; // local galaxy coords
  offsets: Float32Array; // portrait offsets, xy per point
  t0: number;
  resolve: () => void;
};

export type CameraState = "off" | "starting" | "live" | "denied";
export type Hover = { message: string | null; x: number; y: number } | null;

export class GalaxyEngine {
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private lastFrame = performance.now();
  private raf = 0;
  private resizeObserver: ResizeObserver;
  private uScale = { value: 1 };
  private uTime = { value: 0 };
  private atlas = new GlyphAtlas();
  private letterUniforms = {
    uAtlas: { value: this.atlas.texture },
    uCols: { value: GlyphAtlas.COLS },
  };

  // mirror
  private mirror: THREE.Points;
  private mirrorMat: THREE.ShaderMaterial;
  private base: Float32Array;
  private lum: Float32Array;
  private prevLum: Float32Array;
  private off: Float32Array;
  private vel: Float32Array;
  private chars: string[] = tileChars(null);
  private message = "";
  private video: HTMLVideoElement | null = null;
  private stream: MediaStream | null = null;
  private sampler: CanvasRenderingContext2D;
  private frame: Uint8ClampedArray | null = null;
  private mirrorFade = 0; // 0..1, follows camera + mode
  private releaseDim = 1;

  // galaxy
  private galaxy = new THREE.Group(); // tilted
  private spinner = new THREE.Group(); // rotates
  private clusterGeo: THREE.BufferGeometry;
  private clusterCount = 0;
  private pointCursor = 0;
  private known = new Set<string>();
  private clusters: { center: THREE.Vector3; message: string | null }[] = [];
  private flights: Flight[] = [];

  // camera + pointer
  private mode: "mirror" | "explore" = "mirror";
  private camTween: {
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
    t: number;
  } | null = null;
  private lookTarget = new THREE.Vector3();
  private pointer = new THREE.Vector2();
  private pointerPx = { x: -1, y: -1 };
  private hoverKey = -1;

  onCountChange?: (n: number) => void;
  onHover?: (h: Hover) => void;

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x020107);
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(60, 1, 0.05, 300);
    this.camera.position.copy(MIRROR_CAM);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.enabled = false;
    this.controls.minDistance = 1.5;
    this.controls.maxDistance = 45;

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.55, 0.4, 0.3);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    // --- mirror: one letter per grid cell ---
    const n = GRID_W * GRID_H;
    this.base = new Float32Array(n * 3);
    this.lum = new Float32Array(n);
    this.prevLum = new Float32Array(n);
    this.off = new Float32Array(n * 3);
    this.vel = new Float32Array(n * 3);
    for (let j = 0; j < GRID_H; j++) {
      for (let i = 0; i < GRID_W; i++) {
        const k = j * GRID_W + i;
        this.base[k * 3] = (i / (GRID_W - 1) - 0.5) * MIRROR_W;
        this.base[k * 3 + 1] = (0.5 - j / (GRID_H - 1)) * MIRROR_H;
      }
    }
    const mg = new THREE.BufferGeometry();
    const dyn = (arr: Float32Array, size: number) =>
      new THREE.BufferAttribute(arr, size).setUsage(THREE.DynamicDrawUsage);
    mg.setAttribute("position", dyn(this.base.slice(), 3));
    mg.setAttribute("aLum", dyn(new Float32Array(n), 1));
    mg.setAttribute("aMotion", dyn(new Float32Array(n), 1));
    mg.setAttribute("aColor", dyn(new Float32Array(n * 3), 3));
    mg.setAttribute("aSpin", dyn(new Float32Array(n * 2), 2));
    mg.setAttribute("aGlyph", new THREE.BufferAttribute(new Float32Array(n), 1));
    this.mirrorMat = additive(mirrorVert, letterFrag, {
      ...this.letterUniforms,
      uScale: this.uScale,
      uTime: this.uTime,
      uOpacity: { value: 0 },
      uCell: { value: CELL },
    });
    this.mirror = new THREE.Points(mg, this.mirrorMat);
    this.mirror.frustumCulled = false;
    this.scene.add(this.mirror);
    this.applyGlyphs();

    const canvas = document.createElement("canvas");
    canvas.width = GRID_W;
    canvas.height = GRID_H;
    this.sampler = canvas.getContext("2d", { willReadFrequently: true })!;

    // --- galaxy ---
    this.galaxy.position.copy(GALAXY_POS);
    this.galaxy.rotation.x = 0.42;
    this.galaxy.rotation.z = -0.12;
    this.galaxy.add(this.spinner);
    this.scene.add(this.galaxy);
    this.spinner.add(this.buildDust());
    this.scene.add(this.buildBackgroundStars());

    const cap = MAX_CLUSTERS * RELEASE_POINTS;
    this.clusterGeo = new THREE.BufferGeometry();
    this.clusterGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(cap * 3), 3));
    this.clusterGeo.setAttribute("aOffset", new THREE.BufferAttribute(new Float32Array(cap * 3), 3));
    this.clusterGeo.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(cap * 3), 3));
    this.clusterGeo.setAttribute("aBirth", new THREE.BufferAttribute(new Float32Array(cap), 1));
    this.clusterGeo.setAttribute("aPhase", new THREE.BufferAttribute(new Float32Array(cap), 1));
    this.clusterGeo.setAttribute("aGlyph", new THREE.BufferAttribute(new Float32Array(cap), 1));
    this.clusterGeo.setDrawRange(0, 0);
    const clusters = new THREE.Points(
      this.clusterGeo,
      additive(clusterVert, letterFrag, {
        ...this.letterUniforms,
        uScale: this.uScale,
        uTime: this.uTime,
        uClusterScale: { value: CLUSTER_SCALE },
      }),
    );
    clusters.frustumCulled = false;
    this.spinner.add(clusters);

    // --- events ---
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    window.addEventListener("pointermove", this.onPointerMove);

    this.loop();
  }

  // ================= public API =================

  get count() {
    return this.clusterCount;
  }

  has(id: string) {
    return this.known.has(id);
  }

  /** The visitor's own words. Empty → the default phrase. Updates the mirror live. */
  setText(raw: string) {
    this.message = cleanMessage(raw);
    this.chars = tileChars(this.message);
    this.applyGlyphs();
  }

  async startCamera(): Promise<CameraState> {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: false,
      });
    } catch {
      return "denied";
    }
    const video = document.createElement("video");
    video.playsInline = true;
    video.muted = true;
    video.srcObject = this.stream;
    await video.play();
    this.video = video;
    this.streamIn();
    return "live";
  }

  /** Add clusters that already exist (initial load or someone else's). */
  addContribution(c: Contribution, flash: boolean) {
    if (this.known.has(c.id)) return;
    this.known.add(c.id);
    this.writeCluster(c, clusterCenter(c.id), flash ? this.uTime.value : -100);
  }

  setMode(mode: "mirror" | "explore") {
    if (mode === this.mode) return;
    this.mode = mode;
    this.controls.enabled = false;
    this.setHover(-1);
    this.camTween = {
      fromPos: this.camera.position.clone(),
      toPos: mode === "explore" ? EXPLORE_CAM.clone() : MIRROR_CAM.clone(),
      fromTarget: this.lookTarget.clone(),
      toTarget: mode === "explore" ? GALAXY_POS.clone() : new THREE.Vector3(),
      t: 0,
    };
  }

  /**
   * Sample the current frame, fly those letters into the galaxy, and resolve
   * once they've landed. Returns null if there's nothing to sample.
   */
  release(): { contribution: Contribution; landed: Promise<void> } | null {
    if (!this.frame || this.flights.length > 0) return null;
    const sample = this.sampleSilhouette();
    if (!sample) return null;

    const contribution: Contribution = {
      id: crypto.randomUUID(),
      hue: Math.random(),
      points: sample.quantized,
      message: this.message || null,
    };
    this.known.add(contribution.id);

    const count = sample.indices.length;
    const start = new Float32Array(count * 3);
    const ctrl = new Float32Array(count * 3);
    const delay = new Float32Array(count);
    const offsets = new Float32Array(count * 2);
    const sizes = new Float32Array(count);
    const glyphs = new Float32Array(count);
    const spinSpeed = new Float32Array(count);
    const pos = this.mirror.geometry.getAttribute("position") as THREE.BufferAttribute;
    const mirrorGlyphs = this.mirror.geometry.getAttribute("aGlyph") as THREE.BufferAttribute;
    const colors = this.clusterColors(contribution);

    for (let p = 0; p < count; p++) {
      const k = sample.indices[p];
      start[p * 3] = pos.getX(k);
      start[p * 3 + 1] = pos.getY(k);
      start[p * 3 + 2] = pos.getZ(k);
      // swirl the path up and around before diving into the galaxy
      const a = Math.random() * Math.PI * 2;
      ctrl[p * 3] = start[p * 3] * 1.6 + Math.cos(a) * 2.2;
      ctrl[p * 3 + 1] = 2.8 + Math.random() * 2.5;
      ctrl[p * 3 + 2] = -4 + Math.sin(a) * 2.5;
      // peel off from the top of the head downwards
      delay[p] = (1 - (start[p * 3 + 1] / MIRROR_H + 0.5)) * 0.9 + Math.random() * 0.35;
      offsets[p * 2] = sample.offsets[p * 2];
      offsets[p * 2 + 1] = sample.offsets[p * 2 + 1];
      sizes[p] = CELL * (1.2 + Math.random() * 0.8);
      glyphs[p] = mirrorGlyphs.getX(k);
      spinSpeed[p] = (Math.random() - 0.5) * 8;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(start.slice(), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geo.setAttribute("aGlyph", new THREE.BufferAttribute(glyphs, 1));
    geo.setAttribute("aSpinSpeed", new THREE.BufferAttribute(spinSpeed, 1));
    const points = new THREE.Points(
      geo,
      additive(flightVert, letterFrag, {
        ...this.letterUniforms,
        uScale: this.uScale,
        uTime: this.uTime,
        uSpinAmount: { value: 1 },
      }),
    );
    points.frustumCulled = false;
    this.scene.add(points);

    let resolve!: () => void;
    const landed = new Promise<void>((r) => (resolve = r));
    this.flights.push({
      contribution,
      start,
      ctrl,
      delay,
      points,
      center: clusterCenter(contribution.id),
      offsets,
      t0: this.uTime.value,
      resolve,
    });
    return { contribution, landed };
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    window.removeEventListener("pointermove", this.onPointerMove);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.controls.dispose();
    this.scene.traverse((o) => {
      if (o instanceof THREE.Points) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    this.atlas.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ================= building =================

  private applyGlyphs() {
    const attr = this.mirror.geometry.getAttribute("aGlyph") as THREE.BufferAttribute;
    const g = attr.array as Float32Array;
    const len = this.chars.length;
    for (let k = 0; k < g.length; k++) g[k] = this.atlas.get(this.chars[k % len]);
    attr.needsUpdate = true;
  }

  /** Scatter every letter off to the side so they stream in and settle. */
  private streamIn() {
    for (let k = 0; k < GRID_W * GRID_H; k++) {
      const k3 = k * 3;
      this.off[k3] = 5 + Math.random() * 6;
      this.off[k3 + 1] = (Math.random() - 0.5) * 3;
      this.off[k3 + 2] = -2 - Math.random() * 4;
      this.vel[k3] = this.vel[k3 + 1] = this.vel[k3 + 2] = 0;
    }
  }

  private buildDust(): THREE.Points {
    const n = 26000;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const size = new Float32Array(n);
    const phase = new Float32Array(n);
    const inner = new THREE.Color("#ffcf9a");
    const mid = new THREE.Color("#ff6fb5");
    const outer = new THREE.Color("#5b7bff");
    const c = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const arm = i % 3;
      const r = Math.pow(Math.random(), 1.7) * GALAXY_RADIUS + 0.15;
      const spread = 0.25 + r * 0.06;
      const angle = (arm * Math.PI * 2) / 3 + r * 0.45 + randn() * (0.35 / (1 + r * 0.25));
      pos[i * 3] = Math.cos(angle) * r + randn() * spread;
      pos[i * 3 + 1] = randn() * 0.22 * Math.exp(-r * 0.12);
      pos[i * 3 + 2] = Math.sin(angle) * r + randn() * spread;
      const t = r / GALAXY_RADIUS;
      if (t < 0.35) c.copy(inner).lerp(mid, t / 0.35);
      else c.copy(mid).lerp(outer, Math.min((t - 0.35) / 0.5, 1));
      // keep the dense core from blowing out under bloom
      const dim = (0.14 + Math.random() * 0.22) * (0.35 + 0.65 * Math.min(1, t * 5));
      col[i * 3] = c.r * dim;
      col[i * 3 + 1] = c.g * dim;
      col[i * 3 + 2] = c.b * dim;
      size[i] = 0.04 + Math.random() * 0.09;
      phase[i] = Math.random() * 100;
    }
    return this.dustPoints(pos, col, size, phase);
  }

  private buildBackgroundStars(): THREE.Points {
    const n = 3500;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const size = new Float32Array(n);
    const phase = new Float32Array(n);
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      v.set(randn(), randn(), randn()).normalize().multiplyScalar(80 + Math.random() * 60);
      pos.set([v.x, v.y, v.z], i * 3);
      const b = 0.15 + Math.random() * 0.35;
      col.set([b * 0.85, b * 0.9, b], i * 3);
      size[i] = 0.25 + Math.random() * 0.4;
      phase[i] = Math.random() * 100;
    }
    return this.dustPoints(pos, col, size, phase);
  }

  private dustPoints(pos: Float32Array, col: Float32Array, size: Float32Array, phase: Float32Array) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    g.setAttribute("aPhase", new THREE.BufferAttribute(phase, 1));
    const p = new THREE.Points(g, additive(dustVert, softPointFrag, { uScale: this.uScale, uTime: this.uTime }));
    p.frustumCulled = false;
    return p;
  }

  private clusterColors(c: Contribution): Float32Array {
    const count = c.points.length / 3;
    const out = new Float32Array(count * 3);
    const col = new THREE.Color();
    for (let p = 0; p < count; p++) {
      const b = c.points[p * 3 + 2] / 255;
      const hue = (c.hue + (Math.random() - 0.5) * 0.08 + 1) % 1;
      col.setHSL(hue, 0.75, 0.5 + b * 0.25);
      const k = 0.45 + b * 0.8;
      out[p * 3] = col.r * k;
      out[p * 3 + 1] = col.g * k;
      out[p * 3 + 2] = col.b * k;
    }
    return out;
  }

  private writeCluster(c: Contribution, center: THREE.Vector3, birth: number) {
    const count = Math.min(c.points.length / 3, RELEASE_POINTS);
    if (this.clusterCount >= MAX_CLUSTERS) return; // TODO: recycle oldest
    const geo = this.clusterGeo;
    const pos = geo.getAttribute("position") as THREE.BufferAttribute;
    const off = geo.getAttribute("aOffset") as THREE.BufferAttribute;
    const col = geo.getAttribute("aColor") as THREE.BufferAttribute;
    const bir = geo.getAttribute("aBirth") as THREE.BufferAttribute;
    const pha = geo.getAttribute("aPhase") as THREE.BufferAttribute;
    const gly = geo.getAttribute("aGlyph") as THREE.BufferAttribute;
    const colors = this.clusterColors(c);
    const chars = tileChars(c.message);
    const startIdx = this.pointCursor;
    const phase = Math.random() * 100;
    for (let p = 0; p < count; p++) {
      const i = startIdx + p;
      const qx = c.points[p * 3];
      const qy = c.points[p * 3 + 1];
      pos.setXYZ(i, center.x, center.y, center.z);
      off.setXYZ(
        i,
        (qx / 255) * 2 - 1,
        -((qy / 255) * 2 - 1) * (GRID_H / GRID_W),
        c.points[p * 3 + 2] / 255,
      );
      col.setXYZ(i, colors[p * 3], colors[p * 3 + 1], colors[p * 3 + 2]);
      bir.setX(i, birth);
      pha.setX(i, phase);
      // same letter that sat at this spot in the person's mirror
      gly.setX(i, this.atlas.get(chars[cellOf(qx, qy) % chars.length]));
    }
    for (const a of [pos, off, col, bir, pha, gly]) {
      a.addUpdateRange(startIdx * a.itemSize, count * a.itemSize);
      a.needsUpdate = true;
    }
    this.pointCursor += count;
    this.clusterCount++;
    this.clusters.push({ center, message: c.message ?? null });
    geo.setDrawRange(0, this.pointCursor);
    this.onCountChange?.(this.clusterCount);
  }

  // ================= camera sampling =================

  private readFrame() {
    const v = this.video;
    if (!v || v.readyState < 2) return;
    // center-crop to 4:3 and mirror horizontally
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const target = GRID_W / GRID_H;
    let sw = vw;
    let sh = vh;
    if (vw / vh > target) sw = vh * target;
    else sh = vw / target;
    const ctx = this.sampler;
    ctx.save();
    ctx.translate(GRID_W, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, GRID_W, GRID_H);
    ctx.restore();
    this.frame = ctx.getImageData(0, 0, GRID_W, GRID_H).data;
  }

  /** Pick distinct cells weighted toward bright, detailed areas — roughly "you". */
  private sampleSilhouette() {
    const n = GRID_W * GRID_H;
    const cdf = new Float32Array(n);
    let total = 0;
    for (let k = 0; k < n; k++) {
      const l = this.lum[k];
      const w = l > 0.1 ? Math.pow(l, 2.2) + this.edgeAt(k) * 1.5 : 0;
      total += w;
      cdf[k] = total;
    }
    if (total <= 0) return null;

    const picked = new Set<number>();
    for (let tries = 0; picked.size < RELEASE_POINTS && tries < RELEASE_POINTS * 4; tries++) {
      const r = Math.random() * total;
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cdf[mid] < r) lo = mid + 1;
        else hi = mid;
      }
      picked.add(lo);
    }

    const indices = [...picked];
    const offsets: number[] = [];
    const quantized: number[] = [];
    for (const k of indices) {
      const qx = Math.round(((k % GRID_W) / (GRID_W - 1)) * 255);
      const qy = Math.round((((k / GRID_W) | 0) / (GRID_H - 1)) * 255);
      const qb = Math.round(Math.min(1, this.lum[k] * 1.2) * 255);
      offsets.push((qx / 255) * 2 - 1, -((qy / 255) * 2 - 1) * (GRID_H / GRID_W));
      quantized.push(qx, qy, qb);
    }
    return { indices, offsets, quantized };
  }

  private edgeAt(k: number) {
    const i = k % GRID_W;
    const j = (k / GRID_W) | 0;
    if (i === 0 || i === GRID_W - 1 || j === 0 || j === GRID_H - 1) return 0;
    return (
      Math.abs(this.lum[k + 1] - this.lum[k - 1]) +
      Math.abs(this.lum[k + GRID_W] - this.lum[k - GRID_W])
    );
  }

  // ================= per-frame =================

  private updateMirror(dt: number, time: number) {
    const live = this.video !== null && this.mode === "mirror";
    this.mirrorFade += ((live ? 1 : 0) - this.mirrorFade) * Math.min(1, dt * 2.5);
    // hide the mirror while letters are flying so the flight stands out;
    // fade out quickly on release, fade back in gently once they've landed
    const flying = this.flights.length > 0;
    const dimRate = flying ? 6 : 1.2;
    this.releaseDim += ((flying ? 0 : 1) - this.releaseDim) * Math.min(1, dt * dimRate);
    this.mirrorMat.uniforms.uOpacity.value = this.mirrorFade * this.releaseDim;
    this.mirror.visible = this.mirrorFade > 0.01;
    if (!this.video || this.mirrorFade < 0.01) return;

    this.readFrame();
    const f = this.frame;
    if (!f) return;

    const geo = this.mirror.geometry;
    const pos = geo.getAttribute("position") as THREE.BufferAttribute;
    const lumA = geo.getAttribute("aLum") as THREE.BufferAttribute;
    const motA = geo.getAttribute("aMotion") as THREE.BufferAttribute;
    const colA = geo.getAttribute("aColor") as THREE.BufferAttribute;
    const spinA = geo.getAttribute("aSpin") as THREE.BufferAttribute;
    const P = pos.array as Float32Array;
    const L = lumA.array as Float32Array;
    const M = motA.array as Float32Array;
    const C = colA.array as Float32Array;
    const S = spinA.array as Float32Array;

    const step = Math.min(dt * 60, 3);
    const spring = 0.035 * step;
    const damp = Math.pow(0.9, step);
    const tint = new THREE.Color();
    const n = GRID_W * GRID_H;

    for (let k = 0; k < n; k++) {
      const r = f[k * 4] / 255;
      const g = f[k * 4 + 1] / 255;
      const b = f[k * 4 + 2] / 255;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      this.prevLum[k] = this.lum[k];
      this.lum[k] += (l - this.lum[k]) * 0.6;

      // motion → knock letters out toward you, tumbling
      const m = Math.abs(l - this.prevLum[k]) - 0.07;
      const k3 = k * 3;
      if (m > 0) {
        const kick = Math.min(m * 4, 1);
        this.vel[k3] += (Math.random() - 0.5) * kick * 0.12;
        this.vel[k3 + 1] += (Math.random() - 0.3) * kick * 0.12;
        this.vel[k3 + 2] += kick * 0.16;
      }
      for (let a = 0; a < 3; a++) {
        this.vel[k3 + a] = (this.vel[k3 + a] - this.off[k3 + a] * spring) * damp;
        this.off[k3 + a] += this.vel[k3 + a] * step;
      }
      const ox = this.off[k3];
      const oy = this.off[k3 + 1];
      const oz = this.off[k3 + 2];

      P[k3] = this.base[k3] + ox;
      P[k3 + 1] = this.base[k3 + 1] + oy;
      P[k3 + 2] = (this.lum[k] - 0.4) * 0.5 + oz;
      L[k] = this.lum[k];
      M[k] = Math.min(1, Math.hypot(ox, oy, oz) * 3);
      // displaced letters spin and flip; settled ones sit upright
      S[k * 2] = ox * 2.5 - oy * 1.5;
      S[k * 2 + 1] = oz * 3 + ox * 0.8;

      // real pixel color blended with a slowly drifting neon gradient,
      // with edges (eyes, mouth, outline) glowing brighter than flat areas
      const glow = 0.4 + Math.min(this.edgeAt(k) * 4, 0.9);
      tint.setHSL((0.55 + ((k % GRID_W) / GRID_W) * 0.35 + time * 0.02) % 1, 0.9, 0.6);
      const lk = this.lum[k];
      C[k3] = (r * 0.55 + tint.r * lk * 0.7) * glow;
      C[k3 + 1] = (g * 0.55 + tint.g * lk * 0.7) * glow;
      C[k3 + 2] = (b * 0.55 + tint.b * lk * 0.7) * glow;
    }
    pos.needsUpdate = true;
    lumA.needsUpdate = true;
    motA.needsUpdate = true;
    colA.needsUpdate = true;
    spinA.needsUpdate = true;
  }

  private updateFlights(time: number) {
    if (this.flights.length === 0) return;
    const DURATION = 3.2;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    const end = new THREE.Vector3();

    for (let fi = this.flights.length - 1; fi >= 0; fi--) {
      const fl = this.flights[fi];
      const elapsed = time - fl.t0;
      const centerWorld = this.spinner.localToWorld(fl.center.clone());
      const pos = fl.points.geometry.getAttribute("position") as THREE.BufferAttribute;
      const P = pos.array as Float32Array;
      const count = fl.delay.length;
      let done = true;
      for (let p = 0; p < count; p++) {
        const t = Math.min(Math.max((elapsed - fl.delay[p]) / DURATION, 0), 1);
        if (t < 1) done = false;
        const e = easeInOut(t);
        end
          .copy(centerWorld)
          .addScaledVector(right, fl.offsets[p * 2] * CLUSTER_SCALE)
          .addScaledVector(up, fl.offsets[p * 2 + 1] * CLUSTER_SCALE);
        const u = 1 - e;
        for (let a = 0; a < 3; a++) {
          const s = fl.start[p * 3 + a];
          const c = fl.ctrl[p * 3 + a];
          const ea = a === 0 ? end.x : a === 1 ? end.y : end.z;
          P[p * 3 + a] = u * u * s + 2 * u * e * c + e * e * ea;
        }
      }
      pos.needsUpdate = true;
      // letters stop spinning as they arrive
      const mat = fl.points.material as THREE.ShaderMaterial;
      mat.uniforms.uSpinAmount.value = Math.max(0, 1 - Math.max(0, elapsed - 1.2) / (DURATION - 0.4));

      if (done) {
        this.writeCluster(fl.contribution, fl.center, time);
        this.scene.remove(fl.points);
        fl.points.geometry.dispose();
        mat.dispose();
        this.flights.splice(fi, 1);
        fl.resolve();
      }
    }
  }

  /** In explore mode, find the cluster under the pointer (screen-space). */
  private updateHover() {
    if (this.mode !== "explore" || this.camTween || this.pointerPx.x < 0) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector3();
    let best = -1;
    let bestD = HOVER_RADIUS_PX * HOVER_RADIUS_PX;
    for (let i = 0; i < this.clusters.length; i++) {
      v.copy(this.clusters[i].center);
      this.spinner.localToWorld(v);
      v.project(this.camera);
      if (v.z > 1) continue; // behind the camera
      const sx = rect.left + ((v.x + 1) / 2) * rect.width;
      const sy = rect.top + ((1 - v.y) / 2) * rect.height;
      const d = (sx - this.pointerPx.x) ** 2 + (sy - this.pointerPx.y) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    this.setHover(best);
  }

  private setHover(i: number) {
    if (i === this.hoverKey && i < 0) return;
    this.hoverKey = i;
    if (i < 0) {
      this.onHover?.(null);
      return;
    }
    this.onHover?.({ message: this.clusters[i].message, x: this.pointerPx.x, y: this.pointerPx.y });
  }

  private updateCamera(dt: number) {
    if (this.camTween) {
      const tw = this.camTween;
      tw.t = Math.min(1, tw.t + dt / 1.8);
      const e = easeInOut(tw.t);
      this.camera.position.lerpVectors(tw.fromPos, tw.toPos, e);
      this.lookTarget.lerpVectors(tw.fromTarget, tw.toTarget, e);
      this.camera.lookAt(this.lookTarget);
      if (tw.t >= 1) {
        this.camTween = null;
        if (this.mode === "explore") {
          this.controls.target.copy(this.lookTarget);
          this.controls.enabled = true;
          this.controls.update();
        }
      }
      return;
    }
    if (this.mode === "explore") {
      this.controls.update();
      this.lookTarget.copy(this.controls.target);
      return;
    }
    // gentle parallax in mirror mode
    const tx = MIRROR_CAM.x + this.pointer.x * 0.5;
    const ty = MIRROR_CAM.y + this.pointer.y * 0.35;
    this.camera.position.x += (tx - this.camera.position.x) * Math.min(1, dt * 2);
    this.camera.position.y += (ty - this.camera.position.y) * Math.min(1, dt * 2);
    this.camera.lookAt(this.lookTarget);
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min((now - this.lastFrame) / 1000, 0.05);
    this.lastFrame = now;
    const time = (this.uTime.value += dt);
    this.spinner.rotation.y += dt * 0.025;
    this.updateCamera(dt);
    this.camera.updateMatrixWorld();
    this.updateMirror(dt, time);
    this.updateFlights(time);
    this.updateHover();
    this.composer.render();
  };

  private onPointerMove = (e: PointerEvent) => {
    this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, -((e.clientY / window.innerHeight) * 2 - 1));
    this.pointerPx = { x: e.clientX, y: e.clientY };
  };

  private resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloom.setSize(w, h);
    // pixels per world unit at distance 1 — makes point sizes perspective-correct
    const pr = this.renderer.getPixelRatio();
    this.uScale.value = (h * pr) / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
  }
}
