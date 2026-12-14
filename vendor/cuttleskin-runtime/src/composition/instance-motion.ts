import { resolveSettings, type CompositionConfig } from '@cuttleskin/config';
import type { RuntimeElement } from '../runtime/element/element';
import { Runtime } from '../runtime/runtime';
import { Scheduler } from '../runtime/scheduler';
import type { Variable } from '../runtime/variable/variable';
import { createAssetResolver } from '../util/assets';
import { Observable, type EventMap } from '../util/observable';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 2D affine matrix like the one of SVG and canvas (`a b c d e f`). */
export interface EffectMatrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

export const IDENTITY_MATRIX: EffectMatrix = Object.freeze({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });

export function isIdentity({ a, b, c, d, e, f }: EffectMatrix): boolean {
  return a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0;
}

/** What the variables of a composition do to one instance: a matrix and an opacity. */
export interface InstanceEffect {
  /** Transformation in stage coordinates, applied after the placement of the box. */
  readonly matrix: EffectMatrix;
  readonly opacity: number;
}

export const NO_EFFECT: InstanceEffect = Object.freeze({ matrix: IDENTITY_MATRIX, opacity: 1 });

/** Box of an instance in stage units, without its rotation. */
interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Called after the variables changed what an instance looks like. */
export type EffectListener = (id: string, effect: InstanceEffect) => void;

/**
 * Variables and transformations of a composition (`variables`, `transformations`, `paths`).
 * They act on stand-ins: an invisible SVG in stage size holds a group with the box of every
 * instance and the paths. The runtime of graphics transforms these groups exactly as it
 * transforms elements of a graphic (frames, easing, transitions, anchors, motion along
 * paths); after every render the resulting matrix and opacity are reported for the instance.
 */
export class InstanceMotion {
  readonly #svg: SVGSVGElement;
  readonly #groups = new Map<string, SVGGElement>();
  readonly #nodes = new Map<string, SVGGraphicsElement>();
  readonly #scheduler: Scheduler;
  readonly #runtime: Runtime;
  readonly #events = new Observable<EventMap>();
  /** Axes on which `translate` gives the position on the stage, per instance. */
  readonly #positioned = new Map<string, { readonly x: boolean; readonly y: boolean }>();
  /** Distance from the box of each instance to its stand-in. */
  readonly #boxes = new Map<string, { readonly dx: number; readonly dy: number }>();
  readonly #onEffect: EffectListener;

