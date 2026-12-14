import type { ChartAxisConfig, ChartConfig, SeriesValue, XyValue } from '@cuttleskin/config';
import type { TaskScheduler, Unschedule } from '../runtime/scheduling';
import type { Variable } from '../runtime/variable/variable';
import { assert } from '../util/assert';
import { Observable, type EventSink } from '../util/observable';
import { timeScale, type TimeScale } from './time-scale';
import { onTimeZoneChange, resolveTimeZone } from './time-zone';
import { formatTickValue, valueFraction, valueScale, type ValueScale } from './value-scale';

/** Events of a chart; bubbled to the parent as `chart.<event>`. */
export type ChartEvents = {
  render: [chart: Chart];
  destroy: [chart: Chart];
};

/** Services and lookups a chart depends on. */
export interface ChartContext {
  readonly scheduler: TaskScheduler;
  getVariable(name: string): Variable | undefined;
  getNode(id: string): SVGGraphicsElement | null;
  readonly events?: EventSink;
}

const DEFAULT_MAX_TICKS = 6;
/** Marks tick copies made by the runtime. */
const COPY_ATTRIBUTE = 'data-cuttleskin-copy';

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type Point = readonly [x: number, y: number];

/** Matrix from the user space of `from` to the user space of `to`; identity if not rendered. */
function between(from: SVGGraphicsElement, to: SVGGraphicsElement): DOMMatrix {
  const source = from.getCTM();
  const target = to.getCTM();
  if (!source || !target) return new DOMMatrix();
  return DOMMatrix.fromMatrix(target).inverse().multiply(DOMMatrix.fromMatrix(source));
}

function apply(matrix: DOMMatrix, [x, y]: Point): Point {
  const point = matrix.transformPoint({ x, y });
  return [point.x, point.y];
}

/** Bounds of the plot area in its own user space; read from the attributes for `<rect>`. */
function plotRect(node: SVGGraphicsElement): Rect {
  if (node instanceof SVGRectElement) {
    return {
      x: node.x.baseVal.value,
      y: node.y.baseVal.value,
      width: node.width.baseVal.value,
      height: node.height.baseVal.value,
    };
  }
  return node.getBBox();
}

