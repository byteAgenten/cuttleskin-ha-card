import {
  ANCHOR_NAMES,
  AUTO_TIME_ZONE,
  EASING_NAMES,
  hasAxis,
  isChartVariable,
  isChartVariableType,
  RANGE_ENDS,
  TRANSFORMATION_AXES,
  TRANSFORMATION_TYPES,
  VARIABLE_TYPES,
  type Anchor,
  type BooleanVariableConfig,
  type ChartAxisConfig,
  type ChartConfig,
  type ChartTimeAxisConfig,
  type ChartValueAxisConfig,
  type ElementConfig,
  type FrameConfig,
  type FramePosition,
  type GraphicConfig,
  type NumberVariableConfig,
  type ScalarValue,
  type ScalarVariableConfig,
  type ScalarVariableType,
  type ChartVariableConfig,
  type SeriesValue,
  type TextVariableConfig,
  type TransformationAxis,
  type TransformationConfig,
  type TransformationType,
  type TransitionConfig,
  type VariableConfig,
  type VariableType,
  type VariableValue,
  type XyValue,
} from '../graphic-config';
import { resolveFramePosition } from '../frame-position';
import { normalizeSeries, normalizeXy } from '../series';
import { IMAGE_RENDERINGS, MODES, type Settings } from '../settings';
import {
  ConfigError,
  INVALID,
  IssueCollector,
  joinPath,
  type ConfigIssue,
  type Invalid,
} from './issues';
import {
  boolean,
  expectedType,
  finiteNumber,
  list,
  nonEmptyString,
  oneOf,
  optional,
  point,
  record,
  string,
  type UnknownRecord,
} from './primitives';
import { upgradeGraphicConfig } from './upgrade-graphic-config';

/** Result of lenient parsing: all valid entries plus the issues of the dropped ones. */
export interface ParseResult {
  readonly config: GraphicConfig;
  readonly issues: readonly ConfigIssue[];
}

type Parser<T> = (value: unknown, path: string, issues: IssueCollector) => T | Invalid;

const SCALAR_VALUE_PARSERS: { readonly [T in ScalarVariableType]: Parser<ScalarValue> } = {
  number: finiteNumber,
  boolean,
  text: string,
};

const parseSeries: Parser<SeriesValue> = (value, path, issues) =>
  normalizeSeries(value) ??
  issues.add(
    path,
    'Expected a list of points { t, v } or an object with points',
    'config.expectedSeries',
  );

const parseXy: Parser<XyValue> = (value, path, issues) =>
  normalizeXy(value) ??
  issues.add(
    path,
    'Expected a list of points { x, v } or an object with points',
    'config.expectedXy',
  );

const VARIABLE_VALUE_PARSERS: { readonly [T in VariableType]: Parser<VariableValue> } = {
  ...SCALAR_VALUE_PARSERS,
  series: parseSeries,
  xy: parseXy,
};

const FRAME_VALUE_PARSERS: { readonly [T in TransformationType]: Parser<unknown> } = {
  translate: point,
  scale: point,
  rotate: finiteNumber,
  'stroke-width': finiteNumber,
  opacity: (value, path, issues) => {
    const result = finiteNumber(value, path, issues);
    if (result === INVALID) return INVALID;
    return result >= 0 && result <= 1
      ? result
      : issues.add(path, 'Opacity must be between 0 and 1', 'config.opacityRange');
  },
  'fill-color': nonEmptyString,
  'stroke-color': nonEmptyString,
  text: string,
  'image-url': string,
  'motion-path': (value, path, issues) => {
    const result = finiteNumber(value, path, issues);
    if (result === INVALID) return INVALID;
    return result >= 0 && result <= 100
      ? result
      : issues.add(
          path,
          'Path position must be between 0 and 100 (percent)',
          'config.pathPositionRange',
        );
  },
};

/**
 * Position (`at`) of a frame: a number within the range or `$min`/`$max` for number variables,
 * `false`/`true` for boolean variables, any text for text variables.
 */
