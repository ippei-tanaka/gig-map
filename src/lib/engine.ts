import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import type { Contribution } from "./contributions";

// ---------- tunables ----------
const GRID_W = 192; // mirror particles across
const GRID_H = 144; // mirror particles down (4:3)
const MIRROR_W = 4.8; // world units
const MIRROR_H = MIRROR_W * (GRID_H / GRID_W);
const RELEASE_POINTS = 480;
const MAX_CLUSTERS = 900;
const CLUSTER_SCALE = 0.42; // half-width of a portrait inside the galaxy
const GALAXY_RADIUS = 12;
const GALAXY_POS = new THREE.Vector3(0, -1.2, -17);
const MIRROR_CAM = new THREE.Vector3(0, 0, 6);
const EXPLORE_CAM = new THREE.Vector3(0, 9, -3);

// ---------- shaders ----------
// All point sprites share one fragment shader: a soft glowing disc, additive.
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

const mirrorVert = /* glsl */ `
  attribute float aLum;
  attribute float aMotion;
  attribute vec3 aColor;
  uniform float uScale;
  uniform float uOpacity;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float size = 0.022 + aLum * 0.04 + aMotion * 0.05;
    gl_PointSize = size * uScale / -mv.z;
    vColor = aColor * (1.0 + aMotion * 2.5);
    vAlpha = smoothstep(0.07, 0.45, aLum) * uOpacity;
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

// Clusters are billboards: each point = cluster center + a camera-facing
// offset, so every portrait in the galaxy always faces you.
const clusterVert = /* glsl */ `
  attribute vec3 aOffset;   // x, y in portrait space, z = brightness
  attribute vec3 aColor;
  attribute float aBirth;
  attribute float aPhase;
  uniform float uScale;
  uniform float uTime;
  uniform float uClusterScale;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float age = max(uTime - aBirth, 0.0);
    float flash = exp(-age * 0.7);
    float breathe = 1.0 + 0.04 * sin(uTime * 0.8 + aPhase);
    mv.xy += aOffset.xy * uClusterScale * breathe;
    gl_Position = projectionMatrix * mv;
    float tw = 0.8 + 0.2 * sin(uTime * 2.1 + aPhase * 7.0);
    float size = (0.03 + aOffset.z * 0.05) * tw * (1.0 + flash * 2.5);
    gl_PointSize = size * uScale / -mv.z;
    vColor = aColor * (1.0 + flash * 4.0);
    vAlpha = 1.0;
  }
