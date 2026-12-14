import { GraphicDocument, type ViewSize } from '../document/document';
import { animate, type Animation } from '../util/animate';
import { EASINGS, type Easing } from '../util/easing';
import { combinedBoundingBox, type Box, type Point } from '../util/geometry';
import { Observable, type EventSink } from '../util/observable';
import { PointerControl } from './pointer-control';
import { Viewport } from './viewport';

/**
 * What a view shows its visible area on: the SVG content layer of a graphic, or the stage of
 * a composition.
 */
export interface ViewSurface {
  /** Element whose size is the view size; receives the pointer input. */
  readonly container: HTMLElement;
  /** Inner size of the container in pixels. */
  viewSize(): ViewSize;
  /** Bounds of the content in content coordinates. */
  contentBounds(): Box;
  /** Shows `viewport`; called at most once per animation frame. */
  show(viewport: Viewport): void;
  /** Size of the container changed; e.g. to size a content layer. */
  resized?(viewSize: ViewSize): void;
  /** Subscribes to content changes, after which the view re-reads the bounds. */
  onContentChange?(listener: () => void): () => void;
}

/** Surface of a graphic: the viewport becomes the `viewBox` of the content layer. */
export function documentSurface(document: GraphicDocument): ViewSurface {
  return {
    container: document.container,
    viewSize: () => document.viewSize(),
    contentBounds: () => document.contentBounds(),
    show(viewport) {
      document.contentLayer.setAttribute('viewBox', viewport.viewBox);
    },
    resized({ width, height }) {
      document.contentLayer.setAttribute('width', String(width));
      document.contentLayer.setAttribute('height', String(height));
    },
    onContentChange: (listener) => document.on('contentChange', listener),
  };
}

/** Events of the view; bubbled to the parent as `view.<event>`. */
export type ViewEvents = {
  zoomChange: [zoomLevel: number];
  viewportChange: [viewport: Viewport];
};

/** Animation of a viewport change; `true` uses the defaults. */
export type ViewAnimation = boolean | { readonly duration?: number; readonly easing?: Easing };

const DEFAULT_DURATION = 400;

/**
 * Visible area of a graphic or composition: zooming, panning and fitting the content into the
 * container. Viewport changes are shown on the surface (for graphics the content layer's
 * `viewBox`) once per animation frame.
 */
export class View extends Observable<ViewEvents> {
  readonly #surface: ViewSurface;
  readonly #pointer: PointerControl;
  readonly #resizeObserver: ResizeObserver;
  readonly #unsubscribe: () => void;
  #viewport = new Viewport();
  #applied: Viewport | undefined;
  #animation: Animation | undefined;
  #frameId: number | undefined;

  constructor(target: GraphicDocument | ViewSurface, parent?: EventSink) {
    super(parent, 'view');
    const surface = target instanceof GraphicDocument ? documentSurface(target) : target;
    this.#surface = surface;
    this.#pointer = new PointerControl(this, surface.container);
    this.#unsubscribe =
      surface.onContentChange?.(() => {
        this.resize();
      }) ?? (() => undefined);
    this.#resizeObserver = new ResizeObserver(() => {
      // The observer also reports the initial size; only react to actual changes
      const { width, height } = this.#surface.viewSize();
      const current = this.#viewport.viewSize;
      if (width !== current.width || height !== current.height) this.resize();
    });
    this.#resizeObserver.observe(surface.container);
    this.resize();
  }

  get viewport(): Viewport {
    return this.#viewport;
  }

  get zoomLevel(): number {
    return this.#viewport.zoomLevel;
  }

  /**
   * Re-reads container size and content bounds. Called automatically on content and size changes.
   * When the content bounds change, the visible area starts at the content's top-left corner.
   */
  resize(): void {
    const viewSize = this.#surface.viewSize();
    const contentBounds = this.#surface.contentBounds();
    const previous = this.#viewport.contentBounds;
    const contentMoved =
      previous.x !== contentBounds.x ||
      previous.y !== contentBounds.y ||
      previous.width !== contentBounds.width ||
      previous.height !== contentBounds.height;

    this.#surface.resized?.(viewSize);
    this.setViewport(
      this.#viewport
        .with({
          viewSize,
          contentBounds,
          ...(contentMoved ? { x: contentBounds.x, y: contentBounds.y } : {}),
        })
        .resize(),
    );
  }

  /** Shows `viewport`, restricted to the content bounds, optionally animated. */
  setViewport(viewport: Viewport, animation: ViewAnimation = false): void {
    this.#animation?.stop();
    this.#animation = undefined;
    const target = viewport.sanitize();

    if (!animation) {
      this.#viewport = target;
      this.#scheduleApply();
      return;
    }

    const { duration = DEFAULT_DURATION, easing = EASINGS.easeinout } =
      animation === true ? {} : animation;
    const from = this.#viewport;
    this.#animation = animate({
      duration,
      easing,
      onUpdate: (t) => {
        this.#viewport = target.with({
          x: from.x + (target.x - from.x) * t,
          y: from.y + (target.y - from.y) * t,
          width: from.width + (target.width - from.width) * t,
          height: from.height + (target.height - from.height) * t,
        });
        this.#scheduleApply();
      },
    });
  }

  zoomTo(zoomLevel: number, target?: Point, animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.zoomTo(zoomLevel, target), animation);
  }

  zoomIn(factor: number, target?: Point, animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.zoomIn(factor, target), animation);
  }

  zoomOut(factor: number, target?: Point, animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.zoomOut(factor, target), animation);
  }

  zoomToFit(padding?: number, animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.zoomToFit(padding), animation);
  }

  zoomToOriginal(animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.zoomToOriginal(), animation);
  }

  /** Shows the given elements completely; does nothing for an empty list. */
  zoomToElements(
    elements: Iterable<SVGGraphicsElement>,
    padding?: number,
    animation?: ViewAnimation,
  ): void {
    const bounds = combinedBoundingBox(elements, padding);
    if (bounds) this.setViewport(this.#viewport.setBounds(bounds), animation);
  }

  moveBy(dx: number, dy: number, animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.moveBy(dx, dy), animation);
  }

  centerAt(x: number, y: number, animation?: ViewAnimation): void {
    this.setViewport(this.#viewport.centerAt(x, y), animation);
  }

  /** Enables panning (drag) and zooming (wheel, pinch) with mouse, touch and pen. */
  enablePointer(pan: boolean, zoom: boolean): void {
    this.#pointer.enable(pan, zoom);
  }

  override destroy(): void {
    this.#animation?.stop();
    if (this.#frameId !== undefined) cancelAnimationFrame(this.#frameId);
    this.#resizeObserver.disconnect();
    this.#unsubscribe();
    this.#pointer.enable(false, false);
    super.destroy();
  }

  #scheduleApply(): void {
    if (this.#frameId !== undefined) return;
    this.#frameId = requestAnimationFrame(() => {
      this.#frameId = undefined;
      this.#apply();
    });
  }

  #apply(): void {
    const viewport = this.#viewport;
    this.#surface.show(viewport);
    if (this.#applied?.zoomLevel !== viewport.zoomLevel) {
      this.emit('zoomChange', viewport.zoomLevel);
    }
    this.#applied = viewport;
    this.emit('viewportChange', viewport);
  }
}