  /**
   * Builds the stand-ins in `parent` (the stage) and loads the configuration. `onEffect`
   * receives every change; `onVariableChange` the changes of the composition's variables.
   */
  constructor(
    parent: HTMLElement,
    config: CompositionConfig,
    onEffect: EffectListener,
    onVariableChange: (name: string, value: unknown, formattedValue: string) => void,
  ) {
    const document = parent.ownerDocument;
    const svg = document.createElementNS(SVG_NS, 'svg');
    const { width, height } = config.stage;
    svg.setAttribute('viewBox', `0 0 ${String(width)} ${String(height)}`);
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('aria-hidden', 'true');
    // Laid out (anchors measure the boxes), but never visible or clickable
    svg.style.cssText =
      'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;overflow:visible;';
    // Axes on which `translate` gives the position on the stage, per instance
    for (const transformation of config.transformations ?? []) {
      if (transformation.type !== 'translate') continue;
      const axes = this.#positioned.get(transformation.element) ?? { x: false, y: false };
      this.#positioned.set(transformation.element, {
        x: axes.x || transformation.axis !== 'y',
        y: axes.y || transformation.axis !== 'x',
      });
    }
    for (const item of config.items) {
      const group = document.createElementNS(SVG_NS, 'g');
      group.id = item.id;
      const box = document.createElementNS(SVG_NS, 'rect');
      box.setAttribute('fill', 'none');
      group.append(box);
      this.#placeStandIn(item.id, box, item);
      svg.append(group);
      this.#groups.set(item.id, group);
      this.#nodes.set(item.id, group);
    }
    for (const path of config.paths ?? []) {
      const node = document.createElementNS(SVG_NS, 'path');
      node.id = path.name;
      node.setAttribute('d', path.d);
      node.setAttribute('fill', 'none');
      svg.append(node);
      this.#nodes.set(path.name, node);
    }
    parent.append(svg);
    this.#svg = svg;

    this.#onEffect = onEffect;
    this.#events.on('element.render', (element: unknown) => {
      this.#report((element as RuntimeElement).id);
    });
    this.#events.on('variable.change', (variable: unknown, value: unknown, formatted: unknown) => {
      onVariableChange((variable as Variable).name, value, String(formatted));
    });
    this.#scheduler = new Scheduler(this.#events);
    const settings = resolveSettings();
    this.#runtime = new Runtime({
      scheduler: this.#scheduler,
      document: { getElement: (id) => this.#nodes.get(id) ?? null },
      assets: createAssetResolver(),
      settings,
      events: this.#events,
    });
    this.#runtime.load({
      variables: config.variables ?? [],
      transformations: config.transformations ?? [],
    });
  }

  /** The composition's own variables. */
  get variables(): ReadonlyMap<string, Variable> {
    return this.#runtime.variables;
  }

  setValue(name: string, value: unknown, formattedValue?: string): void {
    this.#runtime.setValue(name, value, formattedValue);
  }

  getValue(name: string): Variable['value'] | undefined {
    return this.#runtime.getValue(name);
  }

  /** Moves the stand-in of an instance with its box, e.g. while the editor drags it. */
  place(id: string, box: Box): void {
    const rect = this.#groups.get(id)?.firstElementChild;
    if (!rect) return;
    this.#placeStandIn(id, rect, box);
    // The rendered transform stays; only the way back to the box changed
    this.#report(id);
  }

  /**
   * Puts the stand-in of an instance at its box, except on the axes where `translate` gives the
   * position on the stage: there it starts at 0, so the value of `translate` is that position.
   */
  #placeStandIn(id: string, rect: Element, box: Box): void {
    const axes = this.#positioned.get(id);
    const x = axes?.x ? 0 : box.x;
    const y = axes?.y ? 0 : box.y;
    this.#boxes.set(id, { dx: x - box.x, dy: y - box.y });
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(box.width));
    rect.setAttribute('height', String(box.height));
  }

  /** Reports what the runtime did to the stand-in of `id`, relative to the box of the instance. */
  #report(id: string): void {
    const group = this.#groups.get(id);
    if (!group) return;
    const effect = effectOf(group);
    const { dx, dy } = this.#boxes.get(id) ?? { dx: 0, dy: 0 };
    if (dx === 0 && dy === 0) {
      this.#onEffect(id, effect);
      return;
    }
    // The stand-in lies by (dx, dy) away from the box: the box is moved there first
    const { a, b, c, d, e, f } = effect.matrix;
    this.#onEffect(id, {
      ...effect,
      matrix: { a, b, c, d, e: a * dx + c * dy + e, f: b * dx + d * dy + f },
    });
  }

  destroy(): void {
    this.#runtime.destroy();
    this.#scheduler.destroy();
    this.#events.destroy();
    this.#svg.remove();
  }
}

/** Matrix and opacity the runtime has written to the stand-in of an instance. */
function effectOf(group: SVGGElement): InstanceEffect {
  const consolidated = group.transform.baseVal.consolidate();
  let matrix = IDENTITY_MATRIX;
  if (consolidated) {
    const { a, b, c, d, e, f } = consolidated.matrix;
    matrix = { a, b, c, d, e, f };
  }
  const opacity = parseFloat(group.style.opacity);
  return { matrix, opacity: Number.isFinite(opacity) ? opacity : 1 };
}