function format(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** Center of a bounding box in the user space of `target`. */
function boxCenter(node: SVGGraphicsElement, target: SVGGraphicsElement): Point {
  const box = node.getBBox();
  return apply(between(node, target), [box.x + box.width / 2, box.y + box.height / 2]);
}

/**
 * Point of a tick template that lies on the axis, in the user space of its parent: the center of
 * its first `<line>`, else the center of the whole template.
 */
function tickAnchor(template: SVGGraphicsElement, parent: SVGGraphicsElement): Point {
  // Hidden templates have no geometry; show it for the measurement without a repaint in between
  const display = template.style.display;
  template.style.display = '';
  const line = template.querySelector('line');
  const anchor = boxCenter(line instanceof SVGGraphicsElement ? line : template, parent);
  template.style.display = display;
  return anchor;
}

/**
 * Points of the series within [from, to] in plot coordinates (0..1 on both axes, y upwards),
 * split at gaps. Segments crossing `from` or `to` are cut at the edge.
 */
export function seriesRuns(
  series: SeriesValue,
  from: number,
  to: number,
  value: (v: number) => number,
): Point[][] {
  const result: Point[][] = [[]];
  const span = to - from;
  const x = (t: number): number => (t - from) / span;
  let previous: { t: number; v: number } | undefined;
  for (const { t, v } of series.points) {
    if (v === null) {
      result.push([]);
      previous = undefined;
      continue;
    }
    const current = result[result.length - 1] as Point[];
    if (previous && previous.t < from && t > from) {
      const at = previous.v + ((v - previous.v) * (from - previous.t)) / (t - previous.t);
      current.push([0, value(at)]);
    }
    if (t >= from && t <= to) current.push([x(t), value(v)]);
    if (previous && previous.t < to && t > to) {
      const at = previous.v + ((v - previous.v) * (to - previous.t)) / (t - previous.t);
      current.push([1, value(at)]);
    }
    previous = { t, v };
  }
  return result;
}

/** Time range of the axis: the given range, else the extent of the points. */
function timeRange(series: SeriesValue): [number, number] | undefined {
  const first = series.points[0]?.t;
  const last = series.points[series.points.length - 1]?.t;
  const from = series.from ?? first;
  const to = series.to ?? last;
  if (from === undefined || to === undefined) return undefined;
  // A single point: one minute around it
  return to > from ? [from, to] : [from - 30_000, from + 30_000];
}

function valueExtent(series: SeriesValue): [number | undefined, number | undefined] {
  let min: number | undefined;
  let max: number | undefined;
  for (const { v } of series.points) {
    if (v === null) continue;
    min = min === undefined ? v : Math.min(min, v);
    max = max === undefined ? v : Math.max(max, v);
  }
  return [min, max];
}

/**
 * Data of a chart variable as series along the horizontal axis: `t` is the time of a `series`
 * or the x of an `xy` value. Anything else counts as no data.
 */
function asSeries(value: unknown, xy: boolean): SeriesValue {
  if (value === null || typeof value !== 'object' || !('points' in value)) return { points: [] };
  if (!xy) return value as SeriesValue;
  return { points: (value as XyValue).points.map(({ x, v }) => ({ t: x, v })) };
}

/**
 * Value of the line at `t`: the point there or the straight line between its neighbours;
 * `undefined` outside the data and in gaps.
 */
export function lineValueAt(series: SeriesValue, t: number): number | undefined {
  const { points } = series;
  for (let i = 0; i < points.length; i++) {
    const current = points[i] as SeriesValue['points'][number];
    if (current.t === t) return current.v ?? undefined;
    const next = points[i + 1];
    if (next && current.t < t && t < next.t) {
      if (current.v === null || next.v === null) return undefined;
      return current.v + ((next.v - current.v) * (t - current.t)) / (next.t - current.t);
    }
  }
  return undefined;
}

/** Last point with a value; the default position of a chart's point. */
function lastPoint(series: SeriesValue): { t: number; v: number } | undefined {
  for (let i = series.points.length - 1; i >= 0; i--) {
    const entry = series.points[i];
    if (entry && entry.v !== null) return { t: entry.t, v: entry.v };
  }
  return undefined;
}

function finiteValue(variable: Variable | undefined): number | undefined {
  const value = variable?.value;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A drawn element whose attributes or visibility the chart changes, with the original state. */
class Saved {
  readonly #node: SVGElement;
  readonly #attributes = new Map<string, string | null>();
  readonly #display: string;

  constructor(node: SVGElement) {
    this.#node = node;
    this.#display = node.style.display;
  }

  /** Attribute as drawn, before the chart changed it. */
  original(name: string): string | null {
    return this.#attributes.has(name)
      ? (this.#attributes.get(name) ?? null)
      : this.#node.getAttribute(name);
  }

  set(name: string, value: string): void {
    if (!this.#attributes.has(name)) this.#attributes.set(name, this.#node.getAttribute(name));
    this.#node.setAttribute(name, value);
  }

  hide(): void {
    this.#node.style.display = 'none';
  }

  /** Shows the element as drawn again after `hide`. */
  show(): void {
    this.#node.style.display = this.#display;
  }

  restore(): void {
    for (const [name, value] of this.#attributes) {
      if (value === null) this.#node.removeAttribute(name);
      else this.#node.setAttribute(name, value);
    }
    this.#node.style.display = this.#display;
  }
}

/** Direction of an axis: along the data (time or x) or along the values. */
type AxisName = 'horizontal' | 'vertical';

/**
 * Whether a chart has the roles it needs to draw: a plot area and a line or an area. The format
 * allows unfinished charts (e.g. while the editor assigns the roles); they leave the SVG as drawn.
 */
export function isChartComplete(
  config: ChartConfig,
): config is ChartConfig & { readonly plot: string } {
  return config.plot !== undefined && (config.series !== undefined || config.area !== undefined);
}

/**
 * A chart drawn in the SVG, driven by a `series` variable (time axis) or an `xy` variable
 * (numeric x axis):
 * - Rewrites the geometry of the data line and the area below it
 * - Builds the ticks of both axes from copies of the drawn templates
 * - Moves the point marker to the current point
 * - Hides the templates and placeholders while it runs
 *
 * Colors, fonts and other presentation stay as drawn. Renders on value changes (also of the
 * point's variables) and when the application changes the time zone.
 */
export class Chart extends Observable<ChartEvents> {
  readonly config: ChartConfig;
  readonly #variable: Variable;
  readonly #xy: boolean;
  readonly #pointX: Variable | undefined;
  readonly #pointValue: Variable | undefined;
  readonly #plot: SVGGraphicsElement;
  readonly #scheduler: TaskScheduler;
  readonly #getNode: (id: string) => SVGGraphicsElement | null;
  readonly #saved = new Map<SVGElement, Saved>();
  readonly #unsubscribe: (() => void)[] = [];
  #copies: Element[] = [];
  #unschedule: Unschedule | undefined;
  #timeScale: TimeScale | undefined;
  #xScale: ValueScale | undefined;
  #valueScale: ValueScale | undefined;
  /** Center of the point marker as drawn, in the user space of its parent; measured once. */
  #pointAnchor: Point | undefined;

  /** Throws if the variable or the plot area do not exist, or the chart is not complete. */
  constructor(config: ChartConfig, context: ChartContext) {
    super(context.events, 'chart');
    assert(isChartComplete(config), 'Chart needs a plot area and a line or an area');
    const variable = context.getVariable(config.variable);
    const plot = context.getNode(config.plot);
    assert(variable, `Variable does not exist: ${config.variable}`);
    assert(plot, `Plot element does not exist: ${config.plot}`);
    this.config = config;
    this.#variable = variable;
    this.#xy = variable.model.type === 'xy';
    this.#pointX = config.pointX === undefined ? undefined : context.getVariable(config.pointX);
    this.#pointValue =
      config.pointValue === undefined ? undefined : context.getVariable(config.pointValue);
    this.#plot = plot;
    this.#scheduler = context.scheduler;
    this.#getNode = (id) => context.getNode(id);

    for (const id of config.placeholders ?? []) {
      const node = this.#getNode(id);
      if (node) this.#save(node).hide();
    }
    for (const axis of [config.timeAxis, config.xAxis, config.valueAxis]) {
      for (const id of [axis?.majorTick, axis?.minorTick]) {
        const node = id === undefined ? null : this.#getNode(id);
        if (node) this.#save(node).hide();
      }
    }

    for (const source of [variable, this.#pointX, this.#pointValue]) {
      if (!source) continue;
      this.#unsubscribe.push(
        source.on('change', () => {
          this.schedule();
        }),
      );
    }
    this.#unsubscribe.push(
      onTimeZoneChange(() => {
        this.schedule();
      }),
    );
  }

  get name(): string {
    return this.config.name ?? `chart_${this.config.plot ?? this.config.variable}`;
  }

  /** Scale of the time axis of the last render; `undefined` without data and for xy charts. */
  get timeScale(): TimeScale | undefined {
    return this.#timeScale;
  }

  /** Scale of the x axis of the last render; `undefined` for series charts. */
  get xScale(): ValueScale | undefined {
    return this.#xScale;
  }

  /** Scale of the value axis of the last render. */
  get valueScale(): ValueScale | undefined {
    return this.#valueScale;
  }

  /** Schedules a render in the next render phase. */
  schedule(): void {
    this.#unschedule?.();
    this.#unschedule = this.#scheduler.scheduleRender(() => {
      this.#unschedule = undefined;
      this.#render();
    });
  }

  override destroy(): void {
    this.#unschedule?.();
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    this.#removeCopies();
    for (const saved of this.#saved.values()) saved.restore();
    this.#saved.clear();
    this.emit('destroy', this);
    super.destroy();
  }

  #save(node: SVGElement): Saved {
    let saved = this.#saved.get(node);
    if (!saved) {
      saved = new Saved(node);
      this.#saved.set(node, saved);
    }
    return saved;
  }

  /** Range along the horizontal axis and its ticks as fractions (0..1) with labels. */
  #horizontalAxis(series: SeriesValue):
    | {
        readonly range: readonly [number, number];
        readonly major: readonly { readonly at: number; readonly label: string }[];
        readonly minor: readonly number[];
      }
    | undefined {
    const { config } = this;
    if (this.#xy) {
      const first = series.points[0]?.t;
      const last = series.points[series.points.length - 1]?.t;
      const xs = valueScale({
        dataMin: first,
        dataMax: last,
        minimum: config.xAxis?.minimum,
        maximum: config.xAxis?.maximum,
        maxTicks: config.xAxis?.maxTicks ?? DEFAULT_MAX_TICKS,
      });
      this.#xScale = xs;
      return {
        range: [xs.min, xs.max],
        major: xs.major.map((x) => ({
          at: valueFraction(xs, x),
          label: formatTickValue(x, xs.decimals),
        })),
        minor: xs.minor.map((x) => valueFraction(xs, x)),
      };
    }
    const range = timeRange(series);
    const times = range
      ? timeScale(
          range[0],
          range[1],
          config.timeAxis?.maxTicks ?? DEFAULT_MAX_TICKS,
          resolveTimeZone(config.timeAxis?.timeZone),
        )
      : undefined;
    this.#timeScale = times;
    if (!range || !times) return undefined;
    const fraction = (time: number): number => (time - times.from) / (times.to - times.from);
    return {
      range,
      major: times.major.map(({ time, label }) => ({ at: fraction(time), label })),
      minor: times.minor.map(fraction),
    };
  }

  #render(): void {
    const series = asSeries(this.#variable.value, this.#xy);
    const { config } = this;
    const [dataMin, dataMax] = valueExtent(series);
    const values = valueScale({
      dataMin,
      dataMax,
      minimum: config.valueAxis?.minimum,
      maximum: config.valueAxis?.maximum,
      maxTicks: config.valueAxis?.maxTicks ?? DEFAULT_MAX_TICKS,
    });
    const horizontal = this.#horizontalAxis(series);
    const range = horizontal?.range;
    this.#valueScale = values;

    const rect = plotRect(this.#plot);
    // Plot coordinates (0..1, y upwards) to the user space of the plot element
    const toPlot = ([fx, fy]: Point): Point => [
      rect.x + fx * rect.width,
      rect.y + (1 - fy) * rect.height,
    ];
    const lines = range
      ? seriesRuns(series, range[0], range[1], (v) => valueFraction(values, v)).filter(
          (run) => run.length > 0,
        )
      : [];
    this.#drawLine(lines, toPlot);
    this.#drawArea(lines, toPlot);
    this.#drawPoint(series, range, (v) => valueFraction(values, v), toPlot);

    this.#removeCopies();
    if (horizontal) {
      this.#drawTicks('horizontal', this.#xy ? config.xAxis : config.timeAxis, toPlot, horizontal);
    }
    this.#drawTicks('vertical', config.valueAxis, toPlot, {
      major: values.major.map((v) => ({
        at: valueFraction(values, v),
        label: formatTickValue(v, values.decimals),
      })),
      minor: values.minor.map((v) => valueFraction(values, v)),
    });
    this.emit('render', this);
  }

  #drawLine(lines: readonly Point[][], toPlot: (point: Point) => Point): void {
    const id = this.config.series;
    const node = id === undefined ? null : this.#getNode(id);
    if (!node) return;
    const matrix = between(this.#plot, node);
    const local = lines.map((run) => run.map((point) => apply(matrix, toPlot(point))));
    if (node instanceof SVGPolylineElement) {
      // A polyline cannot have gaps; the runs are joined
      const points = local.flat().map(([x, y]) => `${format(x)},${format(y)}`);
      this.#save(node).set('points', points.join(' '));
      return;
    }
    const d = local
      .map((run) => run.map(([x, y], i) => `${i ? 'L' : 'M'}${format(x)} ${format(y)}`).join(''))
      .join('');
    this.#save(node).set('d', d);
  }

  #drawArea(lines: readonly Point[][], toPlot: (point: Point) => Point): void {
    const id = this.config.area;
    const node = id === undefined ? null : this.#getNode(id);
    if (!node) return;
    const matrix = between(this.#plot, node);
    const local = (point: Point): Point => apply(matrix, toPlot(point));
    const d = lines
      .map((run) => {
        const first = run[0];
        const last = run[run.length - 1];
        if (!first || !last) return '';
        const outline = [[first[0], 0] as Point, ...run, [last[0], 0] as Point].map(local);
        return `${outline.map(([x, y], i) => `${i ? 'L' : 'M'}${format(x)} ${format(y)}`).join('')}Z`;
      })
      .join('');
    this.#save(node).set('d', d);
  }

  /**
   * Moves the point marker to the current point: x from `pointX` (xy charts) or the last point,
   * the value from `pointValue` or the line at that x. Hidden without such a point or when x lies
   * outside the horizontal axis.
   */
  #drawPoint(
    series: SeriesValue,
    range: readonly [number, number] | undefined,
    fraction: (v: number) => number,
    toPlot: (point: Point) => Point,
  ): void {
    const id = this.config.point;
    const node = id === undefined ? null : this.#getNode(id);
    const parent = node?.parentElement;
    if (!node || !(parent instanceof SVGGraphicsElement)) return;
    const saved = this.#save(node);
    if (this.#pointAnchor === undefined) {
      // Measured as drawn, before the chart moves it; hidden elements have no geometry
      saved.show();
      this.#pointAnchor = boxCenter(node, parent);
    }
    const last = lastPoint(series);
    const x = this.#xy && this.#pointX ? finiteValue(this.#pointX) : last?.t;
    const v =
      finiteValue(this.#pointValue) ??
      (x === undefined ? undefined : x === last?.t ? last.v : lineValueAt(series, x));
    if (!range || x === undefined || v === undefined || x < range[0] || x > range[1]) {
      saved.hide();
      return;
    }
    const [px, py] = apply(
      between(this.#plot, parent),
      toPlot([(x - range[0]) / (range[1] - range[0]), fraction(v)]),
    );
    const [ax, ay] = this.#pointAnchor;
    const original = saved.original('transform') ?? '';
    saved.set('transform', `translate(${format(px - ax)} ${format(py - ay)}) ${original}`.trim());
    saved.show();
  }

  #drawTicks(
    axis: AxisName,
    config: ChartAxisConfig | undefined,
    toPlot: (point: Point) => Point,
    ticks: {
      readonly major: readonly { readonly at: number; readonly label: string }[];
      readonly minor: readonly number[];
    },
  ): void {
    const place = (id: string | undefined, entries: readonly { at: number; label?: string }[]) => {
      const template = id === undefined ? null : this.#getNode(id);
      const parent = template?.parentElement;
      if (!template || !(parent instanceof SVGGraphicsElement)) return;
      const toParent = between(this.#plot, parent);
      const [ax, ay] = tickAnchor(template, parent);
      const original = template.getAttribute('transform') ?? '';
      let insertAfter: Element = template;
      entries.forEach((entry, index) => {
        const horizontal = axis === 'horizontal';
        const [px, py] = apply(toParent, toPlot(horizontal ? [entry.at, 0] : [0, entry.at]));
        const dx = horizontal ? px - ax : 0;
        const dy = horizontal ? 0 : py - ay;
        const copy = this.#copy(template, index);
        copy.setAttribute('transform', `translate(${format(dx)} ${format(dy)}) ${original}`.trim());
        if (entry.label !== undefined) setLabel(copy, entry.label);
        insertAfter.after(copy);
        insertAfter = copy;
        this.#copies.push(copy);
      });
    };
    place(
      config?.minorTick,
      ticks.minor.map((at) => ({ at })),
    );
    place(config?.majorTick, ticks.major);
  }

  /** Copy of a tick template with unique IDs, visible and marked as copy. */
  #copy(template: SVGGraphicsElement, index: number): SVGGraphicsElement {
    const copy = template.cloneNode(true) as SVGGraphicsElement;
    for (const node of [copy, ...copy.querySelectorAll('[id]')]) {
      if (node.id) node.id = `${node.id}--${String(index)}`;
    }
    copy.style.display = '';
    copy.setAttribute(COPY_ATTRIBUTE, '');
    return copy;
  }

  #removeCopies(): void {
    for (const copy of this.#copies) copy.remove();
    this.#copies = [];
  }
}

/** Writes the label into the first `<tspan>`, else the first `<text>` of a tick copy. */
function setLabel(copy: Element, label: string): void {
  const target = copy.querySelector('tspan') ?? copy.querySelector('text');
  if (target) target.textContent = label;
}
