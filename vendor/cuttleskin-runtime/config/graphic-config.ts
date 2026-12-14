/**
 * Schema of the graphic configuration (`cuttleskin.config.json`) shared by editor and runtime.
 */
import type { Settings } from './settings';

export const EASING_NAMES = [
  'step',
  'linear',
  'easein',
  'easeout',
  'easeinout',
  'backin',
  'backout',
  'elastic',
  'bounce',
  'easeoutqart',
] as const;

export type EasingName = (typeof EASING_NAMES)[number];

export const VARIABLE_TYPES = ['number', 'boolean', 'text', 'series', 'xy'] as const;

export type VariableType = (typeof VARIABLE_TYPES)[number];

/** Variable types whose values are lists of points; they feed charts, not transformations. */
export type ChartVariableType = 'series' | 'xy';

export const CHART_VARIABLE_TYPES: readonly ChartVariableType[] = ['series', 'xy'];

/** Whether values of the type are lists of points for charts (`series`, `xy`). */
export function isChartVariableType(type: VariableType): type is ChartVariableType {
  return type === 'series' || type === 'xy';
}

/** Variable types whose values are single values, i.e. all types that drive transformations. */
export type ScalarVariableType = Exclude<VariableType, ChartVariableType>;

/** One point of a series: time in milliseconds since 1970 and value; `null` marks a gap. */
export interface SeriesPoint {
  readonly t: number;
  readonly v: number | null;
}

/**
 * Value of a `series` variable: points sorted by time (each time once) and the optional time
 * range of the time axis, in milliseconds since 1970. Without `from`/`to` the axis spans the
 * points.
 */
export interface SeriesValue {
  readonly from?: number;
  readonly to?: number;
  readonly points: readonly SeriesPoint[];
}

/** One point of an x/y curve: position on the x axis and value; `null` marks a gap. */
export interface XyPoint {
  readonly x: number;
  readonly v: number | null;
}

/** Value of an `xy` variable: points sorted by x (each x once), e.g. power over speed. */
export interface XyValue {
  readonly points: readonly XyPoint[];
}

/** Maps each variable type to the JavaScript type of its values. */
export interface VariableValueByType {
  number: number;
  boolean: boolean;
  text: string;
  series: SeriesValue;
  xy: XyValue;
}

export type VariableValue = VariableValueByType[VariableType];

/** Value of a variable of a scalar type (number, boolean, text). */
export type ScalarValue = VariableValueByType[ScalarVariableType];

/** Reserved frame names generated from the variable domain. */
/** Positions at the ends of a number variable's range; frames there follow range changes. */
export const RANGE_ENDS = {
  min: '$min',
  max: '$max',
} as const;

export type RangeEnd = (typeof RANGE_ENDS)[keyof typeof RANGE_ENDS];

/**
 * Position of a frame on the variable's domain: a number within the range or `$min`/`$max` for
 * number variables (see `RangeEnd`), `false`/`true` for boolean variables, the text for text
 * variables.
 */
export type FramePosition = ScalarValue;

/** Properties shared by all variable configurations. */
interface VariableConfigBase<T extends VariableType> {
  readonly name: string;
  readonly type: T;
  readonly defaultValue?: VariableValueByType[T];
}

/** Numeric variable; values are clamped to [minimum, maximum], which also define the `$min`/`$max` frames. */
export interface NumberVariableConfig extends VariableConfigBase<'number'> {
  readonly minimum: number;
  readonly maximum: number;
}

export type BooleanVariableConfig = VariableConfigBase<'boolean'>;

export type TextVariableConfig = VariableConfigBase<'text'>;

/**
 * Time series, shown by charts (see `ChartConfig`). The value always comes complete from
 * outside; `defaultValue` serves as sample data. Series variables drive no transformations.
 */
export type SeriesVariableConfig = VariableConfigBase<'series'>;

/**
 * Curve over a numeric x axis instead of time (e.g. engine power over speed), shown by charts
 * with an `xAxis`. Like `series`, the value comes complete from outside and drives no
 * transformations.
 */
export type XyVariableConfig = VariableConfigBase<'xy'>;

