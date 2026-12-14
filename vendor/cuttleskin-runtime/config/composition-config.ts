import type {
  TransformationConfig,
  TransformationType,
  VariableConfig,
  VariableValue,
} from './graphic-config';

/**
 * Configuration of a composition: a stage of fixed logical size on which graphics and other
 * compositions are placed as items. Each item has its own instance ID, which prefixes the
 * variables and events of what it shows (`pump1.speed`, nested `station1.pump2.speed`).
 */
export interface CompositionConfig {
  readonly stage: CompositionStage;
  /** Items in drawing order: the first is at the bottom, the last on top. */
  readonly items: readonly CompositionItem[];
  /**
   * Variables of the composition itself, addressed without a dot (`position`), unlike the
   * variables of its instances (`pump1.speed`). Same format as in graphics.
   */
  readonly variables?: readonly VariableConfig[];
  /**
   * Transformations of whole instances by the composition's variables, in the format of graphic
   * transformations: `element` names an instance ID, `motion-path` follows one of `paths`.
   * Only `COMPOSITION_TRANSFORMATION_TYPES` are allowed. Unlike in graphics, `translate` gives
   * the position of the instance's top left corner on the stage, not an offset; with `axis`
   * only on that axis, the other one comes from the item's box.
   */
  readonly transformations?: readonly TransformationConfig[];
  /** Paths in stage coordinates that instances can follow (`motion-path`). */
  readonly paths?: readonly CompositionPath[];
}

/** Transformations that move, turn, scale or fade whole instances. */
export const COMPOSITION_TRANSFORMATION_TYPES = [
  'translate',
  'rotate',
  'scale',
  'opacity',
  'motion-path',
] as const satisfies readonly TransformationType[];

/** A path in stage coordinates, e.g. the track of a vehicle. */
export interface CompositionPath {
  /** Unique name, referenced by `path` of `motion-path`; same format as instance IDs. */
  readonly name: string;
  /** SVG path data, e.g. `M 100 500 L 1800 500`. */
  readonly d: string;
}

/**
 * Logical size of the stage. It is scaled proportionally into the container like the
 * `viewBox` of an SVG; item placement uses these coordinates.
 */
export interface CompositionStage {
  readonly width: number;
  readonly height: number;
}

/**
 * Version of a graphic or composition shown by an item; fixed until the author updates it. In
 * the portal a graphic ID with version; in exports a key of the export's contents, e.g.
 * `"pumpe-v3"`.
 */
export type CompositionSource = { readonly graphicId: string; readonly version: number } | string;

/** A graphic or composition placed on the stage. */
export interface CompositionItem {
  /** Instance ID, unique within the composition; see `INSTANCE_ID_PATTERN`. */
  readonly id: string;
  readonly source: CompositionSource;
  /** Box in stage coordinates; the content is fitted into it, keeping its aspect ratio. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Rotation in degrees around the center of the box, clockwise. */
  readonly rotation: number;
  /**
   * Start values of variables of this instance, by their path relative to it (`title`, or
   * `pump2.title` in a nested composition). They replace the defaults of the graphic for this
   * instance only; values set later (controls, live data, `setValue`) change them as usual.
   */
  readonly values?: Readonly<Record<string, VariableValue>>;
  /**
   * Protected against changes in the editor: it cannot be selected, moved or deleted on the
   * stage. Has no effect on how the composition is shown.
   */
  readonly locked?: boolean;
}

/**
 * Format of instance IDs: a letter, then letters, digits and `_`. No dot: it separates the
 * levels of a path such as `station1.pump2.speed`.
 */
export const INSTANCE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Separator of the levels in variable and element paths of compositions. */
export const PATH_SEPARATOR = '.';