function parseFramePosition(
  value: unknown,
  path: string,
  issues: IssueCollector,
  variable: ScalarVariableConfig,
): FramePosition | Invalid {
  if (value === undefined || value === null) {
    return issues.add(path, 'Missing frame position', 'config.missingFramePosition');
  }
  if (variable.type === 'number') {
    if (value === RANGE_ENDS.min || value === RANGE_ENDS.max) return value;
    if (typeof value !== 'number') {
      return issues.add(
        path,
        `Expected a number, ${RANGE_ENDS.min} or ${RANGE_ENDS.max}`,
        'config.expectedFramePosition',
        { min: RANGE_ENDS.min, max: RANGE_ENDS.max },
      );
    }
    const at = finiteNumber(value, path, issues);
    if (at === INVALID) return INVALID;
    if (at < variable.minimum || at > variable.maximum) {
      return issues.add(
        path,
        `Position must be between ${String(variable.minimum)} and ${String(variable.maximum)}`,
        'config.positionRange',
        { minimum: variable.minimum, maximum: variable.maximum },
      );
    }
    return at;
  }
  return SCALAR_VALUE_PARSERS[variable.type](value, path, issues);
}

function parseVariable(
  value: unknown,
  path: string,
  issues: IssueCollector,
  names: Set<string>,
): VariableConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;

  const name = nonEmptyString(input.name, joinPath(path, 'name'), issues);
  const type = oneOf(VARIABLE_TYPES, input.type, joinPath(path, 'type'), issues);
  if (name === INVALID || type === INVALID) return INVALID;
  if (names.has(name))
    return issues.add(
      joinPath(path, 'name'),
      `Duplicate variable name: ${name}`,
      'config.duplicateVariable',
      { name },
    );

  const parseValue = VARIABLE_VALUE_PARSERS[type];
  const defaultValue = optional(input.defaultValue, (v) =>
    parseValue(v, joinPath(path, 'defaultValue'), issues),
  );
  if (defaultValue === INVALID) return INVALID;

  // Values were validated with the parser of `type`, so the casts below are safe
  const common = {
    name,
    ...(defaultValue === undefined ? {} : { defaultValue }),
  };

  let result: VariableConfig;
  if (type === 'number') {
    const minimum = finiteNumber(input.minimum, joinPath(path, 'minimum'), issues);
    const maximum = finiteNumber(input.maximum, joinPath(path, 'maximum'), issues);
    if (minimum === INVALID || maximum === INVALID) return INVALID;
    if (minimum > maximum) {
      return issues.add(
        joinPath(path, 'maximum'),
        'Maximum must not be less than minimum',
        'config.maximumBelowMinimum',
      );
    }
    result = { ...common, type, minimum, maximum } as NumberVariableConfig;
  } else {
    result = { ...common, type } as
      BooleanVariableConfig | TextVariableConfig | ChartVariableConfig;
  }

  names.add(name);
  return result;
}

/**
 * Number of one axis. A point is accepted as well and counts with its coordinate on that axis:
 * configurations restricted to an axis while their frames still held points stay usable
 * instead of losing the whole transformation.
 */
function axisNumber(axis: TransformationAxis): Parser<number> {
  return (value, path, issues) => {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const single = (value as Record<string, unknown>)[axis];
      if (typeof single === 'number') return finiteNumber(single, `${path}.${axis}`, issues);
    }
    return finiteNumber(value, path, issues);
  };
}

/** Parser of frame values and `default`: single numbers when restricted to one axis. */
function frameValueParser(
  type: TransformationType,
  axis: TransformationAxis | undefined,
): Parser<unknown> {
  return axis !== undefined && hasAxis(type) ? axisNumber(axis) : FRAME_VALUE_PARSERS[type];
}

