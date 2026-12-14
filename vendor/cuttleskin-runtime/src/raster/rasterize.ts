import { Composition } from '../composition/composition';
import type { Graphic } from '../graphic';
import type { Box } from '../util/geometry';
import { createLogger } from '../util/logger';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

const log = createLogger('cuttleskin.raster');

/** Options of the raster functions. */
export interface RasterOptions {
  /** Width of the image in pixels; the height follows from the aspect ratio of the content. */
  readonly width: number;
  /** Image type; browsers that cannot encode it return PNG (see the type of the blob). */
  readonly type?: 'image/webp' | 'image/png' | 'image/jpeg';
  /** Quality for WebP and JPEG, 0 to 1. Default 0.85. */
  readonly quality?: number;
  /** Fill behind the content, e.g. `#ffffff`; transparent by default (JPEG turns it black). */
  readonly background?: string;
}

/** Reads a blob as data URL. */
function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // readAsDataURL always yields a string
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('Could not read blob'));
    };
    reader.readAsDataURL(blob);
  });
}

/** Fetches a URL as data URL; `null` (with a warning) if it cannot be loaded. */
async function fetchDataUrl(url: string): Promise<string | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${String(response.status)} ${response.statusText}`);
    return await toDataUrl(await response.blob());
  } catch (error) {
    log.warn(`Could not embed ${url} for rastering`, error);
    return null;
  }
}

/**
 * Embeds the images of `svg` as data URLs. An SVG shown as image may not load other files, so
 * referenced images would stay empty otherwise.
 */
async function inlineImages(svg: SVGSVGElement): Promise<void> {
  const images = [...svg.querySelectorAll('image, feImage')];
  await Promise.all(
    images.map(async (image) => {
      for (const [namespace, name] of [
        [null, 'href'],
        [XLINK_NS, 'href'],
      ] as const) {
        const url = image.getAttributeNS(namespace, name);
        if (!url || url.startsWith('data:') || url.startsWith('#')) continue;
        const dataUrl = await fetchDataUrl(new URL(url, document.baseURI).href);
        if (dataUrl) image.setAttributeNS(namespace, namespace ? 'xlink:href' : 'href', dataUrl);
      }
    }),
  );
}

/** `url(...)` references inside a CSS text, with optional quotes. */
const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

/** `@font-face { ... }` rules inside a CSS text. */
const FONT_FACE = /@font-face\s*\{[^}]*\}/gi;

/**
 * Embeds the font files of the `@font-face` rules in the `<style>` elements of `svg` as data
 * URLs. Graphics bring their fonts only this way; fonts of the surrounding page are not part
 * of the graphic and are not considered.
 */
async function inlineFonts(svg: SVGSVGElement): Promise<void> {
  for (const style of svg.querySelectorAll('style')) {
    const css = style.textContent;
    const urls = new Set<string>();
    for (const [rule] of css.matchAll(FONT_FACE)) {
      for (const [, , url = ''] of rule.matchAll(CSS_URL)) {
        if (!url.startsWith('data:')) urls.add(url);
      }
    }
    if (urls.size === 0) continue;

    const embedded = new Map<string, string>();
    await Promise.all(
      [...urls].map(async (url) => {
        const dataUrl = await fetchDataUrl(new URL(url, document.baseURI).href);
        if (dataUrl) embedded.set(url, dataUrl);
      }),
    );
    // Only inside @font-face rules; other url(...) references stay as they are
    style.textContent = css.replace(FONT_FACE, (rule) =>
      rule.replace(CSS_URL, (match, _quote: string, url: string) => {
        const dataUrl = embedded.get(url);
        return dataUrl ? `url("${dataUrl}")` : match;
      }),
    );
  }
}

/**
 * Standalone copy of the content of a graphic: a new `<svg>` with the declared bounds as
 * `viewBox` and the given pixel size, holding copies of the current elements, i.e. with all
 * values the runtime has set. Images and fonts are embedded.
 */
async function standaloneSvg(graphic: Graphic, width: number, height: number): Promise<string> {
  const { x, y, width: boundsWidth, height: boundsHeight } = graphic.document.contentBounds();
  const layer = graphic.document.contentLayer;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('xmlns:xlink', XLINK_NS);
  svg.setAttribute(
    'viewBox',
    `${String(x)} ${String(y)} ${String(boundsWidth)} ${String(boundsHeight)}`,
  );
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  // Keeps the content centered and uncut, like zoomToFit
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  if (layer.style.imageRendering) svg.style.imageRendering = layer.style.imageRendering;
  for (const child of layer.childNodes) svg.append(child.cloneNode(true));
  await Promise.all([inlineImages(svg), inlineFonts(svg)]);
  return new XMLSerializer().serializeToString(svg);
}

/** Loads SVG text as image, ready to be drawn on a canvas. */
async function loadImage(svgText: string): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Canvas of the given size, optionally filled with a background. */
function createCanvas(
  width: number,
  height: number,
  background?: string,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is not available');
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, width, height);
  }
  return [canvas, context];
}

function toBlob(canvas: HTMLCanvasElement, options: RasterOptions): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('The canvas could not be encoded'));
      },
      options.type ?? 'image/webp',
      options.quality ?? 0.85,
    );
  });
}

/** Height for `width` that keeps the aspect ratio of `bounds`, at least one pixel. */
function heightFor(width: number, bounds: { width: number; height: number }): number {
  return Math.max(1, Math.round((width * bounds.height) / bounds.width));
}

/** Draws a graphic fitted into `box` (canvas pixels). */
async function drawGraphic(
  context: CanvasRenderingContext2D,
  graphic: Graphic,
  box: Box,
): Promise<void> {
  // At least the box size in device pixels, so the image stays sharp
  const width = Math.max(1, Math.round(box.width));
  const height = Math.max(1, Math.round(box.height));
  const image = await loadImage(await standaloneSvg(graphic, width, height));
  context.drawImage(image, box.x, box.y, box.width, box.height);
}

/**
 * Draws a composition into `box` (canvas pixels): its stage is fitted and centered like in
 * the container, then every item is drawn at its place and rotation, nested compositions
 * recursively. Items are drawn in their order, so later ones lie on top.
 */
async function drawComposition(
  context: CanvasRenderingContext2D,
  composition: Composition,
  box: Box,
): Promise<void> {
  const config = composition.config;
  if (!config) return;
  const scale = Math.min(box.width / config.stage.width, box.height / config.stage.height);
  const offsetX = box.x + (box.width - config.stage.width * scale) / 2;
  const offsetY = box.y + (box.height - config.stage.height * scale) / 2;

  for (const item of config.items) {
    const content = composition.instance(item.id);
    if (!content) continue;
    const { matrix, opacity } = composition.effectOf(item.id);
    if (opacity <= 0) continue;
    const width = item.width * scale;
    const height = item.height * scale;
    context.save();
    context.globalAlpha *= opacity;
    // What the composition's variables do to the instance, in stage units around the stage
    // origin; afterwards back to canvas pixels relative to that origin
    context.translate(offsetX, offsetY);
    context.scale(scale, scale);
    context.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
    context.scale(1 / scale, 1 / scale);
    // Rotation around the center of the box, as in the runtime
    context.translate(item.x * scale + width / 2, item.y * scale + height / 2);
    context.rotate((item.rotation * Math.PI) / 180);
    const itemBox = { x: -width / 2, y: -height / 2, width, height };
    if (content instanceof Composition) await drawComposition(context, content, itemBox);
    else await drawGraphic(context, content, itemBox);
    context.restore();
  }
}

/**
 * Bitmap of a graphic in its current state: every value the runtime has set (rotations,
 * colors, texts) is visible. The declared bounds of the graphic are drawn at `options.width`
 * pixels; images and `@font-face` fonts of the SVG are embedded first.
 */
export async function rasterizeGraphic(graphic: Graphic, options: RasterOptions): Promise<Blob> {
  const width = Math.round(options.width);
  const height = heightFor(width, graphic.document.contentBounds());
  const [canvas, context] = createCanvas(width, height, options.background);
  await drawGraphic(context, graphic, { x: 0, y: 0, width, height });
  return toBlob(canvas, options);
}

/**
 * Bitmap of a composition in its current state, with the aspect ratio of its stage. Every
 * graphic is rastered on its own and drawn at its place and rotation.
 */
export async function rasterizeComposition(
  composition: Composition,
  options: RasterOptions,
): Promise<Blob> {
  const stage = composition.config?.stage;
  if (!stage) throw new Error('The composition is not loaded');
  const width = Math.round(options.width);
  const height = heightFor(width, stage);
  const [canvas, context] = createCanvas(width, height, options.background);
  await drawComposition(context, composition, { x: 0, y: 0, width, height });
  return toBlob(canvas, options);
}