export type VariableConfig =
  | NumberVariableConfig
  | BooleanVariableConfig
  | TextVariableConfig
  | SeriesVariableConfig
  | XyVariableConfig;

/** Variable configuration of a chart type, see `ChartVariableType`. */
export type ChartVariableConfig = SeriesVariableConfig | XyVariableConfig;

/** Variable configuration of a scalar type, see `ScalarVariableType`. */
export type ScalarVariableConfig = Exclude<VariableConfig, ChartVariableConfig>;

/** Whether the variable feeds charts (`series`, `xy`) rather than transformations. */
export function isChartVariable(variable: VariableConfig): variable is ChartVariableConfig {
  return isChartVariableType(variable.type);
}

/**
 * Value a transformation takes at a position of its variable. Between the frames of a number
 * variable the runtime interpolates; boolean and text variables switch to the frame located
 * exactly at the value.
 */
export interface FrameConfig<V = unknown> {
  /** Position on the variable's domain; unique within the transformation. */
  readonly at: FramePosition;
  /** `null` marks a frame that is configured but explicitly empty (falls back to the default value). */
  readonly value: V | null;
  /** Easing of the curve from this frame towards the next frame (over the variable's range). */
  readonly easing?: EasingName;
  /** Optional description, e.g. what a threshold means; not used by the runtime. */
  readonly label?: string;
}

/** Animation applied when a transformation changes its value at runtime. */
export interface TransitionConfig {
  /** Duration in milliseconds. */
  readonly duration: number;
  readonly easing: EasingName;
}

export const TRANSFORMATION_TYPES = [
  'translate',
  'rotate',
  'scale',
  'text',
  'image-url',
  'opacity',
  'fill-color',
  'stroke-color',
  'stroke-width',
  'motion-path',
] as const;

export type TransformationType = (typeof TRANSFORMATION_TYPES)[number];

export const TRANSFORMATION_AXES = ['x', 'y'] as const;

/** Single axis that a `translate` or `scale` transformation changes, see `axis`. */
export type TransformationAxis = (typeof TRANSFORMATION_AXES)[number];

/** Whether a transformation of `type` can be restricted to one axis. */
export function hasAxis(type: TransformationType): type is 'translate' | 'scale' {
  return type === 'translate' || type === 'scale';
}

export const ANCHOR_NAMES = [
  'center',
  'top-left',
  'top',
  'top-right',
  'left',
  'right',
  'bottom-left',
  'bottom',
  'bottom-right',
] as const;

/** Named reference point on an element's bounding box. */
export type AnchorName = (typeof ANCHOR_NAMES)[number];

/** Reference point as anchor name or explicit coordinate in the element's user space. */
export type Anchor = AnchorName | { readonly x: number; readonly y: number };

/** Binds a variable to a visual property (rotation, color, ...) of an SVG element. */
export interface TransformationConfig<V = unknown> {
  readonly name?: string;
  readonly type: TransformationType;
  /** ID of the SVG element. */
  readonly element: string;
  /** Name of the driving variable. */
  readonly variable: string;
  /** Values at positions of the variable, each position at most once. */
  readonly frames: readonly FrameConfig<V>[];
  /** Value wherever no frame applies, e.g. text values without a frame; default: drawn state. */
  readonly default?: V;
  /** Higher priorities are applied first; default 0. */
  readonly priority?: number;
  readonly transition?: TransitionConfig;
  /** Use the formatted variable value directly instead of frames (`text`, `image-url`). */
  readonly bind?: boolean;
  /**
   * Origin like CSS `transform-origin`: pivot for `rotate`, center of `scale`, point of the
   * element placed on the path for `motion-path`; default `center`.
   */
  readonly origin?: Anchor;
  /** ID of the path (or other shape) followed by `motion-path`; frame values are percentages of its length. */
  readonly path?: string;
  /**
   * `motion-path` only: rotates the element along the direction of the path. The element is
   * drawn facing right (positive x axis); default `false`.
   */
  readonly orient?: boolean;
  /**
   * `translate` and `scale` only: the transformation changes just this axis, and frame values
   * and `default` are single numbers instead of `{ x, y }`. Without it both axes change, e.g.
   * for a diagonal move. So two variables can drive x and y of one element independently.
   */
  readonly axis?: TransformationAxis;
  /** Further type specific options. */
  readonly [option: string]: unknown;
}