function parseFrames(
  value: unknown,
  path: string,
  issues: IssueCollector,
  parseValue: Parser<unknown>,
  variable: ScalarVariableConfig,
): FrameConfig[] | Invalid {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return expectedType(issues, path, 'array', value);

  const result: FrameConfig[] = [];
  // Index of the frame at each resolved position; two frames at one position would compete
  const taken = new Map<VariableValue, number>();
  let valid = true;

  for (const [index, entry] of (value as unknown[]).entries()) {
    const framePath = joinPath(path, String(index));
    const frame = record(entry, framePath, issues);
    if (frame === INVALID) {
      valid = false;
      continue;
    }
    const at = parseFramePosition(frame.at, joinPath(framePath, 'at'), issues, variable);
    const parsedValue =
      frame.value === null ? null : parseValue(frame.value, joinPath(framePath, 'value'), issues);
    const easing = optional(frame.easing, (v) =>
      oneOf(EASING_NAMES, v, joinPath(framePath, 'easing'), issues),
    );
    const label = optional(frame.label, (v) => string(v, joinPath(framePath, 'label'), issues));
    if (at === INVALID || parsedValue === INVALID || easing === INVALID || label === INVALID) {
      valid = false;
      continue;
    }
    const position = resolveFramePosition(variable, at);
    const other = taken.get(position);
    if (other !== undefined) {
      issues.add(
        joinPath(framePath, 'at'),
        `Frame ${String(other)} is already at this position`,
        'config.framePositionTaken',
        { frame: other },
      );
      valid = false;
      continue;
    }
    taken.set(position, index);
    result.push({
      at,
      value: parsedValue,
      ...(easing === undefined ? {} : { easing }),
      ...(label === undefined || label === '' ? {} : { label }),
    });
  }

  return valid ? result : INVALID;
}

function parseTransition(
  value: unknown,
  path: string,
  issues: IssueCollector,
): TransitionConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;
  const duration = finiteNumber(input.duration, joinPath(path, 'duration'), issues);
  const easing = oneOf(EASING_NAMES, input.easing ?? 'linear', joinPath(path, 'easing'), issues);
  if (duration === INVALID || easing === INVALID) return INVALID;
  if (duration < 0) {
    return issues.add(
      joinPath(path, 'duration'),
      'Duration must not be negative',
      'config.negativeDuration',
    );
  }
  return { duration, easing };
}

function parseAnchor(value: unknown, path: string, issues: IssueCollector): Anchor | Invalid {
  return typeof value === 'string'
    ? oneOf(ANCHOR_NAMES, value, path, issues)
    : point(value, path, issues);
}

/** Accepts `true` and the legacy editor export value `"value"`. */
function parseBind(value: unknown, path: string, issues: IssueCollector): boolean | Invalid {
  if (value === 'value') return true;
  return boolean(value, path, issues);
}

/** `path` is required for `motion-path` and not used by other types. */
function parsePathOption(
  type: TransformationType,
  value: unknown,
  path: string,
  issues: IssueCollector,
): string | undefined | Invalid {
  if (type !== 'motion-path') return undefined;
  if (value === undefined || value === null) {
    return issues.add(path, 'Missing path element for motion-path', 'config.missingMotionPath');
  }
  return nonEmptyString(value, path, issues);
}

function parseTransformation(
  value: unknown,
  path: string,
  issues: IssueCollector,
  variables: ReadonlyMap<string, VariableConfig>,
): TransformationConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;

  const type = oneOf(TRANSFORMATION_TYPES, input.type, joinPath(path, 'type'), issues);
  const element = nonEmptyString(input.element, joinPath(path, 'element'), issues);
  const variableName = nonEmptyString(input.variable, joinPath(path, 'variable'), issues);
  if (type === INVALID || element === INVALID || variableName === INVALID) return INVALID;

  const variable = variables.get(variableName);
  if (!variable) {
    return issues.add(
      joinPath(path, 'variable'),
      `Unknown variable: ${variableName}`,
      'config.unknownVariable',
      { name: variableName },
    );
  }
  if (isChartVariable(variable)) {
    return issues.add(
      joinPath(path, 'variable'),
      `Variable ${variableName} of type ${variable.type} drives charts, not transformations`,
      'config.seriesTransformation',
      { name: variableName },
    );
  }

  const at = (key: string): string => joinPath(path, key);
  const name = optional(input.name, (v) => nonEmptyString(v, at('name'), issues));
  // `axis` only applies to `translate` and `scale`; other types ignore it like unknown options
  const axis = hasAxis(type)
    ? optional(input.axis, (v) => oneOf(TRANSFORMATION_AXES, v, at('axis'), issues))
    : undefined;
  if (axis === INVALID) return INVALID;
  const parseValue = frameValueParser(type, axis);
  const frames = parseFrames(input.frames, at('frames'), issues, parseValue, variable);
  const fallback = optional(input.default, (v) => parseValue(v, at('default'), issues));
  const priority = optional(input.priority, (v) => finiteNumber(v, at('priority'), issues));
  const transition = optional(input.transition, (v) =>
    parseTransition(v, at('transition'), issues),
  );
  const bind = optional(input.bind, (v) => parseBind(v, at('bind'), issues));
  const origin = optional(input.origin, (v) => parseAnchor(v, at('origin'), issues));
  const pathId = parsePathOption(type, input.path, at('path'), issues);
  // `orient` only applies to `motion-path`; other types ignore it like unknown options
  const orient =
    type === 'motion-path'
      ? optional(input.orient, (v) => boolean(v, at('orient'), issues))
      : undefined;

  if (
    name === INVALID ||
    frames === INVALID ||
    fallback === INVALID ||
    priority === INVALID ||
    transition === INVALID ||
    bind === INVALID ||
    origin === INVALID ||
    pathId === INVALID ||
    orient === INVALID
  ) {
    return INVALID;
  }

  return {
    type,
    element,
    variable: variableName,
    frames,
    ...(fallback === undefined ? {} : { default: fallback }),
    ...(name === undefined ? {} : { name }),
    ...(priority === undefined ? {} : { priority }),
    ...(transition === undefined ? {} : { transition }),
    ...(bind === true ? { bind } : {}),
    ...(origin === undefined ? {} : { origin }),
    ...(pathId === undefined ? {} : { path: pathId }),
    ...(orient === true ? { orient } : {}),
    ...(axis === undefined ? {} : { axis }),
  };
}