`;

const flightVert = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  uniform float uScale;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = aSize * uScale / -mv.z;
    vColor = aColor;
    vAlpha = 1.0;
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

function pointsMaterial(vertexShader: string, uniforms: Record<string, THREE.IUniform>) {
  return new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader: softPointFrag,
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

  // mirror
  private mirror: THREE.Points;
  private mirrorMat: THREE.ShaderMaterial;
  private base: Float32Array;
  private lum: Float32Array;
  private prevLum: Float32Array;
  private off: Float32Array;
  private vel: Float32Array;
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
  private flights: Flight[] = [];

  // camera motion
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

  onCountChange?: (n: number) => void;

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
    this.controls.minDistance = 2;
    this.controls.maxDistance = 45;
    this.controls.target.set(0, 0, 0);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.7, 0.45, 0.22);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    // --- mirror ---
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
    mg.setAttribute("position", new THREE.BufferAttribute(this.base.slice(), 3).setUsage(THREE.DynamicDrawUsage));
    mg.setAttribute("aLum", new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    mg.setAttribute("aMotion", new THREE.BufferAttribute(new Float32Array(n), 1).setUsage(THREE.DynamicDrawUsage));
    mg.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.mirrorMat = pointsMaterial(mirrorVert, { uScale: this.uScale, uOpacity: { value: 0 } });
    this.mirror = new THREE.Points(mg, this.mirrorMat);
    this.mirror.frustumCulled = false;
    this.scene.add(this.mirror);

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
    this.clusterGeo.setDrawRange(0, 0);
    const clusters = new THREE.Points(
      this.clusterGeo,
      pointsMaterial(clusterVert, {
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
    const galaxyWorld = GALAXY_POS.clone();
    this.controls.enabled = false;
    this.camTween = {
      fromPos: this.camera.position.clone(),
      toPos: mode === "explore" ? EXPLORE_CAM.clone() : MIRROR_CAM.clone(),
      fromTarget: this.lookTarget.clone(),
      toTarget: mode === "explore" ? galaxyWorld : new THREE.Vector3(),
      t: 0,
    };
  }

  /**
   * Sample the current frame into a silhouette, fly it into the galaxy, and
   * resolve once it has landed. Returns null if there's nothing to sample.
   */
  release(): { contribution: Contribution; landed: Promise<void> } | null {
    if (!this.frame || this.flights.length > 0) return null;
    const sample = this.sampleSilhouette();
    if (!sample) return null;

    const contribution: Contribution = {
      id: crypto.randomUUID(),
      hue: Math.random(),
      points: sample.quantized,
    };
    this.known.add(contribution.id);

    const count = sample.indices.length;
    const start = new Float32Array(count * 3);
    const ctrl = new Float32Array(count * 3);
    const delay = new Float32Array(count);
    const offsets = new Float32Array(count * 2);
    const pos = this.mirror.geometry.getAttribute("position") as THREE.BufferAttribute;
    const colors = this.clusterColors(contribution);
    const sizes = new Float32Array(count);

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
      // dissolve from the top of the head downwards
      delay[p] = (1 - (start[p * 3 + 1] / MIRROR_H + 0.5)) * 0.9 + Math.random() * 0.35;
      offsets[p * 2] = sample.offsets[p * 2];
      offsets[p * 2 + 1] = sample.offsets[p * 2 + 1];
      sizes[p] = 0.06 + Math.random() * 0.05;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(start.slice(), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geo.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    const points = new THREE.Points(geo, pointsMaterial(flightVert, { uScale: this.uScale }));
    points.frustumCulled = false;
    this.scene.add(points);

    this.releaseDim = 0;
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
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ================= building =================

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
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    g.setAttribute("aPhase", new THREE.BufferAttribute(phase, 1));
    const p = new THREE.Points(g, pointsMaterial(dustVert, { uScale: this.uScale, uTime: this.uTime }));
    p.frustumCulled = false;
    return p;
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
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("aColor", new THREE.BufferAttribute(col, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    g.setAttribute("aPhase", new THREE.BufferAttribute(phase, 1));
    const p = new THREE.Points(g, pointsMaterial(dustVert, { uScale: this.uScale, uTime: this.uTime }));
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
      col.setHSL(hue, 0.75, 0.45 + b * 0.25);
      const k = 0.35 + b * 0.9;
      out[p * 3] = col.r * k;
      out[p * 3 + 1] = col.g * k;
      out[p * 3 + 2] = col.b * k;
    }
    return out;
  }

  private writeCluster(c: Contribution, center: THREE.Vector3, birth: number) {
    const count = Math.min(c.points.length / 3, RELEASE_POINTS);
    if (this.clusterCount >= MAX_CLUSTERS) return; // TODO: recycle oldest
    const pos = this.clusterGeo.getAttribute("position") as THREE.BufferAttribute;
    const off = this.clusterGeo.getAttribute("aOffset") as THREE.BufferAttribute;
    const col = this.clusterGeo.getAttribute("aColor") as THREE.BufferAttribute;
    const bir = this.clusterGeo.getAttribute("aBirth") as THREE.BufferAttribute;
    const pha = this.clusterGeo.getAttribute("aPhase") as THREE.BufferAttribute;
    const colors = this.clusterColors(c);
    const startIdx = this.pointCursor;
    const phase = Math.random() * 100;
    for (let p = 0; p < count; p++) {
      const i = startIdx + p;
      pos.setXYZ(i, center.x, center.y, center.z);
      off.setXYZ(
        i,
        (c.points[p * 3] / 255) * 2 - 1,
        -((c.points[p * 3 + 1] / 255) * 2 - 1) * (GRID_H / GRID_W),
        c.points[p * 3 + 2] / 255,
      );
      col.setXYZ(i, colors[p * 3], colors[p * 3 + 1], colors[p * 3 + 2]);
      bir.setX(i, birth);
      pha.setX(i, phase);
    }
    for (const a of [pos, off, col, bir, pha]) {
      a.addUpdateRange(startIdx * a.itemSize, count * a.itemSize);
      a.needsUpdate = true;
    }
    this.pointCursor += count;
    this.clusterCount++;
    this.clusterGeo.setDrawRange(0, this.pointCursor);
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

  /** Pick points weighted toward bright, detailed areas — roughly "you". */
  private sampleSilhouette() {
    const f = this.frame!;
    const n = GRID_W * GRID_H;
    const cdf = new Float32Array(n);
    let total = 0;
    for (let k = 0; k < n; k++) {
      const l = this.lum[k];
      const i = k % GRID_W;
      const j = (k / GRID_W) | 0;
      let edge = 0;
      if (i > 0 && i < GRID_W - 1 && j > 0 && j < GRID_H - 1) {
        edge =
          Math.abs(this.lum[k + 1] - this.lum[k - 1]) +
          Math.abs(this.lum[k + GRID_W] - this.lum[k - GRID_W]);
      }
      const w = l > 0.1 ? Math.pow(l, 2.2) + edge * 1.5 : 0;
      total += w;
      cdf[k] = total;
    }
    if (total <= 0) return null;

    const indices: number[] = [];
    const offsets: number[] = [];
    const quantized: number[] = [];
    for (let p = 0; p < RELEASE_POINTS; p++) {
      const r = Math.random() * total;
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cdf[mid] < r) lo = mid + 1;
        else hi = mid;
      }
      const k = lo;
      const i = (k % GRID_W) + Math.random() - 0.5;
      const j = ((k / GRID_W) | 0) + Math.random() - 0.5;
      const qx = Math.max(0, Math.min(255, Math.round((i / (GRID_W - 1)) * 255)));
      const qy = Math.max(0, Math.min(255, Math.round((j / (GRID_H - 1)) * 255)));
      const lum = (0.299 * f[k * 4] + 0.587 * f[k * 4 + 1] + 0.114 * f[k * 4 + 2]) / 255;
      const qb = Math.round(Math.min(1, lum * 1.2) * 255);
      indices.push(k);
      offsets.push((qx / 255) * 2 - 1, -((qy / 255) * 2 - 1) * (GRID_H / GRID_W));
      quantized.push(qx, qy, qb);
    }
    return { indices, offsets, quantized };
  }

  // ================= per-frame =================

  private updateMirror(dt: number, time: number) {
    const live = this.video !== null && this.mode === "mirror";
    this.mirrorFade += ((live ? 1 : 0) - this.mirrorFade) * Math.min(1, dt * 2.5);
    this.releaseDim += (1 - this.releaseDim) * Math.min(1, dt * 0.9);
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
    const P = pos.array as Float32Array;
    const L = lumA.array as Float32Array;
    const M = motA.array as Float32Array;
    const C = colA.array as Float32Array;

    const step = Math.min(dt * 60, 3);
    const spring = 0.045 * step;
    const damp = Math.pow(0.88, step);
    const tint = new THREE.Color();
    const n = GRID_W * GRID_H;

    for (let k = 0; k < n; k++) {
      const r = f[k * 4] / 255;
      const g = f[k * 4 + 1] / 255;
      const b = f[k * 4 + 2] / 255;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      this.prevLum[k] = this.lum[k];
      this.lum[k] += (l - this.lum[k]) * 0.6;

      // motion → kick particles out of the plane and sideways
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

      const depth = (this.lum[k] - 0.4) * 0.6;
      P[k3] = this.base[k3] + this.off[k3];
      P[k3 + 1] = this.base[k3 + 1] + this.off[k3 + 1];
      P[k3 + 2] = depth + this.off[k3 + 2];
      L[k] = this.lum[k];
      M[k] = Math.min(1, Math.hypot(this.off[k3], this.off[k3 + 1], this.off[k3 + 2]) * 3);

      // color: real pixel color blended with a slowly drifting neon gradient,
      // with edges (eyes, mouth, outline) glowing brighter than flat areas
      const i = k % GRID_W;
      const j = (k / GRID_W) | 0;
      let edge = 0;
      if (i > 0 && i < GRID_W - 1 && j > 0 && j < GRID_H - 1) {
        edge =
          Math.abs(this.lum[k + 1] - this.lum[k - 1]) +
          Math.abs(this.lum[k + GRID_W] - this.lum[k - GRID_W]);
      }
      const glow = 0.28 + Math.min(edge * 5, 1.1);
      tint.setHSL((0.55 + (i / GRID_W) * 0.35 + time * 0.02) % 1, 0.9, 0.55);
      const lk = this.lum[k];
      C[k3] = (r * 0.5 + tint.r * lk * 0.7) * glow;
      C[k3 + 1] = (g * 0.5 + tint.g * lk * 0.7) * glow;
      C[k3 + 2] = (b * 0.5 + tint.b * lk * 0.7) * glow;
    }
    pos.needsUpdate = true;
    lumA.needsUpdate = true;
    motA.needsUpdate = true;
    colA.needsUpdate = true;
  }

  private updateFlights(time: number) {
    if (this.flights.length === 0) return;
    const DURATION = 3.2;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    const end = new THREE.Vector3();
    const worldScale = new THREE.Vector3();
    this.spinner.getWorldScale(worldScale);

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
          .addScaledVector(right, fl.offsets[p * 2] * CLUSTER_SCALE * worldScale.x)
          .addScaledVector(up, fl.offsets[p * 2 + 1] * CLUSTER_SCALE * worldScale.x);
        const u = 1 - e;
        for (let a = 0; a < 3; a++) {
          const s = fl.start[p * 3 + a];
          const c = fl.ctrl[p * 3 + a];
          const ea = a === 0 ? end.x : a === 1 ? end.y : end.z;
          P[p * 3 + a] = u * u * s + 2 * u * e * c + e * e * ea;
        }
      }
      pos.needsUpdate = true;

      if (done) {
        this.writeCluster(fl.contribution, fl.center, time);
        this.scene.remove(fl.points);
        fl.points.geometry.dispose();
        (fl.points.material as THREE.Material).dispose();
        this.flights.splice(fi, 1);
        fl.resolve();
      }
    }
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
    this.composer.render();
  };

  private onPointerMove = (e: PointerEvent) => {
    this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, -((e.clientY / window.innerHeight) * 2 - 1));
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
