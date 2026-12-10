import * as THREE from "three";

/** Shown when a visitor doesn't type anything. */
export const DEFAULT_TEXT = "we are all made of stardust";
export const MAX_MESSAGE_LENGTH = 80;

export function cleanMessage(raw: string): string {
  return Array.from(raw.replace(/\s+/g, " ").trim())
    .slice(0, MAX_MESSAGE_LENGTH)
    .join("");
}

/** The characters a portrait is tiled with: the text plus a gap, by code point. */
export function tileChars(message: string | null | undefined): string[] {
  const text = cleanMessage(message ?? "") || DEFAULT_TEXT;
  return Array.from(text + " ");
}

/**
 * One texture holding every character drawn so far, in a grid of cells.
 * Characters are added on demand, so any language works.
 */
export class GlyphAtlas {
  static readonly COLS = 32;
  static readonly CELL = 64;
  readonly texture: THREE.CanvasTexture;
  private ctx: CanvasRenderingContext2D;
  private index = new Map<string, number>();

  constructor() {
    const size = GlyphAtlas.COLS * GlyphAtlas.CELL;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    this.ctx = canvas.getContext("2d")!;
    this.ctx.fillStyle = "#fff";
    this.ctx.textAlign = "center";
    this.ctx.textBaseline = "middle";
    this.ctx.font = `600 ${Math.round(GlyphAtlas.CELL * 0.72)}px ui-monospace, Menlo, "Hiragino Sans", "Noto Sans CJK JP", sans-serif`;
    this.texture = new THREE.CanvasTexture(canvas);
    this.texture.flipY = false; // so canvas rows map straight onto gl_PointCoord
    this.texture.colorSpace = THREE.NoColorSpace;
    // no mipmaps: they smear neighbouring glyphs together at small sizes
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.get(" "); // slot 0 = blank
  }

  get(ch: string): number {
    const hit = this.index.get(ch);
    if (hit !== undefined) return hit;
    const slot = this.index.size;
    if (slot >= GlyphAtlas.COLS * GlyphAtlas.COLS) return 0;
    const c = GlyphAtlas.CELL;
    const x = (slot % GlyphAtlas.COLS) * c;
    const y = Math.floor(slot / GlyphAtlas.COLS) * c;
    this.ctx.fillText(ch, x + c / 2, y + c / 2 + c * 0.04, c * 0.9);
    this.index.set(ch, slot);
    this.texture.needsUpdate = true;
    return slot;
  }

  dispose() {
    this.texture.dispose();
  }
}