function parseElement(
  value: unknown,
  path: string,
  issues: IssueCollector,
  ids: Set<string>,
): ElementConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;

  const id = nonEmptyString(input.id, joinPath(path, 'id'), issues);
  if (id === INVALID) return INVALID;
  if (ids.has(id)) {
    return issues.add(joinPath(path, 'id'), `Duplicate element id: ${id}`, 'config.duplicateId', {
      id,
    });
  }

  const name = optional(input.name, (v) => nonEmptyString(v, joinPath(path, 'name'), issues));
  if (name === INVALID) return INVALID;

  const eventsPath = joinPath(path, 'events');
  const before = issues.issues.length;
  const events = list(input.events, eventsPath, issues, (v, p) => nonEmptyString(v, p, issues));
  if (issues.issues.length > before) return INVALID;

  ids.add(id);
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(events.length ? { events } : {}),
  };
}

/** Whether `name` is a time zone known to `Intl`, e.g. `Europe/Berlin` or `UTC`. */
function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Optional element ID, e.g. a tick template. */
function optionalId(
  value: unknown,
  path: string,
  issues: IssueCollector,
): string | undefined | Invalid {
  return optional(value, (v) => nonEmptyString(v, path, issues));
}

function parseAxisBase(
  input: UnknownRecord,
  path: string,
  issues: IssueCollector,
): ChartAxisConfig | Invalid {
  const majorTick = optionalId(input.majorTick, joinPath(path, 'majorTick'), issues);
  const minorTick = optionalId(input.minorTick, joinPath(path, 'minorTick'), issues);
  const maxTicksPath = joinPath(path, 'maxTicks');
  const maxTicks = optional(input.maxTicks, (v) => {
    const result = finiteNumber(v, maxTicksPath, issues);
    if (result === INVALID) return INVALID;
    return Number.isInteger(result) && result >= 2
      ? result
      : issues.add(maxTicksPath, 'Must be a whole number of at least 2', 'config.maxTicksRange');
  });
  if (majorTick === INVALID || minorTick === INVALID || maxTicks === INVALID) return INVALID;
  return {
    ...(majorTick === undefined ? {} : { majorTick }),
    ...(minorTick === undefined ? {} : { minorTick }),
    ...(maxTicks === undefined ? {} : { maxTicks }),
  };
}

function parseTimeAxis(
  value: unknown,
  path: string,
  issues: IssueCollector,
): ChartTimeAxisConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;
  const base = parseAxisBase(input, path, issues);
  const zonePath = joinPath(path, 'timeZone');
  const timeZone = optional(input.timeZone, (v) => {
    const name = nonEmptyString(v, zonePath, issues);
    if (name === INVALID) return INVALID;
    return name === AUTO_TIME_ZONE || isTimeZone(name)
      ? name
      : issues.add(zonePath, `Unknown time zone: ${name}`, 'config.unknownTimeZone', { name });
  });
  if (base === INVALID || timeZone === INVALID) return INVALID;
  return { ...base, ...(timeZone === undefined ? {} : { timeZone }) };
}