/** Runtime options of an SVG element independent of transformations. */
export interface ElementConfig {
  /** ID of the SVG element. */
  readonly id: string;
  /**
   * Name under which the element reports its events, e.g. `doorFrontLeft`. It decouples the
   * application from the SVG: the application reacts to the name, the ID may change with the
   * drawing. Defaults to the ID.
   */
  readonly name?: string;
  /** DOM events forwarded to the graphic as `element.<event>`. */
  readonly events?: readonly string[];
}

/** Time zone value meaning: the one set by the application, else the one of the device. */
export const AUTO_TIME_ZONE = 'auto';

/**
 * Ticks of one chart axis. The runtime copies the drawn templates (groups of tick line, optional
 * label and optional grid line) for every tick; the templates themselves are hidden.
 */
export interface ChartAxisConfig {
  /** ID of the template of labeled ticks. Its first `<tspan>` or `<text>` receives the label. */
  readonly majorTick?: string;
  /** ID of the template of the ticks between two major ticks. */
  readonly minorTick?: string;
  /** Most major ticks on the axis; default 6. */
  readonly maxTicks?: number;
}

export interface ChartValueAxisConfig extends ChartAxisConfig {
  /** Fixed lower end; without it the runtime takes it from the data, rounded to a nice value. */
  readonly minimum?: number;
  /** Fixed upper end; without it the runtime takes it from the data, rounded to a nice value. */
  readonly maximum?: number;
}

export interface ChartTimeAxisConfig extends ChartAxisConfig {
  /**
   * IANA name such as `Europe/Berlin`, or `auto` (default): the time zone set by the application
   * through the runtime, else the time zone of the device.
   */
  readonly timeZone?: string;
}

/**
 * A chart drawn in the SVG. The configuration only assigns roles to drawn elements; the runtime
 * adapts them to the data of a `series` variable (time axis) or an `xy` variable (numeric x
 * axis) without changing their look. Only `variable` is required: an unfinished chart (e.g. while
 * the editor assigns the roles) is valid and draws nothing until it has a plot area and a line
 * or an area.
 */
export interface ChartConfig {
  readonly name?: string;
  /** Name of the `series` or `xy` variable. */
  readonly variable: string;
  /** ID of a `<rect>` whose bounds are the plot area: left/right = time or x, bottom/top = values. */
  readonly plot?: string;
  /** ID of the `<path>` or `<polyline>` of the data line; `d` or `points` is rewritten. */
  readonly series?: string;
  /** ID of a `<path>` for the area below the line, closed to the bottom of the plot area. */
  readonly area?: string;
  /** Time axis of a `series` chart. */
  readonly timeAxis?: ChartTimeAxisConfig;
  /** Numeric x axis of an `xy` chart; like the value axis with optional fixed ends. */
  readonly xAxis?: ChartValueAxisConfig;
  readonly valueAxis?: ChartValueAxisConfig;
  /**
   * ID of a drawn marker (e.g. a dot) moved to the current point: its bounding box center is
   * placed there. Without `pointX`/`pointValue` that is the last point of the data.
   */
  readonly point?: string;
  /** Number variable with the x of the point (`xy` charts only); the value follows the line. */
  readonly pointX?: string;
  /** Number variable with the value of the point; else the line's value at its x. */
  readonly pointValue?: string;
  /** IDs of drawn example elements (e.g. example ticks) that are hidden while the chart runs. */
  readonly placeholders?: readonly string[];
}

/** Root of `cuttleskin.config.json`. */
export interface GraphicConfig {
  readonly variables: readonly VariableConfig[];
  readonly transformations: readonly TransformationConfig[];
  /** Charts drawn in the SVG, see `ChartConfig`. */
  readonly charts?: readonly ChartConfig[];
  readonly elements?: readonly ElementConfig[];
  /** Settings overrides stored with the graphic. */
  readonly settings?: Partial<Settings>;
}