function parseValueAxis(
  value: unknown,
  path: string,
  issues: IssueCollector,
): ChartValueAxisConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;
  const base = parseAxisBase(input, path, issues);
  const minimum = optional(input.minimum, (v) =>
    finiteNumber(v, joinPath(path, 'minimum'), issues),
  );
  const maximum = optional(input.maximum, (v) =>
    finiteNumber(v, joinPath(path, 'maximum'), issues),
  );
  if (base === INVALID || minimum === INVALID || maximum === INVALID) return INVALID;
  if (minimum !== undefined && maximum !== undefined && maximum <= minimum) {
    return issues.add(
      joinPath(path, 'maximum'),
      'Maximum must be greater than minimum',
      'config.maximumBelowMinimum',
    );
  }
  return {
    ...base,
    ...(minimum === undefined ? {} : { minimum }),
    ...(maximum === undefined ? {} : { maximum }),
  };
}

function parseChart(
  value: unknown,
  path: string,
  issues: IssueCollector,
  variables: ReadonlyMap<string, VariableConfig>,
): ChartConfig | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;
  const at = (key: string): string => joinPath(path, key);

  const variableName = nonEmptyString(input.variable, at('variable'), issues);
  // A chart may be unfinished: without plot area (and line or area) it is kept but draws nothing,
  // so the editor can store it while the roles are being assigned
  const plot = optionalId(input.plot, at('plot'), issues);
  if (variableName === INVALID || plot === INVALID) return INVALID;
  const variable = variables.get(variableName);
  if (!variable) {
    return issues.add(
      at('variable'),
      `Unknown variable: ${variableName}`,
      'config.unknownVariable',
      {
        name: variableName,
      },
    );
  }
  if (!isChartVariableType(variable.type)) {
    return issues.add(
      at('variable'),
      `Chart needs a series or xy variable: ${variableName}`,
      'config.expectedSeriesVariable',
      { name: variableName },
    );
  }
  const xy = variable.type === 'xy';
  // The axis along the data follows the type of the variable: time for series, x for xy
  const wrongAxis = xy ? 'timeAxis' : 'xAxis';
  if (input[wrongAxis] !== undefined) {
    return issues.add(
      at(wrongAxis),
      xy
        ? 'An xy chart has an xAxis, not a timeAxis'
        : 'A series chart has a timeAxis, not an xAxis',
      'config.chartAxisMismatch',
      { name: variableName, type: variable.type },
    );
  }

  const name = optional(input.name, (v) => nonEmptyString(v, at('name'), issues));
  const series = optionalId(input.series, at('series'), issues);
  const area = optionalId(input.area, at('area'), issues);
  const point = optionalId(input.point, at('point'), issues);
  const timeAxis = optional(input.timeAxis, (v) => parseTimeAxis(v, at('timeAxis'), issues));
  const xAxis = optional(input.xAxis, (v) => parseValueAxis(v, at('xAxis'), issues));
  const valueAxis = optional(input.valueAxis, (v) => parseValueAxis(v, at('valueAxis'), issues));
  const pointX =
    !xy && input.pointX !== undefined
      ? issues.add(at('pointX'), 'Only xy charts have a pointX', 'config.pointXNeedsXy')
      : optional(input.pointX, (v) => numberVariableName(v, at('pointX'), issues, variables));
  const pointValue = optional(input.pointValue, (v) =>
    numberVariableName(v, at('pointValue'), issues, variables),
  );
  const before = issues.issues.length;
  const placeholders = list(input.placeholders, at('placeholders'), issues, (v, p) =>
    nonEmptyString(v, p, issues),
  );
  if (
    name === INVALID ||
    series === INVALID ||
    area === INVALID ||
    point === INVALID ||
    timeAxis === INVALID ||
    xAxis === INVALID ||
    valueAxis === INVALID ||
    pointX === INVALID ||
    pointValue === INVALID ||
    issues.issues.length > before
  ) {
    return INVALID;
  }

  return {
    ...(name === undefined ? {} : { name }),
    variable: variableName,
    ...(plot === undefined ? {} : { plot }),
    ...(series === undefined ? {} : { series }),
    ...(area === undefined ? {} : { area }),
    ...(point === undefined ? {} : { point }),
    ...(pointX === undefined ? {} : { pointX }),
    ...(pointValue === undefined ? {} : { pointValue }),
    ...(timeAxis === undefined ? {} : { timeAxis }),
    ...(xAxis === undefined ? {} : { xAxis }),
    ...(valueAxis === undefined ? {} : { valueAxis }),
    ...(placeholders.length ? { placeholders } : {}),
  };
}

/** Name of a number variable, e.g. the position of a chart's point. */
function numberVariableName(
  value: unknown,
  path: string,
  issues: IssueCollector,
  variables: ReadonlyMap<string, VariableConfig>,
): string | Invalid {
  const name = nonEmptyString(value, path, issues);
  if (name === INVALID) return INVALID;
  const variable = variables.get(name);
  if (!variable) {
    return issues.add(path, `Unknown variable: ${name}`, 'config.unknownVariable', { name });
  }
  return variable.type === 'number'
    ? name
    : issues.add(path, `Expected a number variable: ${name}`, 'config.expectedNumberVariable', {
        name,
      });
}

function parseSettings(
  value: unknown,
  path: string,
  issues: IssueCollector,
): Partial<Settings> | Invalid {
  const input = record(value, path, issues);
  if (input === INVALID) return INVALID;
  const mode = optional(input.mode, (v) => oneOf(MODES, v, joinPath(path, 'mode'), issues));
  const imageRendering = optional(input.imageRendering, (v) =>
    oneOf(IMAGE_RENDERINGS, v, joinPath(path, 'imageRendering'), issues),
  );
  if (mode === INVALID || imageRendering === INVALID) return INVALID;
  return {
    ...(mode === undefined ? {} : { mode }),
    ...(imageRendering === undefined ? {} : { imageRendering }),
  };
}

const EMPTY_CONFIG: GraphicConfig = Object.freeze({ variables: [], transformations: [] });

/**
 * Validates a graphic configuration (already parsed JSON) and normalizes legacy editor output.
 * Invalid variables, transformations and elements are dropped as a whole and reported in `issues`;
 * transformations referencing a dropped or unknown variable are dropped as well.
 */
export function parseGraphicConfig(input: unknown): ParseResult {
  const issues = new IssueCollector();
  const root: UnknownRecord | Invalid = record(upgradeGraphicConfig(input), '', issues);
  if (root === INVALID) return { config: EMPTY_CONFIG, issues: issues.issues };

  const variableNames = new Set<string>();
  const variables = list(root.variables, 'variables', issues, (v, p) =>
    parseVariable(v, p, issues, variableNames),
  );
  const variablesByName = new Map(variables.map((variable) => [variable.name, variable]));
  const transformations = list(root.transformations, 'transformations', issues, (v, p) =>
    parseTransformation(v, p, issues, variablesByName),
  );
  const charts = list(root.charts, 'charts', issues, (v, p) =>
    parseChart(v, p, issues, variablesByName),
  );
  const elementIds = new Set<string>();
  const elements = list(root.elements, 'elements', issues, (v, p) =>
    parseElement(v, p, issues, elementIds),
  );
  const settings = optional(root.settings, (v) => parseSettings(v, 'settings', issues));

  const config: GraphicConfig = {
    variables,
    transformations,
    ...(charts.length ? { charts } : {}),
    ...(elements.length ? { elements } : {}),
    ...(settings === undefined || settings === INVALID ? {} : { settings }),
  };
  return { config, issues: issues.issues };
}

/** Parses JSON text; syntax errors are reported as an issue with an empty configuration. */
export function parseGraphicConfigJson(text: string): ParseResult {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: EMPTY_CONFIG,
      issues: [
        {
          path: '',
          message: `Invalid JSON: ${message}`,
          code: 'config.invalidJson',
          params: { message },
        },
      ],
    };
  }
  return parseGraphicConfig(input);
}

/** Like `parseGraphicConfig`, but throws a `ConfigError` if there is any issue. */
export function parseGraphicConfigStrict(input: unknown): GraphicConfig {
  const { config, issues } = parseGraphicConfig(input);
  if (issues.length) throw new ConfigError(issues);
  return config;
}
